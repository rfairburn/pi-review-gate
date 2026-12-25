// Issue #175 regression coverage: the human-selected `reviewLandedChanges`
// policy in the landed split-config API (`effectiveReviewSettings(config)`).
// When automatic primary review AND the landed option are both on, an
// UNREVIEWED same-workspace landing's diff stays in the primary review
// window's ordinary baseline instead of being selectively checkpointed away:
// it is reviewed at the model's normal idle settlement alongside the parent's
// own edits. A landing whose content already carries a successful subtask
// review (accepted with a passing final review cycle) is not double-reviewed
// and keeps the existing selective checkpoint. An outcome whose review status
// cannot be established fails closed: the diff stays in the window and the
// uncertainty is reported rather than guessed. No review trigger fires at
// landing, no immediate review happens, and no verdict is invented by the
// controller. With either toggle off, the exact prior selective-checkpoint
// behavior is preserved (the primary window persists for later manual
// own-edit review). The foreign-target identity guard from issue #25 keeps
// unrelated target landings out of the parent window in every combination,
// and (with the policy on) same-workspace conflict gates stay review-readiness
// blockers until SubtasksMarkClean, so conflict markers are never reviewed as
// resolved work; only the final resolved diff becomes landed evidence.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { compareSnapshots, createWorkspaceSnapshot, type WorkspaceSnapshot } from "../src/capture";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import { advanceRawReviewCheckpoint, captureReviewCheckpoint, compareReviewCheckpoints, loadReviewCheckpoint, rawReviewCheckpointRecordPath, type ReviewCheckpointDescriptor } from "../src/review-checkpoint";
import { SCRATCH_SUBDIR } from "../src/checkpoint/record";
import { runReview } from "../src/review";
import { reviewCheckpointFailureFor } from "../src/review-checkpoint-failure";
import { SessionStateStore } from "../src/session-state";
import {
  BackgroundExecutionController,
  acknowledgeOwnerRetiringSave,
  type BackgroundInspection,
  type BackgroundTaskDefinition,
} from "../src/execution/background-controller";
import { inspectOperation } from "../src/execution/operation-actions";
import { ParentCheckpointLedger } from "../src/execution/parent-checkpoint-ledger";
import { readOperationRecord, writeOperationRecord } from "../src/execution/operation-record";
import { activeExchangeBaseline, beginAgentRun, createState, ownedReviewCheckpointDescriptors, rememberUserRequest, setReviewWindowBaseline, setReviewWindowCheckpointBaseline, snapshotOfReviewBaseline, type ReviewBaseline, type ReviewGateState, type ReviewWindow, type UnifiedReviewBaseline } from "../src/state";
import { initExecutorFixtureRepo, initGitRepo, waitFor, waitForAsync } from "./helpers/background-controller-fixtures";
import { plantDirectoryLink } from "./helpers/directory-link";
import { disposableAgentDir, testCheckpointScope } from "./checkpoint-scope-helpers";

// #301: raw records live in this disposable agent dir's session namespace.
const checkpointScope = testCheckpointScope(disposableAgentDir(), "landed-review-session");

async function waitUntil(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

function task(title: string, instructions: string): BackgroundTaskDefinition {
  return { title, instructions, acceptanceCriteria: [`${title} marker landed`] };
}

/**
 * Fake executor seam (same transport as the established fixtures): writes the
 * file named by the matching sentinel's action when the prompt contains the
 * sentinel, and optionally mutates a prepared target file mid-turn so the
 * landing plan conflicts against the earlier capture.
 */
async function writeLandingExecutorScript(
  root: string,
  actions: Array<{ sentinel: string; file: string; targetShared?: string; targetSharedContent?: string; worktreeShared?: string }>,
): Promise<string> {
  const script = join(root, `executor-landed-${actions.map((a) => a.sentinel.toLowerCase()).join("-")}.cjs`);
  await writeFile(script, [
    "const fs=require('node:fs');let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>prompt+=c);",
    `process.stdin.on('end',()=>{const actions=${JSON.stringify(actions)};`,
    "for(const action of actions){if(prompt.includes(action.sentinel)){",
    "fs.writeFileSync(action.file,action.file+' landed\\n');",
    "if(action.worktreeShared!==undefined){fs.writeFileSync('shared.txt',action.worktreeShared);}",
    "if(action.targetShared!==undefined){fs.writeFileSync(action.targetShared,action.targetSharedContent);}}}",
    "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID}));",
    "console.log(JSON.stringify({type:'assistant',text:'completed requested edit'}));});",
  ].join("\n"), "utf8");
  await chmod(script, 0o755);
  return script;
}

function executionConfig(
  script: string,
  review: { primaryEnabled?: boolean; reviewLandedChanges?: boolean } = {},
  options?: { passingReviewer?: boolean },
): ReviewGateConfig {
  return normalizeConfig({
    enabled: true,
    review: { activeReviewers: options?.passingReviewer ? [{ source: "external", id: "passing" }] : [], ...review },
    externalAgents: {
      "landed-review-fake": {
        adapter: "run-as-binary" as const,
        command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1" as const, args: [script] }
      },
      ...(options?.passingReviewer ? {
        "passing": {
          adapter: "generic-cli",
          command: process.execPath,
          args: [],
          review: {
            args: ["-e", "process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'ok',findings:[]})),100))"],
            timeoutMs: 5000,
          }
        }
      } : {}),
    },
    execution: {
      maxWorkers: 1,
      workerResources: { "default": { selection: { source: "external", id: "landed-review-fake" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
    retainBundles: "always",
    // An advance needs dozens of Git launches. Its five-second default has its
    // own tests; on a busy machine it would only skip the advances asserted here.
    reviewCaptureTimeoutMs: 60_000,
  });
}

/** Opens a review window with an active exchange baseline over the parent root
 *  before any landing happens, mirroring the ordinary idle-review setup. */
async function armParentReviewWindow(
  root: string,
  config: ReviewGateConfig,
): Promise<{ state: ReviewGateState; baseline: WorkspaceSnapshot }> {
  const state = Object.assign(createState(), { checkpointScope });
  rememberUserRequest(state, "run subtasks while I keep editing the parent workspace");
  beginAgentRun(state);
  const baseline = await createWorkspaceSnapshot(root, {
    maxFileBytes: config.maxFileBytes,
    maxSnapshotBytes: config.maxSnapshotBytes,
  });
  setReviewWindowBaseline(state, baseline);
  return { state, baseline };
}

function changedPaths(baseline: WorkspaceSnapshot, current: WorkspaceSnapshot): string[] {
  return compareSnapshots(baseline, current).map((change) => change.path).sort();
}

/** The review window's live diff evidence: current workspace versus the
 *  window's current (active-exchange) baseline — i.e., exactly what the next
 *  ordinary model-idle review would see. */
async function windowDiffPaths(
  state: ReviewGateState,
  root: string,
  config: ReviewGateConfig,
): Promise<string[]> {
  // These tests exercise snapshot baselines only: narrow explicitly.
  const windowBaseline = snapshotOfReviewBaseline(activeExchangeBaseline(state));
  assert.ok(windowBaseline, "the review window must keep an active-exchange baseline");
  const current = await createWorkspaceSnapshot(root, {
    maxFileBytes: config.maxFileBytes,
    maxSnapshotBytes: config.maxSnapshotBytes,
    reuseUnchangedFrom: windowBaseline,
  });
  return changedPaths(windowBaseline, current);
}

interface Harness {
  root: string;
  controller: BackgroundExecutionController;
  started: BackgroundInspection;
  taskId: string;
  state: ReviewGateState;
  baseline: WorkspaceSnapshot;
  config: ReviewGateConfig;
  cleanup: () => Promise<void>;
}

async function startLandingHarness(
  unique: string,
  options: {
    review: { primaryEnabled?: boolean; reviewLandedChanges?: boolean };
    actions: Array<{ sentinel: string; file: string; targetShared?: string; targetSharedContent?: string; worktreeShared?: string }>;
    configOptions?: { passingReviewer?: boolean; masterEnabled?: boolean };
  },
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), `pi-review-landed-${unique}-`));
  const script = await writeLandingExecutorScript(root, options.actions);
  const config = executionConfig(script, options.review, options.configOptions);
  config.enabled = options.configOptions?.masterEnabled ?? config.enabled;
  const { state, baseline } = await armParentReviewWindow(root, config);
  // A parent-authored edit after the baseline: it must stay in the window's
  // diff beside any landed evidence in every policy combination.
  await writeFile(join(root, "parent.txt"), "parent-authored\n", "utf8");
  const controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
  const started = await controller.start([task("landed-work", options.actions[0]!.sentinel)]);
  const taskId = started.tasks[0]!.taskId;
  return {
    root,
    controller,
    started,
    taskId,
    state,
    baseline,
    config,
    cleanup: async () => {
      await controller.shutdown().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("unreviewed landed diffs stay in the primary review window across ordinary and continued landings while the policy is on", async () => {
  // No subtask reviewers are selected, so the subtask completes unreviewed:
  // its landed work has no successful subtask review behind it and remains
  // primary-window evidence for the next ordinary model-idle review.
  const harness = await startLandingHarness("ordinary-continue-on", {
    review: { reviewLandedChanges: true },
    actions: [
      { sentinel: "LANDED_FIRST", file: "first.txt" },
      { sentinel: "LANDED_CONTINUE", file: "continued.txt" },
    ],
  });
  const { root, controller, started, taskId, state, baseline, config, cleanup } = harness;
  try {
    await waitFor(() => controller.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
    // No immediate review fires at landing: the task simply lands, records no
    // review activity, and the parent's own edit remains beside the landed
    // diff inside the ordinary review-window baseline.
    const landedTask = controller.inspect(started.executionId, taskId).tasks[0]!;
    assert.ok((landedTask.activity ?? []).every((event) => !/review/i.test(event.phase)), "landing must not trigger a review phase");
    assert.equal(snapshotOfReviewBaseline(activeExchangeBaseline(state)), baseline, "the review-window baseline must be untouched while the unreviewed diff stays in the window");
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["first.txt", "parent.txt"],
      "the unreviewed landed diff must remain in the review window beside the parent's own edit",
    );

    // Continued landing: the settled task's follow-up work also stays in the
    // same ordinary window evidence.
    await waitFor(() => controller.reviewActivityRevision() !== undefined, 30_000);
    const beforeContinuation = controller.reviewActivityRevision();
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        await controller.continueTask({
          executionId: started.executionId,
          taskId,
          instructions: "LANDED_CONTINUE",
          instructionId: "continue-landed",
          actor: "user",
        });
        break;
      } catch (error) {
        if (!(error instanceof Error) || !/already active/.test(error.message) || Date.now() > deadline) throw error;
        await new Promise((done) => setTimeout(done, 50));
      }
    }
    await waitFor(() => controller.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
    await waitFor(() => controller.reviewActivityRevision() !== undefined, 30_000);
    assert.notEqual(controller.reviewActivityRevision(), beforeContinuation,
      "the next idle observation must reveal a complete intervening continuation and landing");
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["continued.txt", "first.txt", "parent.txt"],
      "continued unreviewed landing diffs must accumulate in the same review window",
    );
    await controller.shutdown();
  } finally {
    await cleanup();
  }
});

test("an ordinarily reviewed accepted landing is not double-reviewed: existing checkpoint behavior holds even while the policy is on", async () => {
  // A passing subtask reviewer makes this an ordinarily reviewed accepted
  // landing; the landed option stays on but must not re-review reviewed work.
  const harness = await startLandingHarness("reviewed-on", {
    review: { reviewLandedChanges: true },
    actions: [{ sentinel: "LANDED_REVIEWED", file: "reviewed.txt" }],
    configOptions: { passingReviewer: true },
  });
  const { root, controller, started, taskId, state, config, cleanup } = harness;
  try {
    await waitFor(() => controller.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
    const landedTask = controller.inspect(started.executionId, taskId).tasks[0]!;
    assert.ok(
      (landedTask.reviewStatus?.reviewers ?? []).includes("passing"),
      "the subtask review must have run and passed for this scenario",
    );
    assert.equal(
      (landedTask.activity ?? []).filter((event) => /could not be established/.test(event.message)).length,
      0,
      "a reviewed accepted landing must not report uncertain review status",
    );
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["parent.txt"],
      "a landing with a successful subtask review keeps the existing selective checkpoint instead of re-entering the primary window",
    );
    await controller.shutdown();
  } finally {
    await cleanup();
  }
});

test("policy off preserves the existing selective checkpoint of unreviewed landed diffs for manual review", async () => {
  const harness = await startLandingHarness("ordinary-off", {
    review: {},
    actions: [{ sentinel: "LANDED_FIRST", file: "first.txt" }],
  });
  const { root, controller, started, taskId, state, config, cleanup } = harness;
  try {
    await waitFor(() => controller.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["parent.txt"],
      "with the option off the landed diff is still checkpointed away; only parent edits remain",
    );
    await controller.shutdown();
  } finally {
    await cleanup();
  }
});

test("landed option on but primary review off keeps the exact existing checkpoint behavior", async () => {
  const harness = await startLandingHarness("primary-off", {
    review: { primaryEnabled: false, reviewLandedChanges: true },
    actions: [{ sentinel: "LANDED_FIRST", file: "first.txt" }],
  });
  const { root, controller, started, taskId, state, config, cleanup } = harness;
  try {
    await waitFor(() => controller.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["parent.txt"],
      "the landed option is inactive while primary review is off; the landed diff is checkpointed away",
    );
    await controller.shutdown();
  } finally {
    await cleanup();
  }
});

test("the master review switch keeps landed-change inclusion inactive", async () => {
  const harness = await startLandingHarness("master-off", {
    review: { primaryEnabled: true, reviewLandedChanges: true },
    configOptions: { masterEnabled: false },
    actions: [{ sentinel: "LANDED_FIRST", file: "first.txt" }],
  });
  const { root, controller, started, taskId, state, config, cleanup } = harness;
  try {
    await waitFor(() => controller.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
    assert.deepEqual(await windowDiffPaths(state, root, config), ["parent.txt"]);
    await controller.shutdown();
  } finally {
    await cleanup();
  }
});

test("force-merge salvage lands into the review window while the policy is on and never asserts review success", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-landed-force-merge-"));
  let controller: BackgroundExecutionController | undefined;
  try {
    await initExecutorFixtureRepo(root);
    const executor = join(root, "landed-merge-executor.cjs");
    await writeFile(executor, [
      "#!/usr/bin/env node",
      "const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{",
      "fs.writeFileSync('draft.txt','salvage me\\n');",
      "setTimeout(()=>console.log(JSON.stringify({type:'assistant',text:'late completion'})),30000);",
      "});",
    ].join("\n"), "utf8");
    await chmod(executor, 0o755);
    const config = normalizeConfig({
      enabled: true,
      review: { activeReviewers: [], reviewLandedChanges: true },
      externalAgents: {
        "salvage-fake": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: [executor] }
        }
      },
      execution: {
        maxWorkers: 1,
        workerResources: { "default": { selection: { source: "external", id: "salvage-fake" }, maxConcurrent: 1 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      retainBundles: "always",
    });
    const { state, baseline } = await armParentReviewWindow(root, config);
    await writeFile(join(root, "parent.txt"), "parent-authored\n", "utf8");
    controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
    const active = controller;
    const started = await active.start([task("salvage work", "write draft.txt")]);
    const taskId = started.tasks[0]!.taskId;
    await waitFor(() => active.inspect(started.executionId, taskId).tasks[0]?.state === "running");
    await waitForAsync(async () => {
      const waveRoot = active.inspect(started.executionId, taskId).tasks[0]?.waveRoot;
      if (!waveRoot) return false;
      return readFile(join(waveRoot, "workers", taskId, "draft.txt"), "utf8").then(() => true, () => false);
    });
    const interrupted = await active.interrupt({
      executionId: started.executionId,
      taskId,
      mode: "interrupt_as_failure",
      instructionId: "interrupt-landed",
      actor: "user",
    });
    assert.equal(interrupted.tasks[0]?.state, "interrupted");
    await assert.rejects(readFile(join(root, "draft.txt"), "utf8"));

    const landed = await active.forceMerge({
      executionId: started.executionId,
      taskId,
      mergeAnyhow: false,
      instructionId: "force-landed",
      actor: "user",
    });
    assert.equal(landed.tasks[0]?.state, "landed");
    // Existing manual-inspection warning for forced salvage stays intact; no
    // PASS or review success is asserted anywhere.
    assert.match(landed.tasks[0]?.summary ?? "", /manual workspace inspection is still required/i);
    assert.equal(await readFile(join(root, "draft.txt"), "utf8"), "salvage me\n");
    // Fail-closed review-status handling: the interrupted task's outcome does
    // not establish a subtask review, so the uncertainty is reported instead
    // of being guessed, and the diff stays in the review window.
    assert.ok(
      (landed.tasks[0]?.activity ?? []).some((event) => /subtask-review status that could not be established/.test(event.message)),
      "an unestablishable force-merge outcome must report its uncertain review status while keeping the diff in the window",
    );
    assert.equal(snapshotOfReviewBaseline(activeExchangeBaseline(state)), baseline, "the review-window baseline must stay untouched by the unreviewed force-merge");
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["draft.txt", "parent.txt"],
      "the force-merged unreviewed landed diff must remain in the review window",
    );
    await active.shutdown();
  } finally {
    await controller?.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("explicit salvage force-merge keeps the by-construction-unreviewed diff in the window without an uncertainty report", async () => {
  // The salvage branch of the #175 review-status helper: a force-merge whose
  // source resolves to identified retained work (no verified checkpoint)
  // carries no review success by construction, so the landed diff stays in
  // the primary review window and no uncertainty is reported — unreviewed is
  // established, not guessed.
  const root = await mkdtemp(join(tmpdir(), "pi-review-landed-salvage-"));
  let controller: BackgroundExecutionController | undefined;
  try {
    await initExecutorFixtureRepo(root);
    const executor = join(root, "salvage-executor.cjs");
    await writeFile(executor, [
      "#!/usr/bin/env node",
      "const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{",
      "fs.writeFileSync('draft.txt','salvage me\\n');",
      "setTimeout(()=>console.log(JSON.stringify({type:'assistant',text:'late completion'})),30000);",
      "});",
    ].join("\n"), "utf8");
    await chmod(executor, 0o755);
    const config = normalizeConfig({
      enabled: true,
      review: { activeReviewers: [], reviewLandedChanges: true },
      externalAgents: {
        "salvage-fake": {
          adapter: "run-as-binary",
          command: process.execPath,
          execution: { protocol: "pi-review-executor-jsonl-v1", args: [executor] }
        }
      },
      execution: {
        maxWorkers: 1,
        workerResources: { "default": { selection: { source: "external", id: "salvage-fake" }, maxConcurrent: 1 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
      },
      retainBundles: "always",
    });
    const { state, baseline } = await armParentReviewWindow(root, config);
    await writeFile(join(root, "parent.txt"), "parent-authored\n", "utf8");
    controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
    const active = controller;
    const started = await active.start([task("salvage work", "write draft.txt")]);
    const taskId = started.tasks[0]!.taskId;
    await waitFor(() => active.inspect(started.executionId, taskId).tasks[0]?.state === "running");
    await waitForAsync(async () => {
      const waveRoot = active.inspect(started.executionId, taskId).tasks[0]?.waveRoot;
      if (!waveRoot) return false;
      return readFile(join(waveRoot, "workers", taskId, "draft.txt"), "utf8").then(() => true, () => false);
    });
    const interrupted = await active.interrupt({
      executionId: started.executionId,
      taskId,
      mode: "interrupt_as_failure",
      instructionId: "interrupt-salvage",
      actor: "user",
    });
    assert.equal(interrupted.tasks[0]?.state, "interrupted");
    await assert.rejects(readFile(join(root, "draft.txt"), "utf8"));

    // Strip the verified checkpoint from the durable operation record so the
    // explicit force-merge resolves to salvage from the retained worktree
    // instead of the verified-checkpoint path.
    const waveRoot = active.inspect(started.executionId, taskId).tasks[0]!.waveRoot!;
    const record = await readOperationRecord(join(waveRoot, "artifacts", taskId, "operation.json"));
    assert.ok(record.checkpoint, "the interrupted task durably checkpointed its work before tampering");
    record.checkpoint = undefined;
    await writeOperationRecord(record);
    const inspection = await inspectOperation(active.inspect(started.executionId, taskId).tasks[0]!.bundle!);
    assert.notEqual(inspection.checkpointVerification.status, "verified", "the tampered record must no longer verify");

    const landed = await active.forceMerge({
      executionId: started.executionId,
      taskId,
      mergeAnyhow: false,
      instructionId: "force-salvage",
      actor: "user",
    });
    assert.equal(landed.tasks[0]?.state, "landed");
    // Salvage provenance is recorded and the manual-inspection warning stays
    // intact; no PASS or review success is asserted anywhere.
    const command = landed.tasks[0]?.commands.find((candidate) => candidate.instructionId === "force-salvage");
    assert.ok(command?.salvage, "the salvage force-merge must record durable salvage provenance");
    assert.match(landed.tasks[0]?.summary ?? "", /manual inspection is required/i);
    assert.match(landed.tasks[0]?.summary ?? "", /salvage/i);
    // By-construction unreviewed: the diff stays in the window and NO
    // uncertainty report fires (the outcome establishes unreviewed status).
    assert.equal(
      (landed.tasks[0]?.activity ?? []).filter((event) => /could not be established/.test(event.message)).length,
      0,
      "salvage must establish unreviewed status by construction instead of reporting uncertainty",
    );
    assert.equal(await readFile(join(root, "draft.txt"), "utf8"), "salvage me\n");
    assert.equal(snapshotOfReviewBaseline(activeExchangeBaseline(state)), baseline, "the review-window baseline must stay untouched by the unreviewed salvage");
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["draft.txt", "parent.txt"],
      "the salvaged unreviewed landed diff must remain in the review window",
    );
    await active.shutdown();
  } finally {
    await controller?.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("materialized conflicts stay out of resolved-work review, and the cleared landing diff stays in the window while the policy is on", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-landed-conflict-"));
  await initGitRepo(root, { "shared.txt": "base\n" });
  // The executor mutates the parent's own shared.txt mid-turn so the landing
  // plan conflicts against the earlier capture and materializes markers in the
  // parent workspace; its other file lands cleanly. The subtask completes
  // unreviewed (no subtask reviewers are selected).
  const script = await writeLandingExecutorScript(root, [
    {
      sentinel: "LANDED_CONFLICT",
      file: "applied.txt",
      worktreeShared: "worker a\n",
      targetShared: join(root, "shared.txt"),
      targetSharedContent: "user a\n",
    },
  ]);
  const config = executionConfig(script, { reviewLandedChanges: true });
  const { state, baseline } = await armParentReviewWindow(root, config);
  await writeFile(join(root, "parent.txt"), "parent-authored\n", "utf8");
  const controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
  try {
    const started = await controller.start([task("conflict work", "LANDED_CONFLICT")]);
    await waitUntil(
      () => controller.inspect(started.executionId).tasks[0]?.state === "conflicted",
      "the landing to materialize conflicts in the parent workspace",
    );
    // Conflict safety: while markers are unresolved the task blocks review
    // readiness (policy on), and no resolved-work diff is invented for the
    // marker path.
    const readiness = controller.reviewReadiness();
    assert.ok(
      readiness.some((entry) => entry.executionId === started.executionId && entry.taskId === started.tasks[0]!.taskId && entry.state === "conflicted"),
      "an unresolved same-workspace conflict must block review readiness while the policy is on",
    );
    assert.match(await readFile(join(root, "shared.txt"), "utf8"), /^<<<<<<< /m);
    const gate = controller.inspect(started.executionId).conflictGate;
    assert.ok(gate, "the conflict gate must be inspectable while unresolved");
    assert.deepEqual([...gate!.paths], ["shared.txt"]);

    // Resolve the conflict and clear it through the existing gate API; the
    // final resolved landed diff remains in the ordinary window evidence at
    // the next model-idle review.
    await writeFile(join(root, "shared.txt"), "resolved\n", "utf8");
    const outcome = await controller.markClean();
    assert.ok(outcome.cleared, "markClean must clear the resolved conflict");
    assert.ok(outcome.paths.includes("shared.txt"));
    const landedTask = controller.inspect(started.executionId).tasks[0]!;
    assert.equal(landedTask.state, "landed");
    assert.equal(controller.reviewReadiness().length, 0, "cleared conflicts must unblock review readiness");
    assert.equal(snapshotOfReviewBaseline(activeExchangeBaseline(state)), baseline, "the review-window baseline must stay untouched while the unreviewed conflict evidence stays in the window");
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["applied.txt", "parent.txt", "shared.txt"],
      "the post-resolution landed diff must remain in the review window beside the parent's own edit",
    );
    await controller.shutdown();
  } finally {
    await controller.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("reviewed conflict applications are not double-reviewed, while the unreviewed resolution stays in the window", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-landed-conflict-reviewed-"));
  await initGitRepo(root, { "shared.txt": "base\n" });
  const script = await writeLandingExecutorScript(root, [
    {
      sentinel: "LANDED_CONFLICT",
      file: "applied.txt",
      worktreeShared: "worker a\n",
      targetShared: join(root, "shared.txt"),
      targetSharedContent: "user a\n",
    },
  ]);
  // A passing subtask reviewer makes the candidate ordinarily reviewed: its
  // clean applied paths must not re-enter the primary window, while the human
  // conflict resolution is unreviewed and stays there after markClean.
  const config = executionConfig(script, { reviewLandedChanges: true }, { passingReviewer: true });
  const { state, baseline } = await armParentReviewWindow(root, config);
  await writeFile(join(root, "parent.txt"), "parent-authored\n", "utf8");
  const controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
  try {
    const started = await controller.start([task("conflict work", "LANDED_CONFLICT")]);
    await waitUntil(
      () => controller.inspect(started.executionId).tasks[0]?.state === "conflicted",
      "the landing to materialize conflicts in the parent workspace",
    );
    const readiness = controller.reviewReadiness();
    assert.ok(
      readiness.some((entry) => entry.executionId === started.executionId && entry.state === "conflicted"),
      "the unresolved conflict must still block review readiness",
    );
    await writeFile(join(root, "shared.txt"), "resolved\n", "utf8");
    const outcome = await controller.markClean();
    assert.ok(outcome.cleared, "markClean must clear the resolved conflict");
    assert.equal(controller.inspect(started.executionId).tasks[0]?.state, "landed");
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["parent.txt", "shared.txt"],
      "the reviewed applied path is checkpointed away (no double-review) while the unreviewed resolution stays in the window",
    );
    await controller.shutdown();
  } finally {
    await controller.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("policy off retains human-resolved conflict evidence after SubtasksMarkClean", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-landed-conflict-off-"));
  await initGitRepo(root, { "shared.txt": "base\n" });
  const script = await writeLandingExecutorScript(root, [
    {
      sentinel: "LANDED_CONFLICT",
      file: "applied.txt",
      worktreeShared: "worker a\n",
      targetShared: join(root, "shared.txt"),
      targetSharedContent: "user a\n",
    },
  ]);
  const config = executionConfig(script, {});
  const { state, baseline } = await armParentReviewWindow(root, config);
  await writeFile(join(root, "parent.txt"), "parent-authored\n", "utf8");
  const controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
  try {
    const started = await controller.start([task("conflict work", "LANDED_CONFLICT")]);
    await waitUntil(
      () => controller.inspect(started.executionId).tasks[0]?.state === "conflicted",
      "the landing to materialize conflicts in the parent workspace",
    );
    // Policy off keeps the prior readiness behavior: conflicted tasks are not
    // readiness blockers.
    assert.equal(
      controller.reviewReadiness().some((entry) => entry.state === "conflicted"),
      false,
      "with the policy off a conflicted task must not become a new readiness blocker",
    );
    await writeFile(join(root, "shared.txt"), "resolved\n", "utf8");
    const outcome = await controller.markClean();
    assert.ok(outcome.cleared, "markClean must clear the resolved conflict");
    assert.equal(controller.inspect(started.executionId).tasks[0]?.state, "landed");
    assert.deepEqual(
      await windowDiffPaths(state, root, config),
      ["parent.txt", "shared.txt"],
      "a human-resolved conflict is not proven reviewed even with the landed option off",
    );
    await controller.shutdown();
  } finally {
    await controller.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("an explicit foreign-target landing never enters the parent review window even while the policy is on", async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "pi-review-landed-parent-")));
  const targetA = await realpath(await mkdtemp(join(tmpdir(), "pi-review-landed-foreign-")));
  await initGitRepo(parent);
  await initGitRepo(targetA);
  const script = await writeLandingExecutorScript(parent, [
    { sentinel: "LANDED_FOREIGN", file: "foreign-landed.txt" },
  ]);
  const config = executionConfig(script, { reviewLandedChanges: true });
  const { state, baseline } = await armParentReviewWindow(parent, config);
  const controller = new BackgroundExecutionController({ config, state, cwd: () => parent, pi: {} });
  const owned = [parent, targetA];
  try {
    const started = await controller.start([task("foreign work", "LANDED_FOREIGN")], "execute", targetA);
    owned.push(started.root);
    await waitFor(() => controller.inspect(started.executionId).tasks[0]?.state === "landed", 30_000);
    assert.ok(
      await readFile(join(targetA, "foreign-landed.txt"), "utf8").then(() => true, () => false),
      "the landing must land in the foreign target",
    );
    // The identity guard still keeps the foreign target's files out of the
    // parent baseline: the baseline is untouched and the parent window shows
    // no foreign entries.
    assert.deepEqual(
      [...baseline.files.keys()].sort(),
      [...(await createWorkspaceSnapshot(parent, {
        maxFileBytes: config.maxFileBytes,
        maxSnapshotBytes: config.maxSnapshotBytes,
      })).files.keys()].sort(),
      "the parent baseline must not gain foreign target entries",
    );
    const parentCurrent = await createWorkspaceSnapshot(parent, {
      maxFileBytes: config.maxFileBytes,
      maxSnapshotBytes: config.maxSnapshotBytes,
      reuseUnchangedFrom: baseline,
    });
    assert.deepEqual(changedPaths(baseline, parentCurrent), [], "a foreign landing must not contaminate the parent review window");
    await controller.shutdown();
  } finally {
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
    for (const root of owned) await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** Check the frozen checkpoint difference, not a secondary workspace snapshot. */
async function checkpointDiff(state: ReviewGateState, root: string): Promise<string[]> {
  const baseline = activeExchangeBaseline(state);
  assert.equal(baseline?.kind, "checkpoint");
  const current = await captureReviewCheckpoint(root, `test-current-${Date.now()}-${Math.random().toString(16).slice(2)}`, { scope: checkpointScope });
  assert.equal(current.status, "ok");
  if (baseline?.kind !== "checkpoint" || current.status !== "ok") throw new Error("missing checkpoint");
  const compared = await compareReviewCheckpoints(root, baseline.descriptor, current.value, { scope: checkpointScope });
  assert.equal(compared.status, "ok", JSON.stringify(compared));
  return compared.status === "ok" ? compared.value.changes.map((change) => change.path).sort() : [];
}

for (const strategy of ["git", "raw"] as const) {
  test(`active ${strategy} parent checkpoint selectively advances a landed task and its continuation`, async () => {
    const root = await mkdtemp(join(tmpdir(), `pi-review-parent-checkpoint-${strategy}-`));
    let controller: BackgroundExecutionController | undefined;
    try {
      if (strategy === "git") await initGitRepo(root);
      const script = await writeLandingExecutorScript(root, [
        { sentinel: "LANDED_FIRST", file: "first.txt" },
        { sentinel: "LANDED_CONTINUE", file: "continued.txt" },
      ]);
      const config = executionConfig(script);
      const state = Object.assign(createState(), { checkpointScope });
      rememberUserRequest(state, "land a subtask");
      beginAgentRun(state);
      const armed = await captureReviewCheckpoint(root, `parent-${strategy}`, { scope: checkpointScope });
      assert.equal(armed.status, "ok", JSON.stringify(armed));
      if (armed.status !== "ok") throw new Error("checkpoint arm failed");
      const old = armed.value;
      setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: old, cwd: root, capturedAt: new Date().toISOString() });
      // A response exchange can own a different checkpoint from the window;
      // advancing one must not silently substitute it for the other.
      if (strategy === "git") {
        const exchange = await captureReviewCheckpoint(root, "parent-git-exchange", { scope: checkpointScope });
        assert.equal(exchange.status, "ok");
        if (exchange.status !== "ok") throw new Error("exchange arm failed");
        state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchange.value, cwd: root, capturedAt: new Date().toISOString() };
      }
      await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
      controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
      const started = await controller.start([task("checkpoint landing", "LANDED_FIRST")]);
      const taskId = started.tasks[0]!.taskId;
      await waitFor(() => controller!.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
      assert.deepEqual(await checkpointDiff(state, root), ["parent.txt"]);
      if (strategy === "git") {
        const windowBase = state.reviewWindow!.baseline;
        const exchangeBase = activeExchangeBaseline(state);
        assert.equal(windowBase?.kind, "checkpoint");
        assert.equal(exchangeBase?.kind, "checkpoint");
        if (windowBase?.kind !== "checkpoint" || exchangeBase?.kind !== "checkpoint") throw new Error("missing baseline");
        assert.notDeepEqual(windowBase.descriptor, exchangeBase.descriptor, "distinct owners stay distinct");
        const now = await captureReviewCheckpoint(root, "parent-git-window-check", { scope: checkpointScope });
        assert.equal(now.status, "ok");
        if (now.status !== "ok") throw new Error("check arm failed");
        const diff = await compareReviewCheckpoints(root, windowBase.descriptor, now.value, { scope: checkpointScope });
        assert.equal(diff.status, "ok");
        if (diff.status === "ok") assert.deepEqual(diff.value.changes.map((item) => item.path), ["parent.txt"]);
      }
      assert.equal((await loadReviewCheckpoint(root, old, { scope: checkpointScope })).status, "ok", "the old owner stays pinned until its durable sidecar can be retired");
      await waitForAsync(async () => {
        try {
          await controller!.continueTask({ executionId: started.executionId, taskId, instructions: "LANDED_CONTINUE", instructionId: "checkpoint-continue", actor: "user" });
          return true;
        } catch (error) {
          if (error instanceof Error && /already active/.test(error.message)) return false;
          throw error;
        }
      });
      await waitFor(() => controller!.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
      assert.deepEqual(await checkpointDiff(state, root), ["parent.txt"]);
    } finally {
      await controller?.shutdown().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const strategy of ["git", "raw"] as const) {
  for (const distinct of [false, true]) {
    test(`${strategy} parent checkpoint ${distinct ? "distinct" : "shared"} owners save before release and restore surviving owners`, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-review-parent-owner-${strategy}-`));
      let controller: BackgroundExecutionController | undefined;
      try {
        if (strategy === "git") await initGitRepo(root);
        const script = await writeLandingExecutorScript(root, [{ sentinel: "OWNER_LANDING", file: "landed.txt" }]);
        const sessionFile = join(root, "conversation.jsonl");
        await writeFile(sessionFile, "");
        const config = executionConfig(script);
        const state = Object.assign(createState(), { checkpointScope });
        rememberUserRequest(state, "land work with durable parent checkpoint");
        beginAgentRun(state);
        const captured = await captureReviewCheckpoint(root, `old-${strategy}`, { scope: checkpointScope });
        assert.equal(captured.status, "ok");
        if (captured.status !== "ok") throw new Error("capture failed");
        const old = captured.value;
        setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: old, cwd: root, capturedAt: new Date().toISOString() });
        let exchangeOld = old;
        if (distinct) {
          const exchange = await captureReviewCheckpoint(root, `exchange-${strategy}`, { scope: checkpointScope });
          assert.equal(exchange.status, "ok");
          if (exchange.status !== "ok") throw new Error("exchange capture failed");
          exchangeOld = exchange.value;
          state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchangeOld, cwd: root, capturedAt: new Date().toISOString() };
          // The old window pin remains owned by a question window, even after
          // the active window moves. The distinct exchange pin does not.
          state.lastQuestionWindow = { ...state.reviewWindow!, id: 99, activeExchange: undefined };
        }
        const store = new SessionStateStore({ sessionId: `owner-${strategy}-${distinct}`, sessionFile, cwd: root });
        assert.equal(await store.save(state, { waveRoots: [], bundles: [] }, config), true);
        let replacementsSaved = 0;
        controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {},
          onAssociationsChanged: async (associations) => {
            if (state.reviewWindow?.baseline?.kind === "checkpoint" && state.reviewWindow.baseline.descriptor !== old) {
              // Both old owners are still readable before AND after the real
              // sidecar write: release must follow the acknowledgement.
              assert.equal((await loadReviewCheckpoint(root, old, { scope: checkpointScope })).status, "ok");
              assert.equal((await loadReviewCheckpoint(root, exchangeOld, { scope: checkpointScope })).status, "ok");
              const saved = await store.save(state, associations, config);
              assert.equal((await loadReviewCheckpoint(root, old, { scope: checkpointScope })).status, "ok");
              assert.equal((await loadReviewCheckpoint(root, exchangeOld, { scope: checkpointScope })).status, "ok");
              replacementsSaved += 1;
              return saved;
            }
            return store.save(state, associations, config);
          },
        });
        const started = await controller.start([task("owner landing", "OWNER_LANDING")]);
        await waitFor(() => controller!.inspect(started.executionId).tasks[0]?.state === "landed", 30_000);
        assert.ok(replacementsSaved > 0, "the replacement was durably saved");
        const restored = await store.restore(root, checkpointScope);
        assert.ok(restored?.state.reviewWindow?.baseline);
        assert.deepEqual(restored.state.reviewWindow.baseline, state.reviewWindow!.baseline);
        assert.deepEqual(restored.state.reviewWindow.activeExchange?.baseline, state.reviewWindow!.activeExchange!.baseline);
        const restoredBaseline = restored.state.reviewWindow.baseline;
        assert.equal(restoredBaseline?.kind, "checkpoint");
        if (restoredBaseline?.kind !== "checkpoint") throw new Error("restored checkpoint missing");
        assert.equal((await loadReviewCheckpoint(root, restoredBaseline.descriptor, { scope: checkpointScope })).status, "ok");
        assert.equal((await loadReviewCheckpoint(root, old, { scope: checkpointScope })).status, distinct ? "ok" : "failed",
          "a shared owner is retired once, a last-question owner stays reachable");
        assert.equal((await loadReviewCheckpoint(root, exchangeOld, { scope: checkpointScope })).status, "failed",
          "a distinct superseded exchange owner is retired after the save");
        assert.deepEqual(await checkpointDiff(state, root), ["conversation.jsonl.pi-review-gate-state.json"],
          "the session sidecar is parent-owned and never selectively checkpointed as worker content");
      } finally {
        await controller?.shutdown().catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  // The save happens after the advance and never looks at the strategy, so Git
  // repeats one failure; raw covers all three.
  for (const failure of ["unavailable", "refused", "throws"] as const) {
    if (strategy === "git" && failure !== "refused") continue;
    test(`${strategy} parent replacement retains both generations when durable acknowledgement ${failure}`, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-review-parent-unsaved-${strategy}-`));
      let controller: BackgroundExecutionController | undefined;
      try {
        if (strategy === "git") await initGitRepo(root);
        const script = await writeLandingExecutorScript(root, [{ sentinel: "UNSAVED_LANDING", file: "landed.txt" }]);
        const sessionFile = join(root, "conversation.jsonl");
        await writeFile(sessionFile, "");
        const config = executionConfig(script);
        const state = Object.assign(createState(), { checkpointScope });
        rememberUserRequest(state, "land work without durable replacement");
        beginAgentRun(state);
        const captured = await captureReviewCheckpoint(root, `unsaved-old-${strategy}`, { scope: checkpointScope });
        assert.equal(captured.status, "ok");
        if (captured.status !== "ok") throw new Error("capture failed");
        const old = captured.value;
        setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: old, cwd: root, capturedAt: new Date().toISOString() });
        const store = new SessionStateStore({ sessionId: `unsaved-${strategy}-${failure}`, sessionFile, cwd: root });
        await store.save(state, { waveRoots: [], bundles: [] }, config);
        controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {},
          ...(failure === "unavailable" ? {} : { onAssociationsChanged: () => acknowledgeOwnerRetiringSave(async () => {
            if (failure === "throws" && state.reviewWindow?.baseline?.kind === "checkpoint"
              && state.reviewWindow.baseline.descriptor !== old) throw new Error("sidecar write failed");
            return false;
          }) }),
        });
        const started = await controller.start([task("unsaved landing", "UNSAVED_LANDING")]);
        await waitFor(() => controller!.inspect(started.executionId).tasks[0]?.state === "landed", 30_000);
        const landed = controller.inspect(started.executionId).tasks[0]!;
        assert.ok(landed.activity.some((entry) => /Parent checkpoint owners retained:.*session-sidecar/.test(entry.message)),
          "missing or failed durable save is reported without changing the landed outcome");
        const newWindow = state.reviewWindow?.baseline;
        const newExchange = state.reviewWindow?.activeExchange?.baseline;
        assert.equal(newWindow?.kind, "checkpoint");
        assert.equal(newExchange?.kind, "checkpoint");
        if (newWindow?.kind !== "checkpoint" || newExchange?.kind !== "checkpoint") throw new Error("new checkpoint missing");
        assert.equal((await loadReviewCheckpoint(root, old, { scope: checkpointScope })).status, "ok", "old sidecar can still restore");
        assert.equal((await loadReviewCheckpoint(root, newWindow.descriptor, { scope: checkpointScope })).status, "ok", "new window retained for later save");
        assert.equal((await loadReviewCheckpoint(root, newExchange.descriptor, { scope: checkpointScope })).status, "ok", "new exchange retained for later save");
        const restored = await store.restore(root, checkpointScope);
        assert.deepEqual(restored?.state.reviewWindow?.baseline?.kind === "checkpoint"
          ? restored.state.reviewWindow.baseline.descriptor : undefined, old, "restart recovers the last durable owner");
      } finally {
        await controller?.shutdown().catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

// The real extension passes acknowledgeOwnerRetiringSave(persistConfirmedSessionState)
// to the controller. Its serialized session writer is covered by the entrypoint
// owner-retirement tests; here the same receipt seam is driven by a real
// Git landing/sidecar with retirement inside the callback. The controller must
// not try to release the already-retired owner again. A raw parent cannot
// enter this real landing path: worker capture requires a Git source root and
// raw advancement refuses one. Raw session-owner saves are exercised by the
// entrypoint owner-retirement tests. The bare-save cases above exercise the
// other half of the contract (controller-owned retirement).
for (const strategy of ["git"] as const) {
  for (const distinct of [false, true]) {
    test(`${strategy} production save-and-retire receipt avoids duplicate release (${distinct ? "distinct" : "shared"} owners)`, async () => {
      const root = await mkdtemp(join(tmpdir(), `pi-review-parent-receipt-${strategy}-`));
      const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
      const originalRelease = checkpointModule.releaseReviewCheckpoint;
      let controller: BackgroundExecutionController | undefined;
      try {
        await initGitRepo(root);
        const script = await writeLandingExecutorScript(root, [{ sentinel: "RECEIPT_LANDING", file: "landed.txt" }]);
        const sessionFile = join(root, "conversation.jsonl");
        await writeFile(sessionFile, "");
        const config = executionConfig(script);
        const state = Object.assign(createState(), { checkpointScope });
        rememberUserRequest(state, "land with a session-owned save and retirement");
        beginAgentRun(state);
        const captured = await captureReviewCheckpoint(root, `receipt-${strategy}`, { scope: checkpointScope });
        assert.equal(captured.status, "ok");
        if (captured.status !== "ok") throw new Error("capture failed");
        const old = captured.value;
        setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: old, cwd: root, capturedAt: new Date().toISOString() });
        let exchangeOld = old;
        if (distinct) {
          const exchange = await captureReviewCheckpoint(root, `receipt-exchange-${strategy}`, { scope: checkpointScope });
          assert.equal(exchange.status, "ok");
          if (exchange.status !== "ok") throw new Error("exchange capture failed");
          exchangeOld = exchange.value;
          state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchangeOld, cwd: root, capturedAt: new Date().toISOString() };
          state.lastQuestionWindow = { ...state.reviewWindow!, id: 99, activeExchange: undefined };
        }
        const store = new SessionStateStore({ sessionId: `receipt-${strategy}-${distinct}`, sessionFile, cwd: root });
        const associations = { waveRoots: [], bundles: [] };
        assert.equal(await store.save(state, associations, config), true);
        const releases = new Map<string, number>();
        const retired = new Set<object>();
        checkpointModule.releaseReviewCheckpoint = async (cwd, descriptor) => {
          const id = JSON.stringify(descriptor);
          releases.set(id, (releases.get(id) ?? 0) + 1);
          return originalRelease(cwd, descriptor);
        };
        const notices: string[] = [];
        controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {}, notify: (message) => { notices.push(message); },
          onAssociationsChanged: (snapshot) => acknowledgeOwnerRetiringSave(async () => {
            const saved = await store.save(state, snapshot, config);
            if (!saved) return false;
            // Session owner ledger semantics: retire only descriptors absent
            // from ALL live windows, including lastQuestionWindow.
            const live = ownedReviewCheckpointDescriptors(state).some(({ descriptor }) => descriptor === old);
            if (!live && !retired.has(old)) {
              assert.equal((await checkpointModule.releaseReviewCheckpoint(root, old, { scope: checkpointScope })).status, "ok");
              retired.add(old);
            }
            if (exchangeOld !== old && !retired.has(exchangeOld)
              && !ownedReviewCheckpointDescriptors(state).some(({ descriptor }) => descriptor === exchangeOld)) {
              assert.equal((await checkpointModule.releaseReviewCheckpoint(root, exchangeOld, { scope: checkpointScope })).status, "ok");
              retired.add(exchangeOld);
            }
            return true;
          }),
        });
        const started = await controller.start([task("receipt landing", "RECEIPT_LANDING")]);
        await waitUntil(() => {
          const status = controller!.inspect(started.executionId).tasks[0];
          if (status?.state === "failed" || status?.state === "conflicted") throw new Error(`landing failed: ${JSON.stringify(status)}`);
          return status?.state === "landed";
        }, "production-receipt landing");
        const landed = controller.inspect(started.executionId).tasks[0]!;
        assert.equal(landed.activity.some((entry) => /Parent checkpoint owners retained/.test(entry.message)), false);
        assert.equal(notices.some((message) => /Parent checkpoint owners retained/.test(message)), false);
        assert.equal(releases.get(JSON.stringify(old)) ?? 0, distinct ? 0 : 1, "shared superseded owner released exactly once");
        if (distinct) assert.equal(releases.get(JSON.stringify(exchangeOld)), 1, "distinct superseded exchange released exactly once");
        assert.equal((await loadReviewCheckpoint(root, old, { scope: checkpointScope })).status, distinct ? "ok" : "failed");
        if (distinct) assert.equal((await loadReviewCheckpoint(root, exchangeOld, { scope: checkpointScope })).status, "failed");
        const restored = await store.restore(root, checkpointScope);
        assert.deepEqual(restored?.state.reviewWindow?.baseline, state.reviewWindow?.baseline);
        assert.deepEqual(restored?.state.reviewWindow?.activeExchange?.baseline, state.reviewWindow?.activeExchange?.baseline);
        for (const owner of ownedReviewCheckpointDescriptors(restored!.state)) {
          assert.equal((await loadReviewCheckpoint(owner.cwd, owner.descriptor, { scope: checkpointScope })).status, "ok", "every persisted owner remains restorable");
        }
      } finally {
        checkpointModule.releaseReviewCheckpoint = originalRelease;
        await controller?.shutdown().catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

test("active Git checkpoint advances only clean applied paths at conflict and selected resolution on mark-clean", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-checkpoint-conflict-"));
  let controller: BackgroundExecutionController | undefined;
  try {
    await initGitRepo(root, { "shared.txt": "base\n" });
    const script = await writeLandingExecutorScript(root, [{ sentinel: "LANDED_CONFLICT", file: "applied.txt", worktreeShared: "worker a\n",
      targetShared: join(root, "shared.txt"), targetSharedContent: "user a\n" }]);
    const config = executionConfig(script);
    const state = Object.assign(createState(), { checkpointScope });
    rememberUserRequest(state, "land a conflicting subtask");
    beginAgentRun(state);
    const armed = await captureReviewCheckpoint(root, "conflict-parent", { scope: checkpointScope });
    assert.equal(armed.status, "ok");
    if (armed.status !== "ok") throw new Error("checkpoint arm failed");
    setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: armed.value, cwd: root, capturedAt: new Date().toISOString() });
    await writeFile(join(root, "parent.txt"), "unreviewed\n");
    controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
    const started = await controller.start([task("conflict", "LANDED_CONFLICT")]);
    await waitUntil(() => controller!.inspect(started.executionId).tasks[0]?.state === "conflicted", "conflict materialization");
    assert.deepEqual(await checkpointDiff(state, root), ["parent.txt", "shared.txt"]);
    await writeFile(join(root, "shared.txt"), "resolved\n");
    assert.equal((await controller.markClean()).cleared, true);
    assert.deepEqual(await checkpointDiff(state, root), ["parent.txt", "shared.txt"]);
  } finally {
    await controller?.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("force-merge with an active parent checkpoint keeps unrelated edits anchored", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-checkpoint-force-"));
  let controller: BackgroundExecutionController | undefined;
  try {
    await initGitRepo(root);
    const executor = join(root, "force-executor.cjs");
    await writeFile(executor, [
      "#!/usr/bin/env node", "const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{",
      "fs.writeFileSync('draft.txt','force me\\n');",
      "setTimeout(()=>console.log(JSON.stringify({type:'assistant',text:'late completion'})),30000);});",
    ].join("\n"));
    await chmod(executor, 0o755);
    const config = normalizeConfig({
      enabled: true, review: { activeReviewers: [] },
      externalAgents: { "force-fake": { adapter: "run-as-binary", command: process.execPath, execution: { protocol: "pi-review-executor-jsonl-v1", args: [executor] } } },
      execution: { maxWorkers: 1, workerResources: { default: { selection: { source: "external", id: "force-fake" }, maxConcurrent: 1 } },
        routes: { execute: [{ resourceId: "default" }], research: [] } }, retainBundles: "always",
    });
    const state = Object.assign(createState(), { checkpointScope });
    rememberUserRequest(state, "force land work");
    beginAgentRun(state);
    const armed = await captureReviewCheckpoint(root, "force-parent", { scope: checkpointScope });
    assert.equal(armed.status, "ok");
    if (armed.status !== "ok") throw new Error("checkpoint arm failed");
    setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: armed.value, cwd: root, capturedAt: new Date().toISOString() });
    await writeFile(join(root, "parent.txt"), "unreviewed\n");
    controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
    const started = await controller.start([task("force", "write draft.txt")]);
    const taskId = started.tasks[0]!.taskId;
    await waitFor(() => controller!.inspect(started.executionId, taskId).tasks[0]?.state === "running");
    await waitForAsync(async () => {
      const waveRoot = controller!.inspect(started.executionId, taskId).tasks[0]?.waveRoot;
      return waveRoot ? readFile(join(waveRoot, "workers", taskId, "draft.txt"), "utf8").then(() => true, () => false) : false;
    });
    await controller.interrupt({ executionId: started.executionId, taskId, mode: "interrupt_as_failure", instructionId: "force-stop", actor: "user" });
    const landed = await controller.forceMerge({ executionId: started.executionId, taskId, mergeAnyhow: false, instructionId: "force-land", actor: "user" });
    assert.equal(landed.tasks[0]?.state, "landed");
    assert.deepEqual(await checkpointDiff(state, root), ["parent.txt"]);
  } finally {
    await controller?.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

for (const strategy of ["git", "raw"] as const) {
  test(`a ${strategy} parent edit during a paused worker survives conflict resolution in both checkpoint owners while distinct reviewed work advances`, async () => {
    const root = await mkdtemp(join(tmpdir(), `pi-review-running-overlap-${strategy}-`));
    let controller: BackgroundExecutionController | undefined;
    try {
      if (strategy === "git") await initGitRepo(root, { "shared.txt": "first\nsecond\n" });
      else await writeFile(join(root, "shared.txt"), "first\nsecond\n");
      const ready = join(root, "worker-ready");
      const release = join(root, "worker-release");
      const script = join(root, "paused-executor.cjs");
      await writeFile(script, [
        "const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{",
        "fs.writeFileSync('shared.txt','first\\nworker second\\n');",
        "fs.writeFileSync('independent.txt','reviewed worker\\n');",
        `fs.writeFileSync(${JSON.stringify(ready)},'ready');`,
        `const timer=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(release)}))return;`,
        "clearInterval(timer);console.log(JSON.stringify({type:'assistant',text:'done'}));},20);});",
      ].join("\n"));
      const config = executionConfig(script, {}, { passingReviewer: true });
      const state = Object.assign(createState(), { checkpointScope });
      rememberUserRequest(state, "keep parent edits reviewable during worker execution");
      beginAgentRun(state);
      const windowOld = await captureReviewCheckpoint(root, `running-${strategy}-window`, { scope: checkpointScope });
      const exchangeOld = await captureReviewCheckpoint(root, `running-${strategy}-exchange`, { scope: checkpointScope });
      assert.equal(windowOld.status, "ok");
      assert.equal(exchangeOld.status, "ok");
      if (windowOld.status !== "ok" || exchangeOld.status !== "ok") throw new Error("checkpoint capture failed");
      setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: windowOld.value, cwd: root, capturedAt: new Date().toISOString() });
      state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchangeOld.value, cwd: root, capturedAt: new Date().toISOString() };
      controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
      const started = await controller.start([task("paused overlap", "PAUSED_WORKER")]);
      await waitForAsync(() => readFile(ready, "utf8").then(() => true, () => false));
      await writeFile(join(root, "shared.txt"), "parent first\nsecond\n");
      await writeFile(release, "go");
      await waitFor(() => controller!.inspect(started.executionId).tasks[0]?.state === "conflicted", 30_000);
      assert.ok(controller.inspect(started.executionId).tasks[0]!.reviewStatus?.reviewers.includes("passing"));
      // Landing is path-atomic: even disjoint line edits to the same file
      // materialize a conflict. Resolve to the combined content explicitly.
      await writeFile(join(root, "shared.txt"), "parent first\nworker second\n");
      assert.equal((await controller.markClean()).cleared, true);
      assert.equal(controller.inspect(started.executionId).tasks[0]?.state, "landed");
      await rm(ready);
      await rm(release);
      for (const [owner, baseline] of [state.reviewWindow!.baseline, state.reviewWindow!.activeExchange!.baseline].entries()) {
        assert.equal(baseline?.kind, "checkpoint");
        if (baseline?.kind !== "checkpoint") throw new Error("missing owner");
        const now = await captureReviewCheckpoint(root, `running-${strategy}-current-${owner}`, { scope: checkpointScope });
        assert.equal(now.status, "ok", JSON.stringify(now));
        if (now.status !== "ok") throw new Error("current checkpoint missing");
        const diff = await compareReviewCheckpoints(root, baseline.descriptor, now.value, { scope: checkpointScope });
        assert.equal(diff.status, "ok");
        if (diff.status === "ok") assert.deepEqual(diff.value.changes.map((change) => change.path), ["shared.txt"],
          "the combined parent/worker path stays reviewable while independent reviewed work advances");
      }
    } finally {
      await controller?.shutdown().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`a parent edit to a worker-landed file remains in the ${strategy} checkpoint review window`, async () => {
    const root = await mkdtemp(join(tmpdir(), `pi-review-checkpoint-overlap-${strategy}-`));
    let controller: BackgroundExecutionController | undefined;
    try {
      // The landed shared.txt is asserted byte for byte, so this repository
      // pins its own checkout line endings.
      if (strategy === "git") await initExecutorFixtureRepo(root, { "shared.txt": "first\nsecond\n" });
      else await writeFile(join(root, "shared.txt"), "first\nsecond\n");
      const script = await writeLandingExecutorScript(root, [
        { sentinel: "LANDED_OVERLAP", file: "applied.txt", worktreeShared: "parent first\nworker second\n" },
      ]);
      const config = executionConfig(script);
      const state = Object.assign(createState(), { checkpointScope });
      rememberUserRequest(state, "land worker work while I edit");
      beginAgentRun(state);
      const armed = await captureReviewCheckpoint(root, "overlap-parent", { scope: checkpointScope });
      assert.equal(armed.status, "ok");
      if (armed.status !== "ok") throw new Error("checkpoint arm failed");
      setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: armed.value, cwd: root, capturedAt: new Date().toISOString() });
      await writeFile(join(root, "shared.txt"), "parent first\nsecond\n");
      controller = new BackgroundExecutionController({ config, state, cwd: () => root, pi: {} });
      const started = await controller.start([task("overlap", "LANDED_OVERLAP")]);
      await waitFor(() => controller!.inspect(started.executionId).tasks[0]?.state === "landed", 30_000);
      assert.equal(await readFile(join(root, "shared.txt"), "utf8"), "parent first\nworker second\n");
      assert.deepEqual(await checkpointDiff(state, root), ["shared.txt"],
        "the parent edit on the merged path stays reviewable while the independently applied path advances");
    } finally {
      await controller?.shutdown().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("raw selective advancement never reads or caps an oversized unselected new file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-raw-selective-"));
  try {
    await writeFile(join(root, "selected.txt"), "old\n");
    const armed = await captureReviewCheckpoint(root, "raw-base", { scope: checkpointScope });
    assert.equal(armed.status, "ok");
    if (armed.status !== "ok" || armed.value.kind !== "raw") throw new Error("raw checkpoint arm failed");
    await writeFile(join(root, "selected.txt"), "landed\n");
    const huge = await open(join(root, "unselected.dat"), "w");
    try { await huge.truncate(512 * 1024 * 1024 + 1); } finally { await huge.close(); }
    const advanced = await advanceRawReviewCheckpoint(root, armed.value, ["selected.txt"], "raw-advanced", { scope: checkpointScope });
    assert.equal(advanced.status, "ok", JSON.stringify(advanced));
    if (advanced.status !== "ok") return;
    const loaded = await loadReviewCheckpoint(root, advanced.value, { scope: checkpointScope });
    assert.equal(loaded.status, "ok");
    if (loaded.status === "ok" && loaded.value.kind === "raw") {
      assert.deepEqual(loaded.value.entries.map((entry) => entry.path), ["selected.txt"]);
      assert.equal(Buffer.from(loaded.value.entries[0]!.contentB64!, "base64").toString(), "landed\n");
    }
    assert.equal((await loadReviewCheckpoint(root, armed.value, { scope: checkpointScope })).status, "ok", "old owner stays intact");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── #803: a failed OPTIONAL parent review-evidence advance never gates work ──
// The selective parent advance is bookkeeping that runs after the workspace
// already changed. These tests make the REAL `advanceRawReviewCheckpoint` /
// `advanceGitCheckpoint` call fail through its own typed failure path by
// damaging the review window's own durable record from the existing
// `checkpointParent` fault seam — which runs after the landing mutated the
// workspace and after the landing-boundary guard — and then assert the whole
// lifecycle: the landing and the conflict-gate handoff survive, the failure is
// an observable warning naming the operation and reason, both BEFORE owners and
// the exchange's evidence/event offsets stay exactly as they were, and a
// genuine validation error still refuses to change anything. No checkpoint,
// landing, or gate code is stubbed; only the fixture data is synthetic.

/** Make the window's own durable parent record unusable, so the next real
 * advance attempt returns its own typed failure. */
async function damageParentCheckpointRecord(root: string, descriptor: ReviewCheckpointDescriptor): Promise<void> {
  if (descriptor.kind === "git") {
    const git = descriptor.checkpoint;
    await rm(join(git.gitDir, SCRATCH_SUBDIR, git.windowId, `arm-${git.armId}`, "record.json"), { force: true });
    return;
  }
  await rm(rawReviewCheckpointRecordPath(checkpointScope, await realpath(root), descriptor), { force: true });
}

/** The live checkpoint difference against the WINDOW owner specifically (the
 * exchange owner is the damaged one in the raw lifecycle test). */
async function windowOwnerCheckpointDiff(state: ReviewGateState, root: string): Promise<string[]> {
  const baseline = state.reviewWindow?.baseline;
  assert.equal(baseline?.kind, "checkpoint");
  if (baseline?.kind !== "checkpoint") throw new Error("missing window checkpoint owner");
  const current = await captureReviewCheckpoint(root, `advance-current-${Date.now()}-${Math.random().toString(16).slice(2)}`, { scope: checkpointScope });
  assert.equal(current.status, "ok", JSON.stringify(current));
  if (current.status !== "ok") throw new Error("current checkpoint missing");
  const compared = await compareReviewCheckpoints(root, baseline.descriptor, current.value, { scope: checkpointScope });
  assert.equal(compared.status, "ok", JSON.stringify(compared));
  return compared.status === "ok" ? compared.value.changes.map((change) => change.path).sort() : [];
}

function exchangeOffsets(window: ReviewWindow): { events: number; summaries: number; requests: number } {
  const active = window.activeExchange!;
  return { events: active.evidenceEventStart, summaries: active.assistantSummaryStart, requests: active.requestHistoryStart };
}

test("a raw parent review-evidence advance failure stays a warning: the landing, both BEFORE owners, the exchange offsets, and the retained owner's coverage all survive", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-advance-fail-raw-"));
  const script = await writeLandingExecutorScript(root, [{ sentinel: "ADVANCE_FAIL_LANDING", file: "landed.txt" }]);
  const config = executionConfig(script);
  const state = Object.assign(createState(), { checkpointScope });
  rememberUserRequest(state, "land a subtask while the parent review evidence is checkpointed");
  beginAgentRun(state);
  const windowArmed = await captureReviewCheckpoint(root, "advance-fail-window", { scope: checkpointScope });
  const exchangeArmed = await captureReviewCheckpoint(root, "advance-fail-exchange", { scope: checkpointScope });
  assert.equal(windowArmed.status, "ok", JSON.stringify(windowArmed));
  assert.equal(exchangeArmed.status, "ok", JSON.stringify(exchangeArmed));
  if (windowArmed.status !== "ok" || exchangeArmed.status !== "ok") throw new Error("checkpoint arm failed");
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: windowArmed.value, cwd: root, capturedAt: new Date().toISOString() });
  state.reviewWindow!.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchangeArmed.value, cwd: root, capturedAt: new Date().toISOString() };
  const windowOwner = state.reviewWindow!.baseline!;
  const exchangeOwner = state.reviewWindow!.activeExchange!.baseline!;
  const offsets = exchangeOffsets(state.reviewWindow!);
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const notices: string[] = [];
  const releases: string[] = [];
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalRelease = checkpointModule.releaseReviewCheckpoint;
  checkpointModule.releaseReviewCheckpoint = (cwd, descriptor, options) => {
    releases.push(JSON.stringify(descriptor));
    return originalRelease(cwd, descriptor, options);
  };
  let advanceAttempts = 0;
  let controller: BackgroundExecutionController | undefined;
  try {
    controller = new BackgroundExecutionController({
      config, state, cwd: () => root, pi: {},
      notify: (message) => { notices.push(message); },
      faults: { checkpointParent: async () => {
        advanceAttempts += 1;
        // The exchange owner's own record becomes unusable just before the
        // optional advance: the window owner composes first, then the exchange
        // advance fails with its own typed failure.
        await damageParentCheckpointRecord(root, exchangeArmed.value);
      } },
    });
    const started = await controller.start([task("advance failure", "ADVANCE_FAIL_LANDING")]);
    const taskId = started.tasks[0]!.taskId;
    await waitFor(() => controller!.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
    const landed = controller.inspect(started.executionId, taskId).tasks[0]!;
    assert.equal(landed.state, "landed", "a failed optional advance never invalidates the landing");
    assert.equal(await readFile(join(root, "landed.txt"), "utf8"), "landed.txt landed\n");
    assert.equal(advanceAttempts, 1, "the optional advance ran once for this landing");
    // The failure is an observable warning naming the operation and reason, in
    // task activity and on the notify path, with no false pass — and it is the
    // ledger's own warning, not the tolerated-bookkeeping fallback.
    const warnings = (landed.activity ?? []).filter((event) => /Parent review-evidence advance failed/.test(event.message));
    assert.equal(warnings.length, 1, "one advance failure is reported once");
    assert.equal(warnings[0]!.phase, "bookkeeping");
    assert.match(warnings[0]!.message, /advanceRawReviewCheckpoint refused \(raw_checkpoint_failed\): checkpoint record damaged/);
    assert.match(warnings[0]!.message, /This advance left both prior checkpoint owners and the evidence\/event offsets unchanged/);
    assert.match(warnings[0]!.message, /did not checkpoint away the landed paths/);
    assert.match(warnings[0]!.message, /established no review success/);
    assert.equal(/stays reviewable|original coverage/.test(warnings[0]!.message), false,
      "the notice never promises that a retained record is still usable or comparable");
    assert.equal((landed.activity ?? []).filter((event) => /parent checkpoint failed|bookkeeping failed/i.test(event.message)).length, 0,
      "the ledger handles the advance failure instead of the tolerated-bookkeeping fallback");
    assert.ok(notices.some((message) => /parent review-evidence advance failed: advanceRawReviewCheckpoint refused/.test(message)));
    assert.ok((landed.activity ?? []).every((event) => !/review passed|verdict|snapshot coverage/i.test(event.message)),
      "no review success is asserted by the advance-failure path");
    // Both BEFORE owners stay exactly where they were: same baseline objects,
    // same descriptors, no promotion of the composed generation.
    assert.equal(state.reviewWindow!.baseline, windowOwner);
    assert.equal(state.reviewWindow!.activeExchange!.baseline, exchangeOwner);
    assert.equal((state.reviewWindow!.baseline as UnifiedReviewBaseline).descriptor, windowArmed.value);
    assert.equal((state.reviewWindow!.activeExchange!.baseline as UnifiedReviewBaseline).descriptor, exchangeArmed.value);
    // The evidence/event offsets a successful advance would have reset are intact.
    assert.deepEqual(exchangeOffsets(state.reviewWindow!), offsets);
    // Only the positively owned composed generation is released; neither old
    // owner is, and nothing damaged is touched.
    assert.equal(releases.length, 1, "only the unreferenced composite is released");
    assert.notEqual(releases[0], JSON.stringify(windowArmed.value), "the retained window owner is never released");
    assert.notEqual(releases[0], JSON.stringify(exchangeArmed.value), "the damaged exchange owner is never released");
    // Original coverage is retained: the landed diff was not checkpointed away,
    // so the next ordinary model-idle review still sees it beside the parent's
    // own edit.
    assert.deepEqual(await windowOwnerCheckpointDiff(state, root), ["landed.txt", "parent.txt"]);
    // The distinction the notice draws: leaving both prior owners in place is
    // not a claim that every retained record is usable. The damaged exchange
    // owner stays pinned and unreleased, and it is not comparable at all; only
    // the intact window owner above carries the retained coverage.
    assert.equal((await loadReviewCheckpoint(root, exchangeArmed.value, { scope: checkpointScope })).status, "failed",
      "the damaged owner is retained unreleased but is not usable evidence, exactly as the warning states");
    const window = state.reviewWindow!;
    const queuedCheckpointFailure = reviewCheckpointFailureFor(window);
    assert.match(queuedCheckpointFailure ?? "", /^advanceRawReviewCheckpoint refused \(raw_checkpoint_failed\)/,
      "the real controller handed the optional failure to the unchanged Primary window");
    const settleParent = (snapshotFailureFallback: boolean) => runReview({
      cwd: root, before: windowOwner, window, request: "review the parent contribution",
      config: { ...executionConfig(script, {}, { passingReviewer: true }), retainBundles: "never" },
      evidence: window.evidence, evidencePolicy: { scope: "primary", toolOnly: false, snapshotFailureFallback },
      checkpointScope, queuedCheckpointFailure, requireNewToolActivity: true,
      notify: (message) => { notices.push(message); },
    });
    const unreviewed = await settleParent(false);
    assert.equal(unreviewed.noReviewReason, "snapshot_evidence_unavailable");
    assert.equal(unreviewed.result, undefined, "Off never substitutes a reviewer or records a verdict");
    assert.match(unreviewed.evidenceCoverageNotice ?? "", /parent_checkpoint_advance: raw_checkpoint_failed/);
    const fallback = await settleParent(true);
    assert.equal(fallback.evidenceMethod, "tool-only-fallback");
    assert.equal(fallback.result?.verdict, "pass", "On can run a real parent reviewer on non-snapshot evidence");
    assert.match(fallback.evidenceCoverageNotice ?? "", /parent_checkpoint_advance: raw_checkpoint_failed.*no snapshot coverage/);
    assert.equal(fallback.reviewedBaseline?.kind, "tool", "neither failed owner is certified");
    await controller.shutdown();
  } finally {
    checkpointModule.releaseReviewCheckpoint = originalRelease;
    await controller?.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("a Git parent review-evidence advance failure is the same warning and never promotes or releases a parent checkpoint owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-advance-fail-git-"));
  // The landed file is asserted byte for byte, so this repository pins its own
  // checkout line endings.
  await initExecutorFixtureRepo(root);
  const script = await writeLandingExecutorScript(root, [{ sentinel: "ADVANCE_FAIL_GIT", file: "landed.txt" }]);
  const config = executionConfig(script);
  const state = Object.assign(createState(), { checkpointScope });
  rememberUserRequest(state, "land a subtask in a Git workspace with a failing parent advance");
  beginAgentRun(state);
  const armed = await captureReviewCheckpoint(root, "advance-fail-git", { scope: checkpointScope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok") throw new Error("checkpoint arm failed");
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: armed.value, cwd: root, capturedAt: new Date().toISOString() });
  const windowOwner = state.reviewWindow!.baseline!;
  const exchangeOwner = state.reviewWindow!.activeExchange!.baseline!;
  const offsets = exchangeOffsets(state.reviewWindow!);
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const notices: string[] = [];
  const releases: string[] = [];
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalRelease = checkpointModule.releaseReviewCheckpoint;
  checkpointModule.releaseReviewCheckpoint = (cwd, descriptor, options) => {
    releases.push(JSON.stringify(descriptor));
    return originalRelease(cwd, descriptor, options);
  };
  let advanceAttempts = 0;
  let controller: BackgroundExecutionController | undefined;
  try {
    controller = new BackgroundExecutionController({
      config, state, cwd: () => root, pi: {},
      notify: (message) => { notices.push(message); },
      faults: { checkpointParent: async () => {
        advanceAttempts += 1;
        await damageParentCheckpointRecord(root, armed.value);
      } },
    });
    const started = await controller.start([task("git advance failure", "ADVANCE_FAIL_GIT")]);
    const taskId = started.tasks[0]!.taskId;
    await waitFor(() => controller!.inspect(started.executionId, taskId).tasks[0]?.state === "landed", 30_000);
    const landed = controller.inspect(started.executionId, taskId).tasks[0]!;
    assert.equal(landed.state, "landed", "the Git landing survives its failed optional advance");
    assert.equal(await readFile(join(root, "landed.txt"), "utf8"), "landed.txt landed\n");
    assert.equal(advanceAttempts, 1);
    const warnings = (landed.activity ?? []).filter((event) => /Parent review-evidence advance failed/.test(event.message));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!.message, /advanceGitCheckpoint refused \(checkpoint_data_missing\)/);
    assert.equal((landed.activity ?? []).filter((event) => /parent checkpoint failed|bookkeeping failed/i.test(event.message)).length, 0,
      "the ledger handles the Git advance failure instead of the tolerated-bookkeeping fallback");
    assert.ok(notices.some((message) => /parent review-evidence advance failed: advanceGitCheckpoint refused/.test(message)));
    assert.equal(state.reviewWindow!.baseline, windowOwner);
    assert.equal(state.reviewWindow!.activeExchange!.baseline, exchangeOwner);
    assert.deepEqual(exchangeOffsets(state.reviewWindow!), offsets);
    assert.equal(releases.length, 0, "a first-owner failure composes nothing, so nothing is released");
    await controller.shutdown();
  } finally {
    checkpointModule.releaseReviewCheckpoint = originalRelease;
    await controller?.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("a failing parent advance preserves the conflict gate handoff: markers stay gated, unresolved markers still refuse clearance, and validated clearance still lands", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-review-advance-fail-conflict-"));
  await writeFile(join(root, "shared.txt"), "base\n");
  const script = await writeLandingExecutorScript(root, [{
    sentinel: "ADVANCE_FAIL_CONFLICT", file: "applied.txt",
    worktreeShared: "worker a\n", targetShared: join(root, "shared.txt"), targetSharedContent: "user a\n",
  }]);
  // Landed-change review off: the ordinary landing/conflict path still runs the
  // selective parent advance, which is what must stop gating the handoff.
  const config = executionConfig(script, {});
  const state = Object.assign(createState(), { checkpointScope });
  rememberUserRequest(state, "land conflicting work while I resolve it");
  beginAgentRun(state);
  const armed = await captureReviewCheckpoint(root, "advance-fail-conflict", { scope: checkpointScope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok") throw new Error("checkpoint arm failed");
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: armed.value, cwd: root, capturedAt: new Date().toISOString() });
  const windowOwner = state.reviewWindow!.baseline!;
  const exchangeOwner = state.reviewWindow!.activeExchange!.baseline!;
  const offsets = exchangeOffsets(state.reviewWindow!);
  let advanceAttempts = 0;
  const notices: string[] = [];
  let advanceNotices = 0;
  let noticesDelivered = false;
  let releaseNotices: () => void = () => {};
  // A notification that stays pending until this test releases it: materialized
  // markers are gated only after the ledger returns, so the handoff must not
  // wait for UI delivery.
  const noticeDelivery = new Promise<void>((resolve) => { releaseNotices = () => { noticesDelivered = true; resolve(); }; });
  const noticeGuard = setTimeout(releaseNotices, 15_000); // deadlock guard only
  let controller: BackgroundExecutionController | undefined;
  try {
    controller = new BackgroundExecutionController({
      config, state, cwd: () => root, pi: {},
      notify: (message) => {
        notices.push(message);
        // Only the advance-failure notice is deferred, so no unrelated
        // lifecycle step can be stalled by this fixture.
        if (/parent review-evidence advance failed/.test(message)) advanceNotices += 1;
        return /parent review-evidence advance failed/.test(message) ? noticeDelivery : undefined;
      },
      faults: { checkpointParent: async () => {
        advanceAttempts += 1;
        await damageParentCheckpointRecord(root, armed.value);
      } },
    });
    const started = await controller.start([task("conflict with a failing advance", "ADVANCE_FAIL_CONFLICT")]);
    await waitUntil(() => controller!.inspect(started.executionId).tasks[0]?.state === "conflicted", "conflict materialization in the parent workspace");
    // 1) The gate handoff survived the failed optional advance: the materialized
    // markers are gated, the task is blocked as conflicted, and the failure is
    // visible instead of escaping.
    const gate = controller.inspect(started.executionId).conflictGate;
    assert.ok(gate, "the conflict gate must still be installed after the optional advance failed");
    assert.deepEqual([...gate!.paths], ["shared.txt"]);
    assert.match(await readFile(join(root, "shared.txt"), "utf8"), /^<<<<<<< /m);
    const conflicted = controller.inspect(started.executionId).tasks[0]!;
    assert.equal(conflicted.state, "conflicted", "a failed advance never reclassifies a gated conflict");
    assert.equal(advanceAttempts, 1, "the materialization path attempted the advance once");
    assert.ok((conflicted.activity ?? []).some((event) => /Parent review-evidence advance failed: advanceRawReviewCheckpoint refused/.test(event.message)),
      "the gate-install path reports the advance failure as a warning");
    assert.ok(advanceNotices > 0, "the advance-failure warning reached the notifier");
    assert.equal(noticesDelivered, false, "the gate handoff completed while the notification was still pending");
    assert.equal(state.reviewWindow!.baseline, windowOwner);
    assert.equal(state.reviewWindow!.activeExchange!.baseline, exchangeOwner);
    releaseNotices();
    clearTimeout(noticeGuard);
    assert.equal(noticesDelivered, true, "the released notification settles normally");
    // 2) SAFETY: a genuine validation error still prevents changes. Unresolved
    // markers refuse clearance before any parent advance is attempted again.
    await assert.rejects(controller.markClean(), /Conflict markers remain/);
    assert.equal(controller.inspect(started.executionId).tasks[0]?.state, "conflicted",
      "the tolerated advance path cannot land an unresolved conflict");
    assert.ok(controller.inspect(started.executionId).conflictGate, "the gate stays installed while markers remain unresolved");
    assert.equal(advanceAttempts, 1, "marker validation refused before any further advance attempt");
    assert.deepEqual(exchangeOffsets(state.reviewWindow!), offsets);
    // 3) Validated clearance still completes: the gate is cleared and the task
    // lands. MarkClean's own parent-checkpoint bookkeeping returns before the
    // optional advance (a human-resolved conflict stays primary-review
    // evidence), so the one materialization-path warning stays the only one.
    await writeFile(join(root, "shared.txt"), "resolved\n");
    const outcome = await controller.markClean();
    assert.ok(outcome.cleared, "a failed optional advance must not block validated clearance");
    assert.ok(outcome.paths.includes("shared.txt"));
    assert.equal(controller.inspect(started.executionId).conflictGate, undefined, "the cleared gate is gone");
    assert.equal(controller.inspect(started.executionId).tasks[0]?.state, "landed");
    assert.equal(advanceAttempts, 2, "clearance still runs its parent-checkpoint bookkeeping call, which returns before the optional advance for a human-resolved conflict");
    assert.equal((controller.inspect(started.executionId).tasks[0]!.activity ?? []).filter((event) => /Parent review-evidence advance failed/.test(event.message)).length, 1,
      "the one failed advance is reported exactly once");
    assert.equal(state.reviewWindow!.baseline, windowOwner, "clearance never promoted an owner the advance did not produce");
    assert.deepEqual(exchangeOffsets(state.reviewWindow!), offsets);
    await controller.shutdown();
  } finally {
    clearTimeout(noticeGuard);
    await controller?.shutdown().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * #803 handoff-seam fixture: drive the ledger directly to observe exactly
 * when it reports a failure. Uses real raw checkpoint records, a genuinely
 * damaged owner, and real advance/release operations.
 */
async function setupLedgerAdvanceFailure(
  unique: string,
  options: { distinct: boolean; supersedeWindow?: boolean; refuseRelease?: boolean; throwingActivitySink?: boolean; reviewCaptureTimeoutMs?: number },
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), `pi-review-advance-ledger-${unique}-`)));
  const scope = testCheckpointScope(disposableAgentDir(), unique);
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] }, reviewCaptureTimeoutMs: options.reviewCaptureTimeoutMs });
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose parent advance fails");
  beginAgentRun(state);
  const windowArmed = await captureReviewCheckpoint(root, `${unique}-window`, { scope });
  assert.equal(windowArmed.status, "ok", JSON.stringify(windowArmed));
  if (windowArmed.status !== "ok") throw new Error("window checkpoint arm failed");
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: windowArmed.value, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const taskBaseline = window.baseline!;
  let exchangeOld = windowArmed.value;
  if (options.distinct) {
    const exchange = await captureReviewCheckpoint(root, `${unique}-exchange`, { scope });
    assert.equal(exchange.status, "ok", JSON.stringify(exchange));
    if (exchange.status !== "ok") throw new Error("exchange checkpoint arm failed");
    exchangeOld = exchange.value;
    window.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchangeOld, cwd: root, capturedAt: new Date().toISOString() };
  }
  const offsets = exchangeOffsets(window);
  // Damage the exchange owner's own record: the real advance returns its own
  // typed failure. With distinct owners the window owner composes first, so
  // the superseded composite exercises the positively-owned cleanup path.
  assert.equal(exchangeOld.kind, "raw", "this fixture arms a raw parent checkpoint");
  if (exchangeOld.kind !== "raw") throw new Error("expected a raw parent checkpoint");
  if (!options.reviewCaptureTimeoutMs) await rm(rawReviewCheckpointRecordPath(scope, root, exchangeOld), { force: true });
  if (options.supersedeWindow) {
    // Model another landing replacing the window's owner while this advance is
    // in flight: the ledger's first read captures the owner it checks against,
    // every later read sees the replacement.
    let current: ReviewBaseline | undefined = taskBaseline;
    const replacement: ReviewBaseline = { ...taskBaseline };
    let reads = 0;
    Object.defineProperty(window, "baseline", {
      configurable: true,
      enumerable: true,
      get: () => (reads++ === 0 ? current : replacement),
      set: (value: ReviewBaseline | undefined) => { current = value; },
    });
  }
  const activities: Array<{ phase: string; message: string }> = [];
  const notices: string[] = [];
  const handoffs: Array<{ window: ReviewWindow; detail: string }> = [];
  const releases: string[] = [];
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalRelease = checkpointModule.releaseReviewCheckpoint;
  checkpointModule.releaseReviewCheckpoint = async (cwd, descriptor, releaseOptions) => {
    releases.push(JSON.stringify(descriptor));
    if (options.refuseRelease) return { status: "failed", reason: "raw_checkpoint_failed", detail: "synthetic cleanup refusal" };
    return await originalRelease(cwd, descriptor, releaseOptions);
  };
  const ledger = new ParentCheckpointLedger({
    config: () => config,
    state: () => state,
    cwd: () => root,
    notify: (message) => {
      notices.push(message);
      // Notification delivery is best effort and never awaited: a rejection
      // must neither fail the caller nor surface as an unhandled rejection.
      return /(parent review-evidence advance failed|parent checkpoint composite retained)/i.test(message)
        ? Promise.reject(new Error("synthetic notification failure"))
        : undefined;
    },
    // A failed optional advance must never reach the durable sidecar writer.
    associationsSnapshot: () => { throw new Error("a failed optional advance must not reach the sidecar save"); },
    addActivityContext: (_context, phase, message) => {
      if (options.throwingActivitySink) throw new Error("synthetic activity sink failure");
      activities.push({ phase, message });
    },
    onReviewCheckpointAdvanceFailure: (handoffWindow, detail) => { handoffs.push({ window: handoffWindow, detail }); },
  });
  return {
    root, state, window, offsets, activities, notices, handoffs, releases, ledger,
    windowOld: windowArmed.value, exchangeOld,
    run: () => ledger.checkpointParent(
      window.id, taskBaseline,
      new Map([[windowArmed.value, new Set(["parent.txt"])], [exchangeOld, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
      root, ["landed.txt"], { taskId: unique }, { reviewed: true, detail: "subtask review passed" },
    ),
    restore: async () => {
      checkpointModule.releaseReviewCheckpoint = originalRelease;
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("one post-landing deadline discards both late and earlier composites without moving either owner", async t => {
  const f = await setupLedgerAdvanceFailure("advance-timeout", { distinct: true, reviewCaptureTimeoutMs: 1200 });
  const checkpoints = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const advance = checkpoints.advanceRawReviewCheckpoint;
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  checkpoints.advanceRawReviewCheckpoint = async (...args) => {
    const result = await advance(...args);
    assert.equal(result.status, "ok");
    elapsed += 650;
    return result;
  };
  try {
    await f.run();
    assert.equal(f.handoffs.length, 1);
    assert.match(f.handoffs[0]!.detail, /timed out after 1200 ms/);
    assert.ok(f.notices.some(message => /timed out/.test(message)));
    assert.equal((f.window.baseline as UnifiedReviewBaseline).descriptor, f.windowOld);
    assert.equal((f.window.activeExchange!.baseline as UnifiedReviewBaseline).descriptor, f.exchangeOld);
    assert.deepEqual(exchangeOffsets(f.window), f.offsets);
    assert.equal(f.releases.length, 2);
    assert.equal(releaseCount(f.releases, f.windowOld), 0);
    assert.equal(releaseCount(f.releases, f.exchangeOld), 0);
    t.mock.restoreAll();
    const script = await writeLandingExecutorScript(f.root, [{ sentinel: "ADVANCE_TIMEOUT", file: "landed.txt" }]);
    for (const snapshotFailureFallback of [false, true]) {
      const settled = await runReview({
        cwd: f.root, before: f.window.baseline!, window: f.window, request: "review the parent contribution",
        config: { ...executionConfig(script, {}, { passingReviewer: true }), retainBundles: "never" },
        evidence: f.window.evidence, evidencePolicy: { scope: "primary", toolOnly: false, snapshotFailureFallback },
        checkpointScope: f.state.checkpointScope, queuedCheckpointFailure: f.handoffs[0]!.detail,
        requireNewToolActivity: true,
      });
      assert.match(settled.evidenceCoverageNotice ?? "", /parent_checkpoint_advance: capture_timeout/);
      if (snapshotFailureFallback) assert.equal(settled.evidenceMethod, "tool-only-fallback");
      else assert.equal(settled.noReviewReason, "snapshot_evidence_unavailable");
    }
  } finally {
    checkpoints.advanceRawReviewCheckpoint = advance;
    await f.restore();
  }
});

test("a legacy post-landing deadline preserves the snapshot but does not mask a racing error", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "prg-legacy-advance-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = normalizeConfig({ reviewCaptureTimeoutMs: 400 });
  const { state, baseline } = await armParentReviewWindow(root, config);
  const window = state.reviewWindow!;
  const original = window.baseline;
  const handoffs: string[] = [];
  const ledger = new ParentCheckpointLedger({
    config: () => config, state: () => state, cwd: () => root,
    associationsSnapshot: () => { throw new Error("unexpected save"); },
    addActivityContext: () => {},
    onReviewCheckpointAdvanceFailure: (_, detail) => { handoffs.push(detail); },
  });
  let now = 0;
  let fail = false;
  t.mock.method(performance, "now", () => now);
  t.mock.method(require("../src/capture"), "createWorkspaceSnapshot", async () => {
    now += 500;
    if (fail) throw new Error("independent failure");
    return baseline;
  });
  const advance = () => ledger.checkpointParent(window.id, original, baseline, root, ["file.txt"], {}, { reviewed: true });
  await advance();
  assert.equal(window.baseline, original);
  assert.match(handoffs[0]!, /advanceReviewCheckpoint refused \(capture_timeout\)/);
  fail = true;
  await assert.rejects(advance(), /independent failure/);
  assert.equal(handoffs.length, 1);
});

test("the ledger hands the still-current window to onReviewCheckpointAdvanceFailure exactly once, releasing only its own composite", async () => {
  const f = await setupLedgerAdvanceFailure("handoff-once", { distinct: true });
  try {
    await f.run();
    assert.equal(f.handoffs.length, 1, "the current window is handed off exactly once");
    assert.equal(f.handoffs[0]!.window, f.window);
    assert.match(f.handoffs[0]!.detail, /advanceRawReviewCheckpoint refused \(raw_checkpoint_failed\): checkpoint record damaged/);
    assert.equal(f.activities.filter((event) => event.phase === "bookkeeping" && /Parent review-evidence advance failed/.test(event.message)).length, 1);
    assert.ok(f.notices.some((message) => /parent review-evidence advance failed: advanceRawReviewCheckpoint refused/.test(message)));
    // No promotion, and the exchange's evidence/event offsets are untouched.
    assert.equal(f.window.baseline?.kind, "checkpoint");
    assert.equal((f.window.baseline as UnifiedReviewBaseline).descriptor, f.windowOld);
    assert.equal((f.window.activeExchange!.baseline as UnifiedReviewBaseline).descriptor, f.exchangeOld);
    assert.deepEqual(exchangeOffsets(f.window), f.offsets);
    // Only the positively owned composed generation is released; both BEFORE
    // owners stay pinned.
    assert.equal(releaseCount(f.releases, f.windowOld), 0, "the retained window owner is never released");
    assert.equal(releaseCount(f.releases, f.exchangeOld), 0, "the damaged exchange owner is never released");
    assert.equal(f.releases.length, 1, "exactly the unreferenced composite is released");
  } finally {
    await f.restore();
  }
});

function releaseCount(releases: readonly string[], descriptor: ReviewCheckpointDescriptor): number {
  return releases.filter((released) => released === JSON.stringify(descriptor)).length;
}

test("a window whose owners were superseded mid-advance is not handed off, while the warning is still recorded", async () => {
  const f = await setupLedgerAdvanceFailure("handoff-superseded", { distinct: false, supersedeWindow: true });
  try {
    await f.run();
    assert.equal(f.handoffs.length, 0, "a superseded window belongs to the landing that replaced its owners");
    assert.equal(f.activities.filter((event) => /Parent review-evidence advance failed/.test(event.message)).length, 1,
      "the warning is recorded even when no handoff is allowed");
    assert.ok(f.notices.some((message) => /parent review-evidence advance failed/.test(message)));
    assert.equal(f.releases.length, 0, "nothing was composed, so nothing is released");
  } finally {
    await f.restore();
  }
});

test("a refused composite cleanup warns and retains without masking the advance failure or duplicating the handoff", async () => {
  const f = await setupLedgerAdvanceFailure("cleanup-refused", { distinct: true, refuseRelease: true });
  try {
    await f.run();
    assert.equal(f.activities.filter((event) => /Parent review-evidence advance failed: advanceRawReviewCheckpoint refused/.test(event.message)).length, 1,
      "the advance failure stays the reported failure");
    assert.equal(f.activities.filter((event) => /Parent checkpoint composite retained: release refused \(raw_checkpoint_failed\): synthetic cleanup refusal/.test(event.message)).length, 1,
      "the refused cleanup warns and retains");
    assert.equal(f.handoffs.length, 1, "the handoff stays exactly once even when cleanup is refused");
    assert.equal(f.releases.length, 1, "only the positively owned composite cleanup was attempted");
    assert.deepEqual(exchangeOffsets(f.window), f.offsets);
  } finally {
    await f.restore();
  }
});

test("a throwing activity sink cannot suppress the guarded handoff or either warning when composite cleanup is refused", async () => {
  const f = await setupLedgerAdvanceFailure("sink-throws", { distinct: true, refuseRelease: true, throwingActivitySink: true });
  try {
    await f.run();
    assert.equal(f.handoffs.length, 1, "the guarded handoff still runs when the activity sink throws");
    assert.ok(f.notices.some((message) => /parent review-evidence advance failed: advanceRawReviewCheckpoint refused/.test(message)),
      "the advance-failure warning is still delivered");
    assert.ok(f.notices.some((message) => /parent checkpoint composite retained: release refused/.test(message)),
      "the refused-cleanup warning is still delivered");
    assert.ok(f.notices.every((message) => message.startsWith("review gate: ") && !message.includes("review gate: review gate:")),
      "each notification is prefixed exactly once");
    assert.equal(f.releases.length, 1, "the refused cleanup was still attempted for the positively owned composite");
    assert.equal((f.window.baseline as UnifiedReviewBaseline).descriptor, f.windowOld, "a throwing sink never promotes an owner");
    assert.deepEqual(exchangeOffsets(f.window), f.offsets);
  } finally {
    await f.restore();
  }
});

test("a raw workspace path retargeted during the advance cannot promote composed evidence: no promotion, handoff, offset reset, or sidecar write", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-symlink-"));
  const realRoot = join(base, "real");
  const realWorkspace = join(realRoot, "inner");
  const movedRoot = join(base, "moved");
  const movedWorkspace = join(movedRoot, "inner");
  const link = join(base, "workspace");
  await mkdir(realWorkspace, { recursive: true });
  await mkdir(movedWorkspace, { recursive: true });
  await plantDirectoryLink(realRoot, link);
  // The caller's live source path reaches the workspace through an ancestor
  // symlink; the descriptor binds the canonical directory behind it.
  const sourcePath = join(link, "inner");
  const scope = testCheckpointScope(disposableAgentDir(), "symlink-retarget");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  await writeFile(join(realWorkspace, "parent.txt"), "unreviewed parent edit\n");
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work while the workspace path is retargeted");
  beginAgentRun(state);
  const armed = await captureReviewCheckpoint(realWorkspace, "symlink-retarget", { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok" || armed.value.kind !== "raw") throw new Error("raw checkpoint arm failed");
  const descriptor = armed.value;
  assert.equal(descriptor.root, await realpath(realWorkspace), "the descriptor binds the canonical directory behind the symlink");
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor, cwd: realWorkspace, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const handoffs: string[] = [];
  const releases: string[] = [];
  let sidecarWrites = 0;
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalAdvance = checkpointModule.advanceRawReviewCheckpoint;
  const originalRelease = checkpointModule.releaseReviewCheckpoint;
  // The real raw advance runs and composes; the ancestor symlink is retargeted
  // while the ledger is inside that call, which only the ledger's own
  // revalidation can notice.
  checkpointModule.advanceRawReviewCheckpoint = async (root, rawDescriptor, paths, id, advanceOptions) => {
    const result = await originalAdvance(root, rawDescriptor, paths, id, advanceOptions);
    await rm(link, { force: true });
    await plantDirectoryLink(movedRoot, link);
    return result;
  };
  checkpointModule.releaseReviewCheckpoint = (cwd, released, releaseOptions) => {
    releases.push(JSON.stringify({ cwd, descriptor: released }));
    return originalRelease(cwd, released, releaseOptions);
  };
  try {
    const ledger = new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => sourcePath,
      associationsSnapshot: () => { sidecarWrites += 1; throw new Error("a retargeted workspace must not reach the sidecar save"); },
      addActivityContext: (_context, _phase, message) => { activities.push(message); },
      onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
    });
    await assert.rejects(
      () => ledger.checkpointParent(
        window.id, window.baseline,
        new Map([[descriptor, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
        sourcePath, ["landed.txt"], { taskId: "symlink-retarget" }, { reviewed: true, detail: "subtask review passed" },
      ),
      /Parent raw checkpoint belongs to a different workspace\./,
    );
    assert.deepEqual(activities, [], "a retargeted workspace is an independent association failure, never an advance warning");
    assert.deepEqual(handoffs, [], "a retargeted workspace never hands off the window");
    assert.equal(sidecarWrites, 0, "no durable sidecar write happens for a retargeted workspace");
    assert.equal(window.baseline, owners.window, "the retargeted advance never promotes the window owner");
    assert.equal(window.activeExchange!.baseline, owners.exchange, "the retargeted advance never promotes the exchange owner");
    assert.deepEqual(exchangeOffsets(window), offsets, "the retargeted advance never resets the evidence/event offsets");
    assert.equal(releases.length, 1, "the composed raw generation is registered for owned cleanup and released");
    assert.ok(releases[0]!.includes(JSON.stringify(descriptor.root)), "the composite is released at its own verified canonical root");
  } finally {
    checkpointModule.advanceRawReviewCheckpoint = originalAdvance;
    checkpointModule.releaseReviewCheckpoint = originalRelease;
    await rm(base, { recursive: true, force: true });
  }
});

test("a rejected Git checkpoint-root resolution stays an independent failure: it propagates with no advance warning and no handoff", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-gitroot-")));
  const scope = testCheckpointScope(disposableAgentDir(), "gitroot-independent");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  await initGitRepo(root);
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose Git checkpoint root cannot be resolved");
  beginAgentRun(state);
  const armed = await captureReviewCheckpoint(root, "gitroot-independent", { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok") throw new Error("checkpoint arm failed");
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: armed.value, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const activities: string[] = [];
  const handoffs: string[] = [];
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalRoot = checkpointModule.reviewCheckpointWorkspaceRoot;
  checkpointModule.reviewCheckpointWorkspaceRoot = async () => { throw new Error("synthetic Git checkpoint root discovery failure"); };
  try {
    const ledger = new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => root,
      // An independent root-association failure must never reach the writer.
      associationsSnapshot: () => { throw new Error("an independent failure must not reach the sidecar save"); },
      addActivityContext: (_context, _phase, message) => { activities.push(message); },
      onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
    });
    await assert.rejects(
      () => ledger.checkpointParent(
        window.id, window.baseline,
        new Map([[armed.value, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
        root, ["landed.txt"], { taskId: "gitroot-independent" }, { reviewed: true, detail: "subtask review passed" },
      ),
      /synthetic Git checkpoint root discovery failure/,
    );
    assert.deepEqual(activities, [], "a root-association failure is never reported as the optional advance failing");
    assert.deepEqual(handoffs, [], "a root-association failure never hands off the window");
  } finally {
    checkpointModule.reviewCheckpointWorkspaceRoot = originalRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("a Git checkpoint owned by a different repository stays an independent invariant failure: no advance warning, no handoff, no owner change", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-wrongrepo-")));
  const scope = testCheckpointScope(disposableAgentDir(), "wrong-repo-independent");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  await initGitRepo(root);
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose checkpoint belongs to another repository");
  beginAgentRun(state);
  const armed = await captureReviewCheckpoint(root, "wrong-repo-independent", { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok") throw new Error("checkpoint arm failed");
  assert.equal(armed.value.kind, "git", "a Git workspace arms the Git checkpoint strategy");
  if (armed.value.kind !== "git") throw new Error("expected a Git parent checkpoint");
  // Only the descriptor's repository binding is foreign; the window's own cwd
  // and the landing-boundary provenance stay valid, so this exercises
  // association rather than the earlier eligibility guards.
  const foreign = { ...armed.value, checkpoint: { ...armed.value.checkpoint, gitDir: join(root, "not-the-checkpoint-repository") } };
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: foreign, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const handoffs: string[] = [];
  const ledger = new ParentCheckpointLedger({
    config: () => config,
    state: () => state,
    cwd: () => root,
    notify: (message) => { activities.push(`notify:${message}`); },
    // An association failure must never reach the durable sidecar writer.
    associationsSnapshot: () => { throw new Error("an association failure must not reach the sidecar save"); },
    addActivityContext: (_context, _phase, message) => { activities.push(message); },
    onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
  });
  try {
    await assert.rejects(
      () => ledger.checkpointParent(
        window.id, window.baseline,
        new Map([[foreign, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
        root, ["landed.txt"], { taskId: "wrong-repo-independent" }, { reviewed: true, detail: "subtask review passed" },
      ),
      /Parent checkpoint repository association failed: advanceGitCheckpoint refused \(wrong_repository\)/,
    );
    assert.deepEqual(activities, [], "a foreign repository is never reported as the optional advance failing");
    assert.deepEqual(handoffs, [], "a foreign repository never hands off the window");
    assert.equal(window.baseline, owners.window);
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a raw checkpoint bound to a different live session stays an independent invariant failure: no advance warning, no handoff, no owner change", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-wrongsess-")));
  const armedScope = testCheckpointScope(disposableAgentDir(), "foreign-session");
  const liveScope = testCheckpointScope(disposableAgentDir(), "live-session");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  const state = Object.assign(createState(), { checkpointScope: liveScope });
  rememberUserRequest(state, "land reviewed work whose raw record belongs to another session");
  beginAgentRun(state);
  const armed = await captureReviewCheckpoint(root, "wrong-session-independent", { scope: armedScope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok") throw new Error("checkpoint arm failed");
  assert.equal(armed.value.kind, "raw", "a non-Git workspace arms the raw checkpoint strategy");
  if (armed.value.kind !== "raw") throw new Error("expected a raw parent checkpoint");
  // The descriptor is bound to another session's namespace while the workspace
  // root, window cwd, and landing-boundary provenance all stay valid.
  assert.notEqual(armed.value.sessionId, liveScope.sessionId);
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: armed.value, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const handoffs: string[] = [];
  const ledger = new ParentCheckpointLedger({
    config: () => config,
    state: () => state,
    cwd: () => root,
    notify: (message) => { activities.push(`notify:${message}`); },
    // A session-association failure must never reach the durable sidecar writer.
    associationsSnapshot: () => { throw new Error("an association failure must not reach the sidecar save"); },
    addActivityContext: (_context, _phase, message) => { activities.push(message); },
    onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
  });
  try {
    await assert.rejects(
      () => ledger.checkpointParent(
        window.id, window.baseline,
        new Map([[armed.value, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
        root, ["landed.txt"], { taskId: "wrong-session-independent" }, { reviewed: true, detail: "subtask review passed" },
      ),
      /Parent raw checkpoint does not belong to the live session\./,
    );
    assert.deepEqual(activities, [], "a foreign session is never reported as the optional advance failing");
    assert.deepEqual(handoffs, [], "a foreign session never hands off the window");
    assert.equal(window.baseline, owners.window);
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("an intact Git owner belonging to another arm stays an independent invariant failure: no advance warning, no handoff, no owner change", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-gitowner-")));
  const scope = testCheckpointScope(disposableAgentDir(), "git-foreign-arm");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  await initGitRepo(root);
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose Git owner belongs to another arm");
  beginAgentRun(state);
  const armed = await captureReviewCheckpoint(root, "git-foreign-arm", { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok" || armed.value.kind !== "git") throw new Error("git checkpoint arm failed");
  // The published record stays intact and digest-valid; only the descriptor
  // claims a different base, so the generation belongs to another arm. This is
  // an ownership refusal, not a capture failure against our owner.
  const base = armed.value.checkpoint.base;
  const descriptor: ReviewCheckpointDescriptor = {
    ...armed.value,
    checkpoint: { ...armed.value.checkpoint, base: base.slice(0, -1) + (base.endsWith("0") ? "1" : "0") },
  };
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const handoffs: string[] = [];
  const ledger = new ParentCheckpointLedger({
    config: () => config,
    state: () => state,
    cwd: () => root,
    notify: (message) => { activities.push(`notify:${message}`); },
    // An ownership refusal must never reach the durable sidecar writer.
    associationsSnapshot: () => { throw new Error("an ownership refusal must not reach the sidecar save"); },
    addActivityContext: (_context, _phase, message) => { activities.push(message); },
    onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
  });
  try {
    await assert.rejects(
      () => ledger.checkpointParent(
        window.id, window.baseline,
        new Map([[descriptor, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
        root, ["landed.txt"], { taskId: "git-foreign-arm" }, { reviewed: true, detail: "subtask review passed" },
      ),
      /Parent Git checkpoint ownership validation failed: advanceGitCheckpoint refused \(descriptor_record_mismatch\)/,
    );
    assert.deepEqual(activities, [], "another arm's owner is never reported as the optional advance failing");
    assert.deepEqual(handoffs, [], "another arm's owner never hands off the window");
    assert.equal(window.baseline, owners.window);
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a raw owner directory that is no longer private stays an independent invariant failure: no advance warning, no handoff, no owner change",
  { skip: process.platform === "win32" ? "POSIX file modes" : false },
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-rawowner-")));
    const scope = testCheckpointScope(disposableAgentDir(), "raw-owner-modes");
    const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
    const state = Object.assign(createState(), { checkpointScope: scope });
    rememberUserRequest(state, "land reviewed work whose raw owner directory is no longer private");
    beginAgentRun(state);
    await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
    const armed = await captureReviewCheckpoint(root, "raw-owner-modes", { scope });
    assert.equal(armed.status, "ok", JSON.stringify(armed));
    if (armed.status !== "ok" || armed.value.kind !== "raw") throw new Error("raw checkpoint arm failed");
    const descriptor = armed.value;
    setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor, cwd: root, capturedAt: new Date().toISOString() });
    const window = state.reviewWindow!;
    const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
    const offsets = exchangeOffsets(window);
    const activities: string[] = [];
    const handoffs: string[] = [];
    // Arm the fault after arming: the owned record directory stops being
    // private to the current user while the record itself stays intact, so the
    // refusal is an ownership check failure and never record damage.
    const ownerDir = dirname(rawReviewCheckpointRecordPath(scope, root, descriptor));
    await chmod(ownerDir, 0o755);
    // The REAL advance refuses while the directory is still non-private, and its
    // permissions are restored before the ledger ever sees the refusal: any
    // classification that re-read the owner would find it healthy again and
    // lose the ownership failure.
    const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
    const originalAdvance = checkpointModule.advanceRawReviewCheckpoint;
    checkpointModule.advanceRawReviewCheckpoint = async (advanceRoot, rawDescriptor, paths, id, options) => {
      const result = await originalAdvance(advanceRoot, rawDescriptor, paths, id, options);
      await chmod(ownerDir, 0o700);
      return result;
    };
    const ledger = new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => root,
      notify: (message) => { activities.push(`notify:${message}`); },
      // An ownership refusal must never reach the durable sidecar writer.
      associationsSnapshot: () => { throw new Error("an ownership refusal must not reach the sidecar save"); },
      addActivityContext: (_context, _phase, message) => { activities.push(message); },
      onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
    });
    try {
      await assert.rejects(
        () => ledger.checkpointParent(
          window.id, window.baseline,
          new Map([[descriptor, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
          root, ["landed.txt"], { taskId: "raw-owner-modes" }, { reviewed: true, detail: "subtask review passed" },
        ),
        /Parent raw checkpoint ownership validation failed: raw checkpoint owner directory is not private/,
      );
      assert.deepEqual(activities, [], "a failed ownership check is never reported as the optional advance failing");
      assert.deepEqual(handoffs, [], "a failed ownership check never hands off the window");
      assert.equal(window.baseline, owners.window);
      assert.equal(window.activeExchange!.baseline, owners.exchange);
      assert.deepEqual(exchangeOffsets(window), offsets);
    } finally {
      checkpointModule.advanceRawReviewCheckpoint = originalAdvance;
      await chmod(ownerDir, 0o700);
      await rm(root, { recursive: true, force: true });
    }
  });

test("a Git ownership refusal about the newly composed generation is an optional advance failure: warning and handoff, no promotion, no deletion", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-gitnew-")));
  const scope = testCheckpointScope(disposableAgentDir(), "git-composite-pin");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  await initGitRepo(root);
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose newly composed checkpoint generation fails verification");
  beginAgentRun(state);
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const armed = await captureReviewCheckpoint(root, "git-composite-pin", { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok" || armed.value.kind !== "git") throw new Error("git checkpoint arm failed");
  const descriptor = armed.value;
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const notices: string[] = [];
  const handoffs: string[] = [];
  const releases: string[] = [];
  // A second commit object created without moving HEAD, so the only thing that
  // changes is which commit the NEW generation's pin ref points at.
  const tree = execFileSync("git", ["-C", root, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
  const otherCommit = execFileSync("git", ["-C", root, "commit-tree", tree, "-m", "unrelated generation"], { encoding: "utf8" }).trim();
  const loadModule = require("../src/checkpoint/load") as typeof import("../src/checkpoint/load");
  const originalLoad = loadModule.loadGitCheckpoint;
  let brokeNewGeneration = false;
  let newGenerationRef = "";
  let newGenerationRecord = "";
  // The advance verifies our original owner AND the generation it just composed
  // through the same loader with the same reason codes. Retarget only the new
  // generation's pin ref right before it is verified, so the real loader
  // refuses with a real pin refusal that can only be about the composite while
  // both parent owners stay intact.
  loadModule.loadGitCheckpoint = (loadRoot, loadDescriptor, options) => {
    if (!brokeNewGeneration && loadDescriptor.windowId !== descriptor.checkpoint.windowId) {
      brokeNewGeneration = true;
      newGenerationRef = loadDescriptor.ref;
      newGenerationRecord = join(loadDescriptor.gitDir, SCRATCH_SUBDIR, loadDescriptor.windowId, `arm-${loadDescriptor.armId}`, "record.json");
      execFileSync("git", ["-C", root, "update-ref", loadDescriptor.ref, otherCommit]);
    }
    return originalLoad(loadRoot, loadDescriptor, options);
  };
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalRelease = checkpointModule.releaseReviewCheckpoint;
  checkpointModule.releaseReviewCheckpoint = (cwd, released, releaseOptions) => {
    releases.push(JSON.stringify(released));
    return originalRelease(cwd, released, releaseOptions);
  };
  try {
    const ledger = new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => root,
      notify: (message) => { notices.push(message); },
      associationsSnapshot: () => { throw new Error("a failed optional advance must not reach the sidecar save"); },
      addActivityContext: (_context, _phase, message) => { activities.push(message); },
      onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
    });
    await ledger.checkpointParent(
      window.id, window.baseline,
      new Map([[descriptor, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
      root, ["landed.txt"], { taskId: "git-composite-pin" }, { reviewed: true, detail: "subtask review passed" },
    );
    assert.ok(brokeNewGeneration, "the newly composed generation was the one verified");
    assert.equal(handoffs.length, 1, "a composite verification failure is an ordinary advance failure and hands off once");
    assert.ok(handoffs[0]!.includes("pin_ref_mismatch") && /parent-landed-/.test(handoffs[0]!), `the refusal names the generated generation: ${handoffs[0]}`);
    assert.ok(notices.some((message) => /parent review-evidence advance failed: advanceGitCheckpoint refused \(pin_ref_mismatch\)/.test(message)),
      "the warning reports the failed advance, not an ownership invariant");
    const cleanup = notices.filter((message) => message.includes("parent checkpoint cleanup unconfirmed"));
    assert.equal(cleanup.length, 1, "the advance's unconfirmed pin cleanup is warned about separately");
    assert.match(cleanup[0]!, /generation parent-landed-/, "the unconfirmed generation is named");
    assert.match(cleanup[0]!, /cleanup was not confirmed/, `the unverified composite's pin and record are retained, not destroyed: ${cleanup[0]}`);
    assert.equal(execFileSync("git", ["-C", root, "rev-parse", "--verify", newGenerationRef], { encoding: "utf8" }).trim(), otherCommit,
      "the retargeted pin is left in place for bounded manual recovery, not deleted on a guess");
    assert.ok((await readFile(newGenerationRecord)).length > 0, "the refused composite's record is also left in place");
    assert.equal(activities.filter((message) => message.includes("ownership validation failed")).length, 0, "no ownership invariant was claimed");
    assert.deepEqual(releases, [], "the ledger never deletes the unverified generation it does not own");
    assert.equal(window.baseline, owners.window, "an unverified generation is never promoted");
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    loadModule.loadGitCheckpoint = originalLoad;
    checkpointModule.releaseReviewCheckpoint = originalRelease;
    await rm(root, { recursive: true, force: true });
  }
});

test("a Git advance whose composite record is replaced during pin-lock acquisition retains the pin and record instead of removing scratch", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-gitstale-")));
  const scope = testCheckpointScope(disposableAgentDir(), "git-composite-stale");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  await initGitRepo(root);
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose composed checkpoint record is replaced during the final check");
  beginAgentRun(state);
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const armed = await captureReviewCheckpoint(root, "git-composite-stale", { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok" || armed.value.kind !== "git") throw new Error("git checkpoint arm failed");
  const descriptor = armed.value;
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const notices: string[] = [];
  const handoffs: string[] = [];
  const releases: string[] = [];
  const originalRecord = join(descriptor.checkpoint.gitDir, SCRATCH_SUBDIR, descriptor.checkpoint.windowId, `arm-${descriptor.checkpoint.armId}`, "record.json");
  const loadModule = require("../src/checkpoint/load") as typeof import("../src/checkpoint/load");
  const originalLoad = loadModule.loadGitCheckpoint;
  let newGenerationRef = "";
  let newGenerationRecord = "";
  let compositeLockDir = "";
  let compositeVerified = false;
  // The composite verifies once, then the final original-owner reload fails for
  // real. The record is replaced only while cleanup is ACQUIRING this arm's pin
  // lock — the window in which a check taken outside the critical section is
  // already stale — so cleanup has to prove the published record under the lock
  // instead of deleting the replacement through the pin-ownership proof alone.
  loadModule.loadGitCheckpoint = async (loadRoot, loadDescriptor, options) => {
    const isNewGeneration = loadDescriptor.windowId !== descriptor.checkpoint.windowId;
    if (isNewGeneration && !compositeVerified) {
      const loaded = await originalLoad(loadRoot, loadDescriptor, options);
      if (loaded.status === "ok") {
        compositeVerified = true;
        newGenerationRef = loadDescriptor.ref;
        newGenerationRecord = join(loadDescriptor.gitDir, SCRATCH_SUBDIR, loadDescriptor.windowId, `arm-${loadDescriptor.armId}`, "record.json");
        compositeLockDir = join(loadDescriptor.gitDir, "pi-review-gate", "checkpoint-pin-locks", loadDescriptor.windowId);
      }
      return loaded;
    }
    if (!isNewGeneration && compositeVerified) await rm(originalRecord, { force: true });
    return originalLoad(loadRoot, loadDescriptor, options);
  };
  // The replacement lands exactly when the cleanup helper creates this arm's
  // pin-lock directory: no timing-dependent sleep is involved.
  const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises");
  const originalMkdir = fsPromises.mkdir;
  fsPromises.mkdir = (async (path: string | URL | Buffer, options?: string | number | { recursive?: boolean; mode?: number }) => {
    if (compositeLockDir && String(path) === compositeLockDir) await writeFile(newGenerationRecord, "replacement record that this advance never published\n");
    return (originalMkdir as unknown as (p: string | URL | Buffer, o?: unknown) => Promise<unknown>)(path, options);
  }) as unknown as typeof fsPromises.mkdir;
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalRelease = checkpointModule.releaseReviewCheckpoint;
  checkpointModule.releaseReviewCheckpoint = (cwd, released, releaseOptions) => {
    releases.push(JSON.stringify(released));
    return originalRelease(cwd, released, releaseOptions);
  };
  try {
    const ledger = new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => root,
      notify: (message) => { notices.push(message); },
      associationsSnapshot: () => { throw new Error("a failed optional advance must not reach the sidecar save"); },
      addActivityContext: (_context, _phase, message) => { activities.push(message); },
      onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
    });
    await ledger.checkpointParent(
      window.id, window.baseline,
      new Map([[descriptor, new Set(["parent.txt"])] ] as [ReviewCheckpointDescriptor, Set<string>][]),
      root, ["landed.txt"], { taskId: "git-composite-stale" }, { reviewed: true, detail: "subtask review passed" },
    );
    assert.ok(compositeVerified, "the composite really verified once before the fault");
    const advanceFailures = notices.filter((message) => message.includes("parent review-evidence advance failed"));
    const cleanup = notices.filter((message) => message.includes("parent checkpoint cleanup unconfirmed"));
    assert.equal(advanceFailures.length, 1, "the original advance failure remains the reported result");
    assert.match(advanceFailures[0]!, /advanceGitCheckpoint refused \(checkpoint_data_missing\)/, `the original failure: ${advanceFailures[0]}`);
    assert.equal(cleanup.length, 1, "the skipped cleanup is reported separately");
    assert.match(cleanup[0]!, /cleanup was not confirmed: the published composite no longer verifies \(checkpoint_digest_mismatch\)/, `the separate cleanup warning: ${cleanup[0]}`);
    assert.equal(execFileSync("git", ["-C", root, "rev-parse", "--verify", newGenerationRef], { encoding: "utf8" }).trim(), descriptor.checkpoint.base,
      "the composite pin survives untouched");
    assert.match(await readFile(newGenerationRecord, "utf8"), /replacement record/, "the replacement record survives untouched");
    assert.equal(handoffs.length, 1, "the still-current window is still handed off once");
    assert.deepEqual(releases, [], "the ledger never deletes a generation it does not own");
    assert.equal(window.baseline, owners.window, "a stale composite is never promoted");
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    loadModule.loadGitCheckpoint = originalLoad;
    fsPromises.mkdir = originalMkdir;
    checkpointModule.releaseReviewCheckpoint = originalRelease;
    await rm(root, { recursive: true, force: true });
  }
});

test("a raw advance whose own cleanup is refused keeps the original damage visible and warns about the cleanup separately", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-cleanup-")));
  const scope = testCheckpointScope(disposableAgentDir(), "raw-cleanup-refused");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose raw advance cannot clean up after itself");
  beginAgentRun(state);
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const armed = await captureReviewCheckpoint(root, "raw-cleanup-refused", { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok" || armed.value.kind !== "raw") throw new Error("raw checkpoint arm failed");
  const descriptor = armed.value;
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const notices: string[] = [];
  const handoffs: string[] = [];
  const releases: string[] = [];
  const oldRecordPath = rawReviewCheckpointRecordPath(scope, root, descriptor);
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalRelease = checkpointModule.releaseReviewCheckpoint;
  checkpointModule.releaseReviewCheckpoint = (cwd, released, releaseOptions) => {
    releases.push(JSON.stringify(released));
    return originalRelease(cwd, released, releaseOptions);
  };
  // During final verification, remove the old record after lstat and before
  // open. Refuse only cleanup of the real composite record just published.
  const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises");
  const originalRename = fsPromises.rename;
  const originalOpen = fsPromises.open;
  const originalRm = fsPromises.rm;
  let publishedRecord: string | undefined;
  fsPromises.rename = async (from, to) => {
    await originalRename(from, to);
    publishedRecord ??= String(to);
  };
  fsPromises.open = (async (path: string | Buffer | URL, flags: string | number, mode?: string | number) => {
    if (publishedRecord && path === oldRecordPath) await originalRm(oldRecordPath, { force: true });
    return originalOpen(path, flags, mode);
  }) as typeof fsPromises.open;
  fsPromises.rm = async (path, rmOptions) => {
    if (path === publishedRecord) throw Object.assign(new Error("synthetic composite cleanup refusal"), { code: "EACCES" });
    return originalRm(path, rmOptions);
  };
  try {
    const ledger = new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => root,
      notify: (message) => { notices.push(message); },
      associationsSnapshot: () => { throw new Error("a failed optional advance must not reach the sidecar save"); },
      addActivityContext: (_context, _phase, message) => { activities.push(message); },
      onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
    });
    await ledger.checkpointParent(
      window.id, window.baseline,
      new Map([[descriptor, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
      root, ["landed.txt"], { taskId: "raw-cleanup-refused" }, { reviewed: true, detail: "subtask review passed" },
    );
    const advanceFailures = notices.filter((message) => message.includes("parent review-evidence advance failed"));
    const cleanup = notices.filter((message) => message.includes("parent checkpoint cleanup unconfirmed"));
    assert.equal(advanceFailures.length, 1, "the advance's own refusal remains the reported result");
    assert.match(advanceFailures[0]!, /advanceRawReviewCheckpoint refused \(raw_checkpoint_failed\): checkpoint record damaged: record missing/,
      "the refused cleanup never replaces the original damage refusal");
    assert.equal(cleanup.length, 1, "the refused cleanup is reported separately");
    assert.match(cleanup[0]!, /generation parent-landed-/, "the unconfirmed generation is named");
    assert.match(cleanup[0]!, /release refused \(raw_checkpoint_failed\)/, `the release refusal is carried: ${cleanup[0]}`);
    assert.ok(publishedRecord, "the composite record was really published by the advance");
    assert.ok((await readFile(publishedRecord)).length > 0, "the refused cleanup left the composite record in place");
    assert.equal(activities.filter((message) => message.includes("cleanup unconfirmed")).length, 1, "the activity record carries it too");
    assert.equal(handoffs.length, 1, "record damage stays an optional advance failure and hands off once");
    assert.deepEqual(releases, [], "the ledger removes only generations it positively owns");
    assert.equal(window.baseline, owners.window);
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    fsPromises.rename = originalRename;
    fsPromises.open = originalOpen;
    fsPromises.rm = originalRm;
    checkpointModule.releaseReviewCheckpoint = originalRelease;
    // The retained generation was allocated by this test's own fault seam.
    if (publishedRecord) await originalRm(dirname(publishedRecord), { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("a digest-valid raw record whose own owner binding contradicts its descriptor is an independent invariant failure: no advance warning, no handoff", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-binding-")));
  const scope = testCheckpointScope(disposableAgentDir(), "raw-owner-binding");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose raw record contradicts its own descriptor");
  beginAgentRun(state);
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const armed = await captureReviewCheckpoint(root, "raw-owner-binding", { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok" || armed.value.kind !== "raw") throw new Error("raw checkpoint arm failed");
  const descriptor = armed.value;
  // The untouched record bytes published under a second owned generation, with a
  // descriptor naming that other owner. The bytes still hash to the descriptor's
  // digest, so this is not recoverable damage: only the record's own owner
  // binding contradicts the descriptor, which the loader rejects as an identity
  // mismatch at the original-owner check.
  const recordPath = rawReviewCheckpointRecordPath(scope, root, descriptor);
  const foreignOwner = descriptor.owner === "0".repeat(32) ? "1".repeat(32) : "0".repeat(32);
  const foreignGeneration = join(dirname(dirname(recordPath)), `${descriptor.windowId}-${foreignOwner}`);
  await mkdir(foreignGeneration, { mode: 0o700 });
  await writeFile(join(foreignGeneration, "record.json"), await readFile(recordPath), { mode: 0o600 });
  const mismatched: ReviewCheckpointDescriptor = { ...descriptor, owner: foreignOwner };
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: mismatched, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const handoffs: string[] = [];
  const ledger = new ParentCheckpointLedger({
    config: () => config,
    state: () => state,
    cwd: () => root,
    notify: (message) => { activities.push(`notify:${message}`); },
    // An ownership refusal must never reach the durable sidecar writer.
    associationsSnapshot: () => { throw new Error("an ownership refusal must not reach the sidecar save"); },
    addActivityContext: (_context, _phase, message) => { activities.push(message); },
    onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
  });
  try {
    await assert.rejects(
      () => ledger.checkpointParent(
        window.id, window.baseline,
        new Map([[mismatched, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
        root, ["landed.txt"], { taskId: "raw-owner-binding" }, { reviewed: true, detail: "subtask review passed" },
      ),
      /Parent raw checkpoint ownership validation failed: record binding mismatch/,
    );
    assert.deepEqual(activities, [], "a contradicted owner binding is never reported as the optional advance failing");
    assert.deepEqual(handoffs, [], "a contradicted owner binding never hands off the window");
    assert.equal(window.baseline, owners.window);
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an ordinary raw capture failure against a valid owner (the advance's byte-cap refusal) stays an optional advance failure", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-cap-")));
  const scope = testCheckpointScope(disposableAgentDir(), "raw-capture-cap");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose raw advance exceeds the capture cap");
  beginAgentRun(state);
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const armed = await captureReviewCheckpoint(root, "raw-capture-cap", { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok" || armed.value.kind !== "raw") throw new Error("raw checkpoint arm failed");
  const descriptor = armed.value;
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor, cwd: root, capturedAt: new Date().toISOString() });
  const window = state.reviewWindow!;
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const notices: string[] = [];
  const handoffs: string[] = [];
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalAdvance = checkpointModule.advanceRawReviewCheckpoint;
  // The cap itself is 512 MiB, so the advance's own capture-stage refusal is
  // returned verbatim instead of being manufactured: a capture failure against
  // a perfectly valid owner must never be reported as an ownership invariant.
  checkpointModule.advanceRawReviewCheckpoint = async () => ({ status: "failed", reason: "raw_checkpoint_failed", detail: "advanced raw checkpoint exceeds byte cap" });
  try {
    const ledger = new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => root,
      notify: (message) => { notices.push(message); },
      associationsSnapshot: () => { throw new Error("a failed optional advance must not reach the sidecar save"); },
      addActivityContext: (_context, _phase, message) => { activities.push(message); },
      onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
    });
    await ledger.checkpointParent(
      window.id, window.baseline,
      new Map([[descriptor, new Set(["parent.txt"])] as [ReviewCheckpointDescriptor, Set<string>]]),
      root, ["landed.txt"], { taskId: "raw-capture-cap" }, { reviewed: true, detail: "subtask review passed" },
    );
    assert.equal(handoffs.length, 1, "a capture failure against a valid owner is an ordinary advance failure");
    assert.ok(notices.some((message) => /parent review-evidence advance failed: advanceRawReviewCheckpoint refused \(raw_checkpoint_failed\): advanced raw checkpoint exceeds byte cap/.test(message)));
    assert.equal(activities.filter((message) => message.includes("ownership validation failed")).length, 0, "a capture failure is never an ownership invariant");
    assert.equal(window.baseline, owners.window);
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    checkpointModule.advanceRawReviewCheckpoint = originalAdvance;
    await rm(root, { recursive: true, force: true });
  }
});

test("a Git composite the ledger releases reports unconfirmed arm-scratch cleanup separately from the advance failure", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-gitscratch-")));
  const scope = testCheckpointScope(disposableAgentDir(), "git-scratch-cleanup");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  await initGitRepo(root);
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose first Git composite cannot finish cleaning up");
  beginAgentRun(state);
  const windowArmed = await captureReviewCheckpoint(root, "git-scratch-window", { scope });
  assert.equal(windowArmed.status, "ok", JSON.stringify(windowArmed));
  if (windowArmed.status !== "ok" || windowArmed.value.kind !== "git") throw new Error("window checkpoint arm failed");
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: windowArmed.value, cwd: root, capturedAt: new Date().toISOString() });
  const exchangeArmed = await captureReviewCheckpoint(root, "git-scratch-exchange", { scope });
  assert.equal(exchangeArmed.status, "ok", JSON.stringify(exchangeArmed));
  if (exchangeArmed.status !== "ok" || exchangeArmed.value.kind !== "git") throw new Error("exchange checkpoint arm failed");
  const window = state.reviewWindow!;
  window.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchangeArmed.value, cwd: root, capturedAt: new Date().toISOString() };
  // Damage the EXCHANGE owner's published record only: the window owner composes
  // first, the second advance then fails for real, so the ledger releases the
  // first composite through its positively-owned cleanup path.
  const exchange = exchangeArmed.value;
  await rm(join(exchange.checkpoint.gitDir, SCRATCH_SUBDIR, exchange.checkpoint.windowId, `arm-${exchange.checkpoint.armId}`, "record.json"), { force: true });
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const activities: string[] = [];
  const notices: string[] = [];
  const handoffs: string[] = [];
  const releases: string[] = [];
  let compositedWindowId: string | undefined;
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const originalRelease = checkpointModule.releaseReviewCheckpoint;
  checkpointModule.releaseReviewCheckpoint = async (cwd, descriptor, releaseOptions) => {
    releases.push(JSON.stringify(descriptor));
    if (descriptor.kind === "git") compositedWindowId = descriptor.checkpoint.windowId;
    return originalRelease(cwd, descriptor, releaseOptions);
  };
  // Refuse `rm` only for that released composite's own arm scratch directory, so
  // the release deletes the pin and then cannot confirm the scratch removal.
  const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises");
  const originalRm = fsPromises.rm;
  fsPromises.rm = async (path, rmOptions) => {
    if (compositedWindowId && typeof path === "string" && path.includes(compositedWindowId)) {
      throw Object.assign(new Error("synthetic arm scratch removal refusal"), { code: "EACCES" });
    }
    return originalRm(path, rmOptions);
  };
  try {
    const ledger = new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => root,
      notify: (message) => { notices.push(message); },
      associationsSnapshot: () => { throw new Error("a failed optional advance must not reach the sidecar save"); },
      addActivityContext: (_context, _phase, message) => { activities.push(message); },
      onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
    });
    await ledger.checkpointParent(
      window.id, window.baseline,
      new Map([[windowArmed.value, new Set(["parent.txt"])], [exchange, new Set(["parent.txt"])] ] as [ReviewCheckpointDescriptor, Set<string>][]),
      root, ["landed.txt"], { taskId: "git-scratch-cleanup" }, { reviewed: true, detail: "subtask review passed" },
    );
    const advanceFailures = notices.filter((message) => message.includes("parent review-evidence advance failed"));
    const cleanup = notices.filter((message) => message.includes("parent checkpoint cleanup unconfirmed"));
    assert.equal(advanceFailures.length, 1, "the second advance's failure remains the reported result");
    assert.match(advanceFailures[0]!, /advanceGitCheckpoint refused/, `the original warning: ${advanceFailures[0]}`);
    assert.equal(cleanup.length, 1, "the retained arm scratch is warned about separately");
    assert.match(cleanup[0]!, /release refused \(cleanup_unconfirmed\)/);
    assert.match(cleanup[0]!, /pin released but arm scratch removal failed/, `the separate cleanup warning: ${cleanup[0]}`);
    assert.ok(compositedWindowId, "the ledger really released the composed generation");
    assert.ok((await readdir(join(root, ".git", SCRATCH_SUBDIR, compositedWindowId))).length > 0, "the refused scratch removal left the arm scratch in place");
    assert.equal(handoffs.length, 1, "the still-current window is still handed off once");
    assert.equal(releases.length, 1, "only the positively owned composite is released");
    assert.equal(window.baseline, owners.window);
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    fsPromises.rm = originalRm;
    checkpointModule.releaseReviewCheckpoint = originalRelease;
    await rm(root, { recursive: true, force: true });
  }
});

test("a discarded Git composite is re-verified under the release lock: a record replaced during lock acquisition survives", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-advance-ledger-gitrelease-")));
  const scope = testCheckpointScope(disposableAgentDir(), "git-release-lock");
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  await initGitRepo(root);
  await writeFile(join(root, "parent.txt"), "unreviewed parent edit\n");
  const state = Object.assign(createState(), { checkpointScope: scope });
  rememberUserRequest(state, "land reviewed work whose discarded composite record is replaced while release waits for the lock");
  beginAgentRun(state);
  const windowArmed = await captureReviewCheckpoint(root, "git-release-window", { scope });
  assert.equal(windowArmed.status, "ok", JSON.stringify(windowArmed));
  if (windowArmed.status !== "ok" || windowArmed.value.kind !== "git") throw new Error("window checkpoint arm failed");
  const windowDescriptor = windowArmed.value;
  setReviewWindowCheckpointBaseline(state, { kind: "checkpoint", descriptor: windowDescriptor, cwd: root, capturedAt: new Date().toISOString() });
  const exchangeArmed = await captureReviewCheckpoint(root, "git-release-exchange", { scope });
  assert.equal(exchangeArmed.status, "ok", JSON.stringify(exchangeArmed));
  if (exchangeArmed.status !== "ok" || exchangeArmed.value.kind !== "git") throw new Error("exchange checkpoint arm failed");
  const exchange = exchangeArmed.value;
  const window = state.reviewWindow!;
  window.activeExchange!.baseline = { kind: "checkpoint", descriptor: exchange, cwd: root, capturedAt: new Date().toISOString() };
  // Damage the EXCHANGE owner's record: the window owner composes first, the
  // second advance then fails for real, and the ledger releases the first
  // composite through its positively-owned cleanup path.
  await rm(join(exchange.checkpoint.gitDir, SCRATCH_SUBDIR, exchange.checkpoint.windowId, `arm-${exchange.checkpoint.armId}`, "record.json"), { force: true });
  const owners = { window: window.baseline, exchange: window.activeExchange!.baseline };
  const offsets = exchangeOffsets(window);
  const notices: string[] = [];
  const handoffs: string[] = [];
  const releases: string[] = [];
  let compositeRecord = "";
  let compositeLockDir = "";
  let compositeRef = "";
  let releaseStarted = false;
  const checkpointModule = require("../src/review-checkpoint") as typeof import("../src/review-checkpoint");
  const advanceModule = require("../src/checkpoint/advance") as typeof import("../src/checkpoint/advance");
  const originalAdvance = advanceModule.advanceGitCheckpoint;
  const originalRelease = checkpointModule.releaseReviewCheckpoint;
  checkpointModule.releaseReviewCheckpoint = async (cwd, descriptor, releaseOptions) => {
    releases.push(JSON.stringify(descriptor));
    if (descriptor.kind === "git") releaseStarted = true;
    return originalRelease(cwd, descriptor, releaseOptions);
  };
  advanceModule.advanceGitCheckpoint = async (r, oldDesc, paths, checkpointId, opts) => {
    const result = await originalAdvance(r, oldDesc, paths, checkpointId, opts);
    if (oldDesc.armId === windowDescriptor.checkpoint.armId && result.status === "ok") {
      const composite = result.value.descriptor;
      compositeRecord = join(composite.gitDir, SCRATCH_SUBDIR, composite.windowId, `arm-${composite.armId}`, "record.json");
      compositeLockDir = join(composite.gitDir, "pi-review-gate", "checkpoint-pin-locks", composite.windowId);
      compositeRef = composite.ref;
    }
    return result;
  };
  // Replace the discarded composite's record exactly when the release helper
  // creates that window's pin-lock directory: the preflight digest check has
  // already passed by then, and no timing-dependent sleep is involved.
  const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises");
  const originalMkdir = fsPromises.mkdir;
  fsPromises.mkdir = (async (path: string | URL | Buffer, options?: string | number | { recursive?: boolean; mode?: number }) => {
    if (releaseStarted && compositeLockDir && String(path) === compositeLockDir) {
      await writeFile(compositeRecord, "replacement record the ledger never published\n");
    }
    return (originalMkdir as unknown as (p: string | URL | Buffer, o?: unknown) => Promise<unknown>)(path, options);
  }) as unknown as typeof fsPromises.mkdir;
  try {
    const ledger = new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => root,
      notify: (message) => { notices.push(message); },
      associationsSnapshot: () => { throw new Error("a failed optional advance must not reach the sidecar save"); },
      addActivityContext: () => { /* retention bookkeeping is not under test here */ },
      onReviewCheckpointAdvanceFailure: (_handoffWindow, detail) => { handoffs.push(detail); },
    });
    await ledger.checkpointParent(
      window.id, window.baseline,
      new Map([[windowDescriptor, new Set(["parent.txt"])], [exchange, new Set(["parent.txt"])] ] as [ReviewCheckpointDescriptor, Set<string>][]),
      root, ["landed.txt"], { taskId: "git-release-lock" }, { reviewed: true, detail: "subtask review passed" },
    );
    assert.ok(compositeRef, "the window owner really composed a new generation");
    const advanceFailures = notices.filter((message) => message.includes("parent review-evidence advance failed"));
    const cleanup = notices.filter((message) => message.includes("parent checkpoint composite retained"));
    assert.equal(advanceFailures.length, 1, "the second advance's failure remains the reported result");
    assert.match(advanceFailures[0]!, /advanceGitCheckpoint refused/, `the original warning: ${advanceFailures[0]}`);
    assert.equal(cleanup.length, 1, "the refused release is warned about separately");
    assert.match(cleanup[0]!, /release refused \(checkpoint_digest_mismatch\)/, `the separate cleanup warning: ${cleanup[0]}`);
    assert.equal(execFileSync("git", ["-C", root, "rev-parse", "--verify", compositeRef], { encoding: "utf8" }).trim(), windowDescriptor.checkpoint.base,
      "the composite pin survives untouched");
    assert.match(await readFile(compositeRecord, "utf8"), /replacement record/, "the replacement record survives untouched");
    assert.equal(handoffs.length, 1, "the still-current window is still handed off once");
    assert.equal(releases.length, 1, "only the positively owned composite is released");
    assert.equal(window.baseline, owners.window, "a failed second advance never promotes the first composite");
    assert.equal(window.activeExchange!.baseline, owners.exchange);
    assert.deepEqual(exchangeOffsets(window), offsets);
  } finally {
    fsPromises.mkdir = originalMkdir;
    advanceModule.advanceGitCheckpoint = originalAdvance;
    checkpointModule.releaseReviewCheckpoint = originalRelease;
    await rm(root, { recursive: true, force: true });
  }
});
