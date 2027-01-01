import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { normalizeConfig } from "../src/config";
import { BackgroundExecutionController, type BackgroundExecutionGroup } from "../src/execution/background-controller";
import { readGroup, serializeGroupSnapshot, writeGroupSnapshot } from "../src/execution/background-group-store";
import { inspectOperation } from "../src/execution/operation-actions";
import { createIncident, createReattachmentBundle, operationOwnershipStatus, readOperationRecord, writeOperationRecord, type ReattachmentBundle } from "../src/execution/operation-record";
import type { OwnerLifecycle } from "../src/execution/owner-lifecycle";
import type { RecoveryCommands } from "../src/execution/recovery-commands";
import { transitionTaskState } from "../src/execution/task-state";
import { createTestSignedManifest } from "../src/execution/wave-landing";
import { createState } from "../src/state";
import type { ExecutionAssociationsSnapshot } from "../src/session-state";
import { dispatchInternals, type SubtaskEventMessage } from "./helpers/background-controller-fixtures";
import { buildOrCopyRepository } from "./helpers/repository-copies";

const exec = promisify(execFile);
const git = async (root: string, ...args: string[]) => (await exec("git", args, { cwd: root })).stdout.trim();
const internals = (controller: BackgroundExecutionController) => controller as unknown as {
  groups: Map<string, BackgroundExecutionGroup>;
};
async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for deterministic task settlement");
    await new Promise((done) => setTimeout(done, 20));
  }
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "accepted-recovery-")));
  await buildOrCopyRepository("base", root, async () => {
    await git(root, "init", "-q");
    // The handoff asserts exact LF file bytes; pin this disposable repo
    // locally instead of inheriting host Git defaults.
    await git(root, "config", "--local", "core.autocrlf", "false");
    await git(root, "config", "user.email", "test@example.com");
    await git(root, "config", "user.name", "Test");
    await writeFile(join(root, "base.txt"), "base\n");
    await git(root, "add", "base.txt");
    await git(root, "commit", "-qm", "base");
  });
  const head = await git(root, "rev-parse", "HEAD");
  const calls = join(root, "calls.txt");
  const script = [
    "const fs=require('node:fs');let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',()=>{",
    `fs.appendFileSync(${JSON.stringify(calls)},'turn\\n');`,
    "const prior=fs.readFileSync('base.txt','utf8');",
    "fs.writeFileSync('base.txt',prompt.includes('NEXT_CANDIDATE')||prior==='next\\n'?'next\\n':'accepted\\n');",
    "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID}));",
    "console.log(JSON.stringify({type:'assistant',text:'implemented'}));});",
  ].join("");
  const reviewer = [
    "const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>{",
    `fs.writeFileSync(${JSON.stringify(join(root, "base.txt"))},'parent\\n');`,
    "process.stdout.write(JSON.stringify({verdict:'pass',summary:'accepted exact candidate',findings:[]}));});",
  ].join("");
  const config = normalizeConfig({
enabled: true,
retainBundles: "always",
externalAgents: {
  ...Object.fromEntries(["first", "second"].map((id) => [id, {
        adapter: "generic-cli" as const, command: process.execPath, args: [],
        review: { args: ["-e", reviewer], timeoutMs: 10_000 },
      }])),
  "worker": {
    adapter: "run-as-binary" as const, command: process.execPath,
    execution: { protocol: "pi-review-executor-jsonl-v1" as const, args: ["-e", script] }
  }
},
review: { activeReviewers: [
      { source: "external", id: "first" },
      { source: "external", id: "second" },
    ] },
execution: {
      workerResources: { "default": { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } },
        routes: { execute: [{ resourceId: "default" }], research: [] },
      maxWorkers: 1,
      retryPolicy: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, jitter: false, maxSameIncidentRepeats: 1 },
    },
  });
  let faults = 0;
  const make = (inject = false) => new BackgroundExecutionController({
    pi: {}, config, state: createState(), cwd: () => root,
    faults: inject ? { materializeLandingConflicts: async ({ executionId, taskId }) => {
      const group = controller.inspect(executionId);
      const durable = (await readGroup(group.root)).group.tasks.find((task) => task.taskId === taskId)!;
      assert.equal(durable.result?.taskResults[0]?.status, "accepted");
      assert.ok(durable.result?.taskResults[0]?.acceptedCommitSha);
      assert.ok(durable.bundle);
      assert.equal(await readFile(join(root, "base.txt"), "utf8"), "parent\n");
      assert.equal(await git(root, "rev-parse", "HEAD"), head);
      faults++;
      throw new Error("Injected materializer PREPARATION failure (no source mutation)");
    } } : undefined,
  });
  const controller = make(true);
  const started = await controller.start([{ title: "reviewed recovery", instructions: "Write accepted to base.txt", acceptanceCriteria: ["exact candidate reviewed twice"] }]);
  const taskId = started.tasks[0]!.taskId;
  await waitFor(() => controller.inspect(started.executionId).tasks[0]?.state === "failed" && !dispatchInternals(controller).runs.size);
  assert.equal(faults, 1);
  const task = controller.inspect(started.executionId).tasks[0]!;
  const bundle = (await inspectOperation(task.bundle!)).bundle;
  const roots = new Set([root, started.root, task.waveRoot!]);
  const controllers = [controller];
  return {
    root, calls, head, config, controller, started, taskId, bundle,
    newController() { const next = make(); controllers.push(next); return next; },
    async cleanup() {
      for (const item of controllers) { await item.shutdown(); await item.detach(); }
      for (const path of roots) await rm(path, { recursive: true, force: true });
    },
  };
}

test("accepted result survives materializer preparation failure, restart and explicit force landing", async () => {
  const f = await fixture();
  try {
    const before = f.controller.inspect(f.started.executionId).tasks[0]!;
    assert.match(before.error!, /PREPARATION failure/);
    assert.equal(before.result!.taskResults[0]!.status, "accepted");
    const review = JSON.parse(await readFile(join(before.waveRoot!, "artifacts", f.taskId, "result.json"), "utf8"));
    assert.equal(review.reviewReport.reviewers.length, 2);
    const inspection = await inspectOperation(before.bundle!);
    assert.equal(inspection.checkpointVerification.status, "verified");
    assert.equal(inspection.manifest.sourceWorkspace.disposition, "unchanged");
    const calls = await readFile(f.calls, "utf8");
    const associations = f.controller.associations();
    await f.controller.detach();
    const restored = f.newController();
    await restored.restore(associations);
    const task = (await restored.inspectTask(f.started.executionId, f.taskId)).tasks[0]!;
    assert.equal(task.state, "failed");
    assert.equal(task.result!.taskResults[0]!.acceptedCommitSha, before.result!.taskResults[0]!.acceptedCommitSha);
    assert.deepEqual(task.result!.taskResults[0]!.reviewReport, before.result!.taskResults[0]!.reviewReport);
    assert.deepEqual(task.result!.taskResults[0]!.reviewCycles, before.result!.taskResults[0]!.reviewCycles);
    const force = { executionId: f.started.executionId, taskId: f.taskId, actor: "user" as const, mergeAnyhow: false };
    // #126: an explicit force-merge always merges all identified work in one
    // call. The restored controller has no injected materializer fault, so the
    // overlap is materialized as diff3 markers and the task becomes conflicted
    // under an active gate — there is no clean-only refusal any more.
    const conflicted = await restored.forceMerge({ ...force, instructionId: "conflict-check" });
    assert.equal(conflicted.tasks[0]!.state, "conflicted");
    assert.ok(conflicted.conflictGate);
    assert.match(await readFile(join(f.root, "base.txt"), "utf8"), /<<<<<<< current workspace/);
    await assert.rejects(restored.markClean(), /Conflict markers remain/);
    // Resolving the conflict in favor of the accepted worker content lands it.
    await writeFile(join(f.root, "base.txt"), "accepted\n");
    const cleared = await restored.markClean();
    assert.equal(cleared.cleared, true);
    assert.equal((await restored.inspectTask(f.started.executionId, f.taskId)).tasks[0]!.state, "landed");
    assert.equal(await readFile(join(f.root, "base.txt"), "utf8"), "accepted\n");
    assert.equal(await git(f.root, "rev-parse", "HEAD"), f.head);
    assert.equal(await readFile(f.calls, "utf8"), calls, "recovery must not execute the accepted worker again");
  } finally { await f.cleanup(); }
});

test("legacy failed record backfills from its owned artifact on restart and direct force-merge", async () => {
  const f = await fixture();
  try {
    const associations = f.controller.associations();
    await f.controller.detach();
    const group = (await readGroup(f.started.root)).group;
    group.tasks[0]!.bundle = undefined;
    group.tasks[0]!.result = undefined;
    await writeGroupSnapshot(group.root, serializeGroupSnapshot(group, new Map()));
    const restored = f.newController();
    await restored.restore(associations);
    assert.equal(restored.list().length, 1, "legacy bundle must not create a duplicate execution");
    assert.equal(restored.inspect(group.executionId).historicalCount, 1);
    let task = restored.inspect(group.executionId).tasks[0]!;
    assert.equal(task.bundle!.operationId, f.bundle.operationId);
    assert.ok(task.result!.taskResults[0]!.acceptedCommitSha);
    const live = internals(restored).groups.get(group.executionId)!.tasks[0]!;
    live.bundle = undefined; live.result = undefined;
    task = (await restored.inspectTask(group.executionId, f.taskId)).tasks[0]!;
    assert.ok(task.bundle, "SubtasksInspect backfills even without a restart");
    live.bundle = undefined; live.result = undefined;
    const calls = await readFile(f.calls, "utf8");
    const conflicted = await restored.forceMerge({ executionId: group.executionId, taskId: f.taskId,
      mergeAnyhow: true, instructionId: "direct-backfill", actor: "user" });
    assert.equal(conflicted.tasks[0]!.state, "conflicted", "ForceMerge also backfills without prior inspection");
    assert.ok(conflicted.conflictGate);
    assert.match(await readFile(join(f.root, "base.txt"), "utf8"), /<<<<<<< current workspace/);
    await assert.rejects(restored.markClean(), /Conflict markers remain/);
    await writeFile(join(f.root, "base.txt"), "accepted\n");
    assert.equal((await restored.markClean()).cleared, true);
    assert.equal(restored.inspect(group.executionId).tasks[0]!.state, "landed");
    assert.equal(await readFile(f.calls, "utf8"), calls);
  } finally { await f.cleanup(); }
});

test("explicit matching reattachment without old bundle validates identity, revision and source before association", async () => {
  const f = await fixture();
  try {
    f.config.execution!.maxWorkers = 0;
    const group = internals(f.controller).groups.get(f.started.executionId)!;
    const task = group.tasks[0]!;
    task.bundle = undefined; task.result = undefined;
    const calls = await readFile(f.calls, "utf8");
    const request = (bundle: ReattachmentBundle, executionId = group.executionId, taskId = f.taskId) => f.controller.continueTask({
      executionId, taskId, bundle, instructions: "deliberate continuation", instructionId: "reattach", actor: "user",
    });
    for (const bundle of [
      { ...f.bundle, taskId: "task-foreign" }, { ...f.bundle, waveId: "foreign-wave" },
      { ...f.bundle, operationId: "foreign-operation" }, { ...f.bundle, version: 2 } as unknown as ReattachmentBundle,
      { ...f.bundle, expectedRevision: -1 }, { ...f.bundle, expectedRevision: f.bundle.expectedRevision + 1 },
      { ...f.bundle, expectedRevision: f.bundle.expectedRevision - 1 }, { ...f.bundle, waveRoot: f.root },
    ]) {
      await assert.rejects(request(bundle));
      assert.equal(task.bundle, undefined);
      assert.equal(task.pendingContinuation, undefined);
      assert.equal(group.tasks.length, 1);
    }
    await assert.rejects(request(f.bundle, "exec-foreign"), /ownership/);
    await assert.rejects(request(f.bundle, group.executionId, "task-unknown"));
    const manifestPath = join(f.bundle.waveRoot, "wave-manifest.json");
    const manifestText = await readFile(manifestPath, "utf8");
    await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(manifestText), sourceRoot: f.started.root }));
    await assert.rejects(request(f.bundle), /source\/task ownership/);
    assert.equal(task.bundle, undefined);
    await writeFile(manifestPath, manifestText);
    const resultPath = join(f.bundle.waveRoot, "artifacts", f.taskId, "result.json");
    const resultText = await readFile(resultPath, "utf8");
    const result = JSON.parse(resultText);
    for (const tampered of [
      { ...result, acceptedCommitSha: f.head },
      { ...result, acceptedRef: result.acceptedRef.replace(f.taskId, "task-foreign") },
      { ...result, bundle: { ...result.bundle, operationId: "foreign-operation" } },
      { ...result, reviewCycles: result.reviewCycles.map((cycle: object) => ({ ...cycle, candidateRef: "refs/foreign" })) },
    ]) {
      await writeFile(resultPath, JSON.stringify(tampered));
      await assert.rejects(request(f.bundle));
      assert.equal(task.bundle, undefined, "unverified accepted evidence must not establish an association");
    }
    await writeFile(resultPath, resultText);
    const ownedRoot = task.waveRoot;
    task.waveRoot = undefined;
    await assert.rejects(request(f.bundle), /ownership anchor/);
    task.waveRoot = ownedRoot;
    const opPath = join(f.bundle.waveRoot, "artifacts", f.taskId, "operation.json");
    const op = await readOperationRecord(opPath);
    const originalRef = op.checkpoint!.ref;
    op.checkpoint!.ref = originalRef.replace(f.taskId, "task-foreign");
    await writeOperationRecord(op);
    const current = { ...f.bundle, expectedRevision: op.revision };
    await assert.rejects(request(current), /not verified/);
    assert.equal(task.bundle, undefined);
    op.checkpoint!.ref = originalRef;
    await writeOperationRecord(op);
    const accepted = await request({ ...f.bundle, expectedRevision: op.revision });
    assert.equal(accepted.tasks[0]!.state, "queued");
    assert.equal(accepted.tasks[0]!.taskId, f.taskId);
    assert.equal(accepted.historicalCount, 1);
    assert.equal(f.controller.list().length, 1);
    assert.ok(accepted.tasks[0]!.result!.taskResults[0]!.acceptedCommitSha);
    assert.equal(await readFile(f.calls, "utf8"), calls);
    await assert.rejects(f.controller.forceMerge({ executionId: group.executionId, taskId: f.taskId,
      mergeAnyhow: true, instructionId: "live-guard", actor: "user" }), /live or queued writer/);
    await f.controller.interrupt({ executionId: group.executionId, taskId: f.taskId,
      mode: "interrupt_as_failure", instructionId: "stop-queued", actor: "user" });
  } finally { await f.cleanup(); }
});

test("accepted continuation handoff survives preparation failure and force-lands the new generation", async () => {
  const f = await fixture();
  try {
    const before = f.controller.inspect(f.started.executionId).tasks[0]!.result!.taskResults[0]!.acceptedCommitSha;
    await f.controller.continueTask({ executionId: f.started.executionId, taskId: f.taskId,
      instructions: "NEXT_CANDIDATE", instructionId: "new-candidate", actor: "user" });
    await waitFor(() => !dispatchInternals(f.controller).runs.size
      && f.controller.inspect(f.started.executionId).tasks[0]?.state === "failed");
    const task = f.controller.inspect(f.started.executionId).tasks[0]!;
    assert.notEqual(task.result!.taskResults[0]!.acceptedCommitSha, before);
    assert.ok(task.result!.taskResults[0]!.acceptedRef?.includes("-g1/workers/"));
    assert.equal(task.result!.taskResults[0]!.status, "accepted");
    const calls = await readFile(f.calls, "utf8");
    const associations = f.controller.associations();
    await f.controller.detach();
    const restored = f.newController();
    await restored.restore(associations);
    const current = (await restored.inspectTask(f.started.executionId, f.taskId)).tasks[0]!;
    assert.equal(current.result!.taskResults[0]!.acceptedCommitSha, task.result!.taskResults[0]!.acceptedCommitSha);
    assert.equal((await inspectOperation(current.bundle!)).checkpointVerification.status, "verified");
    await writeFile(join(f.root, "base.txt"), "base\n");
    const landed = await restored.forceMerge({ executionId: f.started.executionId, taskId: f.taskId,
      mergeAnyhow: false, instructionId: "force-new-generation", actor: "user" });
    assert.equal(landed.tasks[0]!.state, "landed");
    assert.equal(await readFile(join(f.root, "base.txt"), "utf8"), "next\n");
    assert.equal(await readFile(f.calls, "utf8"), calls);
  } finally { await f.cleanup(); }
});

test("recovery reserves continuation admission against overlapping continuations and force-merge", async () => {
  const f = await fixture();
  let release: (() => void) | undefined;
  const controller = f.controller as unknown as {
    recoverTaskAssociation: (group: BackgroundExecutionGroup, task: BackgroundExecutionGroup["tasks"][number], bundle?: ReattachmentBundle) => Promise<void>;
    lifecycle: OwnerLifecycle;
    recovery: RecoveryCommands;
  };
  const recover = controller.recoverTaskAssociation.bind(f.controller);
  try {
    f.config.execution!.maxWorkers = 0;
    const calls = await readFile(f.calls, "utf8");
    const request = (instructionId: string, bundle?: ReattachmentBundle) => f.controller.continueTask({
      executionId: f.started.executionId, taskId: f.taskId, bundle,
      instructions: "Deliberate continuation", instructionId, actor: "user",
    });
    const force = (instructionId: string) => f.controller.forceMerge({
      executionId: f.started.executionId, taskId: f.taskId, mergeAnyhow: false, instructionId, actor: "user",
    });
    function pauseRecovery() {
      let entered!: () => void;
      const reached = new Promise<void>((done) => { entered = done; });
      const blocked = new Promise<void>((done) => { release = done; });
      controller.recoverTaskAssociation = async (...args) => {
        await recover(...args);
        entered();
        await blocked;
      };
      return reached;
    }

    const verifying = pauseRecovery();
    const first = request("only-admitted-continuation");
    await verifying;
    assert.ok(controller.lifecycle.unsettledAdmissions().taskIds.includes(f.taskId));
    await assert.rejects(request("overlapping-implicit-continuation"), /continuation admission in progress/);
    await assert.rejects(request("overlapping-explicit-continuation", f.bundle), /continuation admission in progress/);
    await assert.rejects(force("overlapping-force"), /continuation admission in progress/);
    assert.equal(controller.recovery.mergingTaskIds().length, 0);
    assert.equal(f.controller.inspect(f.started.executionId).tasks[0]!.commands.length, 0);
    release!();
    const admitted = (await first).tasks[0]!;
    assert.equal(admitted.state, "queued");
    assert.equal(admitted.pendingContinuation?.instructionId, "only-admitted-continuation");
    assert.deepEqual(admitted.commands.map((command) => command.instructionId), ["only-admitted-continuation"]);
    assert.equal(controller.lifecycle.unsettledAdmissions().taskIds.length, 0);
    await assert.rejects(request("after-admission"), /already active/);
    assert.equal(controller.lifecycle.unsettledAdmissions().taskIds.length, 0, "rejected admissions release their reservation");

    await f.controller.interrupt({ executionId: f.started.executionId, taskId: f.taskId,
      mode: "interrupt_as_failure", instructionId: "stop-admitted", actor: "user" });
    const forceVerifying = pauseRecovery();
    // #126: the force-merge proceeds past admission and hits the injected
    // materializer fault; the clean-only refusal no longer exists.
    const merging = assert.rejects(force("force-wins-admission"), /Injected materializer PREPARATION failure/);
    await forceVerifying;
    assert.ok(controller.recovery.isMerging(f.taskId));
    await assert.rejects(request("continue-during-force"), /force-merge in progress/);
    assert.equal(controller.lifecycle.unsettledAdmissions().taskIds.length, 0);
    release!();
    await merging;
    const stopped = f.controller.inspect(f.started.executionId).tasks[0]!;
    assert.equal(stopped.pendingContinuation, undefined);
    assert.equal(stopped.commands.filter((command) => command.action === "continue").length, 1);
    assert.equal(stopped.commands.find((command) => command.action === "continue")?.status, "failed");
    assert.equal(controller.recovery.mergingTaskIds().length, 0);
    assert.equal(await readFile(f.calls, "utf8"), calls);
    assert.equal(await readFile(join(f.root, "base.txt"), "utf8"), "parent\n");
    assert.equal(await git(f.root, "rev-parse", "HEAD"), f.head);
  } finally {
    release?.();
    controller.recoverTaskAssociation = recover;
    await f.cleanup();
  }
});

test("verified association never turns uncertain landing recovery into force-merge permission", async () => {
  const f = await fixture();
  try {
    const path = join(f.bundle.waveRoot, "wave-manifest.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...manifest, landingStatus: "recovery_required" }));
    const task = internals(f.controller).groups.get(f.started.executionId)!.tasks[0]!;
    task.bundle = undefined; task.result = undefined;
    await f.controller.inspectTask(f.started.executionId, f.taskId);
    assert.equal((await inspectOperation(task.bundle!)).manifest.sourceWorkspace.disposition, "recovery_required");
    await assert.rejects(f.controller.forceMerge({ executionId: f.started.executionId, taskId: f.taskId,
      mergeAnyhow: true, instructionId: "unsafe-reland", actor: "user" }), /unresolved landing recovery/);
    assert.equal(await readFile(join(f.root, "base.txt"), "utf8"), "parent\n");
    assert.equal(await git(f.root, "rev-parse", "HEAD"), f.head);
  } finally { await f.cleanup(); }
});

test("a legacy adoption whose group save fails is reported incomplete though the bundle is attached in memory", async () => {
  const f = await fixture();
  const controller = f.newController();
  const adoptedRoots: string[] = [];
  try {
    let failed = false;
    controller.setFaultHooks({
      save: () => {
        if (failed) return undefined;
        failed = true;
        throw new Error("injected adoption group save failure");
      },
    });
    // No group roster: the real durable bundle can only reach this controller
    // through canonical legacy adoption, which attaches the group and task and
    // then fails to save them.
    const result = await controller.restore({ waveRoots: [], bundles: [f.bundle], groupRoots: [] });
    for (const group of internals(controller).groups.values()) adoptedRoots.push(group.root);

    assert.equal(failed, true, "the adoption really reached its group save");
    assert.ok(controller.associations().bundles.some((candidate) => candidate.operationId === f.bundle.operationId),
      "the failed adoption still attached the bundle in memory, so a live identity check alone reads it as restored");
    assert.equal(result.recovery.complete, false,
      "an undurable adoption is never reported as a record that is safe to persist");
    assert.deepEqual(result.recovery.reasons.map((reason) => reason.code), ["bundle-unrecoverable"]);
    assert.match(result.recovery.reasons[0]!.detail, /canonical adoption failed: injected adoption group save failure/);
    assert.ok(result.associations.bundles.some((candidate) => candidate.operationId === f.bundle.operationId),
      "the shared result keeps the undurable bundle required");
  } finally {
    controller.setFaultHooks(undefined);
    for (const path of adoptedRoots) await rm(path, { recursive: true, force: true });
    await f.cleanup();
  }
});

// #781: canonical adoption must not publish a partial association snapshot.
function grouplessGate(sourceRoot: string) {
  return {
    executionId: "exec-groupless-gate",
    taskId: "task-groupless-gate",
    sourceRoot,
    paths: ["base.txt"],
    activatedAt: "2026-01-01T00:00:00.000Z",
    manifestPath: join(sourceRoot, "groupless-conflict-manifest.json"),
    reason: "conflict",
  };
}

async function publishingController(f: Awaited<ReturnType<typeof fixture>>, publications: ExecutionAssociationsSnapshot[]) {
  return new BackgroundExecutionController({
    pi: {},
    config: f.config,
    state: createState(),
    cwd: () => f.root,
    onAssociationsChanged: (associations) => {
      publications.push(structuredClone(associations));
      return true;
    },
  });
}

test("an adopted bundle publishes only after the group-less gate is installed and the record is complete", async () => {
  const f = await fixture();
  const publications: ExecutionAssociationsSnapshot[] = [];
  const controller = await publishingController(f, publications);
  const adoptedRoots: string[] = [];
  try {
    const gate = grouplessGate(f.root);
    const result = await controller.restore({ waveRoots: [], bundles: [f.bundle], groupRoots: [], conflictGates: [gate] });
    for (const group of internals(controller).groups.values()) adoptedRoots.push(group.root);

    assert.equal(result.recovery.complete, true, "a durable bundle that adopted cleanly is a complete restore");
    assert.ok(publications.length >= 1, "the deferred adoption publication still happens once the record is complete");
    assert.ok(publications.every((snapshot) => snapshot.conflictGates?.some((candidate) => candidate.taskId === gate.taskId)),
      "the first publication already carries the gate this restore installs after adoption");
    assert.ok(publications.at(-1)!.bundles?.some((candidate) => candidate.operationId === f.bundle.operationId),
      "the adopted bundle is published with the gate, not ahead of it");
  } finally {
    for (const path of adoptedRoots) await rm(path, { recursive: true, force: true });
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
    await f.cleanup();
  }
});

test("an adopted bundle publishes nothing when the restore is incomplete", async () => {
  const f = await fixture();
  const publications: ExecutionAssociationsSnapshot[] = [];
  const controller = await publishingController(f, publications);
  const adoptedRoots: string[] = [];
  const unreadableGroup = join(f.root, "pi-review-execution-unreadable");
  try {
    await mkdir(unreadableGroup);
    await writeFile(join(unreadableGroup, "execution.json"), "{ not a record", "utf8");
    const result = await controller.restore({
      waveRoots: [], bundles: [f.bundle], groupRoots: [unreadableGroup], conflictGates: [grouplessGate(f.root)],
    });
    for (const group of internals(controller).groups.values()) adoptedRoots.push(group.root);

    assert.equal(result.recovery.complete, false, "an unreadable group is a failed read, not collected work");
    assert.ok(internals(controller).groups.size >= 1, "the adoption itself still attached its group in memory");
    assert.deepEqual(publications, [], "an interrupted or incomplete restore never replaces the durable record");
  } finally {
    for (const path of adoptedRoots) await rm(path, { recursive: true, force: true });
    await controller.shutdown().catch(() => undefined);
    await controller.detach().catch(() => undefined);
    await f.cleanup();
  }
});

/**
 * #781: durable identity recovery and strict restart eligibility are separate.
 * A real operation whose checkpoint no longer verifies must never become a
 * dispatchable restart: the continuation runner clears the pending instruction
 * and marks the command delivered before the operation layer refuses the
 * checkpoint, so the pause has to happen during restore.
 */
async function seedStrictContinuation(
  f: Awaited<ReturnType<typeof fixture>>,
  state: "queued" | "stopped_for_application_exit",
) {
  const group = (await readGroup(f.started.root)).group;
  const task = group.tasks[0]!;
  task.state = state;
  task.result = undefined;
  task.summary = "Seeded for a restart test.";
  task.pendingContinuation = { instructions: "Finish the original task.", instructionId: "seeded-continue" };
  task.commands = [...(task.commands ?? []), {
    instructionId: "seeded-continue",
    action: "continue",
    actor: "user",
    text: "Finish the original task.",
    status: "queued",
    createdAt: new Date().toISOString(),
  }];
  await writeGroupSnapshot(group.root, serializeGroupSnapshot(group, new Map()));
  const opPath = join(f.bundle.waveRoot, "artifacts", f.taskId, "operation.json");
  const op = await readOperationRecord(opPath);
  op.checkpoint!.ref = op.checkpoint!.ref.replace(f.taskId, "task-foreign");
  await writeOperationRecord(op);
  return group;
}

const assertUnverifiedRestart = (
  restored: BackgroundExecutionController,
  group: BackgroundExecutionGroup,
  f: Awaited<ReturnType<typeof fixture>>,
) => {
  const task = restored.inspect(group.executionId, f.taskId).tasks[0]!;
  assert.equal(task.state, "paused_recoverable", "an unverified strict restart checkpoint is never left dispatchable");
  assert.equal(task.pendingContinuation?.instructionId, "seeded-continue", "the pending instruction survives untouched");
  assert.equal(task.pendingContinuation?.instructions, "Finish the original task.");
  const command = task.commands.find((entry) => entry.instructionId === "seeded-continue")!;
  assert.equal(command.status, "queued", "the command is neither consumed nor replaced");
  assert.equal(command.deliveredAt, undefined);
  assert.equal(task.bundle?.operationId, f.bundle.operationId, "the durable bundle survives for inspection");
  assert.equal(dispatchInternals(restored).runs.size, 0, "no executor is launched for an unverified restart");
  return task;
};

test("a restored queued strict continuation with an unverified checkpoint is paused before dispatch and keeps its instruction", async () => {
  const f = await fixture();
  try {
    const group = await seedStrictContinuation(f, "queued");
    const associations = f.controller.associations();
    await f.controller.detach();
    const restored = f.newController();
    const result = await restored.restore(associations);
    assert.equal(result.recovery.complete, false, "an unverified restart checkpoint is a shared restore failure");
    assert.deepEqual(result.recovery.reasons.map((reason) => [reason.kind, reason.code]), [["bundle", "bundle-in-flight"]],
      "the shared result names this restore's failure to re-authenticate the operation");
    assert.match(result.recovery.reasons[0]!.detail, /not verified/);
    assertUnverifiedRestart(restored, group, f);
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(dispatchInternals(restored).runs.size, 0, "the scheduler never picks the paused task up");
    assert.equal(restored.inspect(group.executionId).tasks[0]!.state, "paused_recoverable");
  } finally { await f.cleanup(); }
});

test("a restored stopped strict continuation with an unverified checkpoint is paused instead of auto-queued with an invented instruction", async () => {
  const f = await fixture();
  try {
    const group = await seedStrictContinuation(f, "stopped_for_application_exit");
    const associations = f.controller.associations();
    await f.controller.detach();
    const restored = f.newController();
    const result = await restored.restore(associations);
    assert.equal(result.recovery.complete, false);
    assert.match(result.recovery.reasons.map((reason) => reason.code).join(","), /bundle-in-flight/);
    assertUnverifiedRestart(restored, group, f);
    const task = restored.inspect(group.executionId, f.taskId).tasks[0]!;
    assert.equal(task.commands.some((entry) => entry.instructionId.startsWith("application-resume-")), false,
      "no system continuation is invented on a recovery path this restore refused");
    assert.equal(task.commands.filter((entry) => entry.action === "continue").length, 1);
  } finally { await f.cleanup(); }
});

/**
 * #781: the opposite defect from the unverified-checkpoint fixture — the
 * checkpoint verifies and the writer is gone, but the recorded operation state
 * refuses an automatic continuation. `continueOperation` only refuses that after
 * the continuation runner has cleared the pending instruction, so restore must.
 */
async function seedFailedCriticalContinuation(
  f: Awaited<ReturnType<typeof fixture>>,
  state: "queued" | "stopped_for_application_exit",
) {
  const group = (await readGroup(f.started.root)).group;
  const task = group.tasks[0]!;
  task.state = state;
  task.result = undefined;
  task.summary = "Seeded for a restart test.";
  task.pendingContinuation = { instructions: "Finish the original task.", instructionId: "seeded-continue" };
  task.commands = [...(task.commands ?? []), {
    instructionId: "seeded-continue",
    action: "continue",
    actor: "user",
    text: "Finish the original task.",
    status: "queued",
    createdAt: new Date().toISOString(),
  }];
  await writeGroupSnapshot(group.root, serializeGroupSnapshot(group, new Map()));
  const opPath = join(f.bundle.waveRoot, "artifacts", f.taskId, "operation.json");
  const op = await readOperationRecord(opPath);
  assert.ok(op.checkpoint, "this fixture keeps the verified checkpoint: only the recorded state is unusable");
  op.state = "failed_critical";
  await writeOperationRecord(op);
  return group;
}

test("a restored queued strict continuation with a verified checkpoint but a failed_critical operation is paused before dispatch", async () => {
  const f = await fixture();
  try {
    const group = await seedFailedCriticalContinuation(f, "queued");
    const associations = f.controller.associations();
    await f.controller.detach();
    const restored = f.newController();
    const result = await restored.restore(associations);

    assert.equal(result.recovery.complete, false,
      "a verified checkpoint and a dead writer are not a continuable operation");
    assert.match(
      result.recovery.reasons.map((reason) => reason.detail).join("\n"),
      /failed_critical/,
      "the shared result carries the canonical operation's own continuation refusal",
    );
    assert.ok(
      !result.recovery.reasons.some((reason) => /not verified/.test(reason.detail)),
      "this is not the checkpoint path: the checkpoint really does verify",
    );
    assertUnverifiedRestart(restored, group, f);
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(dispatchInternals(restored).runs.size, 0, "the scheduler never picks the paused task up");
    assert.equal(restored.inspect(group.executionId).tasks[0]!.state, "paused_recoverable");
  } finally { await f.cleanup(); }
});

test("a restored stopped strict continuation with a verified checkpoint but a failed_critical operation is never auto-queued", async () => {
  const f = await fixture();
  try {
    const group = await seedFailedCriticalContinuation(f, "stopped_for_application_exit");
    // Auto-resume eligibility requires that no accepted result survives: with
    // verified accepted evidence the task is paused for landing instead.
    await rm(join(f.bundle.waveRoot, "artifacts", f.taskId, "result.json"));
    const associations = f.controller.associations();
    await f.controller.detach();
    const restored = f.newController();
    const result = await restored.restore(associations);

    assert.equal(result.recovery.complete, false);
    assert.match(result.recovery.reasons.map((reason) => reason.detail).join("\n"), /failed_critical/);
    assertUnverifiedRestart(restored, group, f);
    const task = restored.inspect(group.executionId, f.taskId).tasks[0]!;
    assert.equal(task.commands.some((entry) => entry.instructionId.startsWith("application-resume-")), false,
      "no system continuation is invented for an operation the canonical inspection refuses");
    assert.equal(task.commands.filter((entry) => entry.action === "continue").length, 1);
  } finally { await f.cleanup(); }
});

test("a stopped task backfills verified accepted evidence without attempting continuation", async () => {
  const f = await fixture();
  try {
    // Same unusable operation state, but its verified accepted result survives:
    // restore backfills the evidence and pauses the task for landing rather than
    // treating it as dispatchable work it must refuse.
    const group = await seedFailedCriticalContinuation(f, "stopped_for_application_exit");
    const associations = f.controller.associations();
    await f.controller.detach();
    const restored = f.newController();
    const result = await restored.restore(associations);

    assert.equal(result.recovery.complete, true,
      "a stopped task with accepted evidence is never dispatched, so continuation eligibility is not asked of it");
    assertUnverifiedRestart(restored, group, f);
    const task = restored.inspect(group.executionId, f.taskId).tasks[0]!;
    assert.ok(task.result?.taskResults[0]?.acceptedCommitSha,
      "the verified accepted evidence is backfilled instead of skipped");
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(dispatchInternals(restored).runs.size, 0, "no executor is launched for a task paused for landing");
  } finally { await f.cleanup(); }
});

test("an accepted checkpoint paused by restore is reported once and lands with the step it names", async () => {
  const f = await fixture();
  const messages: SubtaskEventMessage[] = [];
  const owner = () => new BackgroundExecutionController({
    pi: { sendMessage: (message: SubtaskEventMessage) => { messages.push(message); } },
    config: f.config, state: createState(), cwd: () => f.root,
  });
  const first = owner();
  const second = owner();
  try {
    const group = (await readGroup(f.started.root)).group;
    group.tasks[0]!.state = "stopped_for_application_exit";
    await writeGroupSnapshot(group.root, serializeGroupSnapshot(group, new Map()));
    const calls = await readFile(f.calls, "utf8");
    const associations = f.controller.associations();
    await f.controller.detach();

    await first.restore(associations);
    await first.deliverRestoreNotices();
    assert.equal(first.inspect(group.executionId, f.taskId).tasks[0]!.state, "paused_recoverable");
    assert.equal(messages.length, 1);
    assert.match(messages[0]!.content, /its accepted checkpoint has not landed\. Next: use SubtasksInspect to check the accepted checkpoint, then SubtasksForceMerge/);
    await first.detach();

    await second.restore(associations);
    await second.deliverRestoreNotices();
    assert.equal(messages.length, 1, "the task is still paused, so nothing is repeated");
    await writeFile(join(f.root, "base.txt"), "base\n");
    const landed = await second.forceMerge({
      executionId: group.executionId, taskId: f.taskId, actor: "model", mergeAnyhow: false, instructionId: "notice-step",
    });
    assert.equal(landed.tasks[0]!.state, "landed");
    assert.equal(await readFile(join(f.root, "base.txt"), "utf8"), "accepted\n");
    assert.equal(await readFile(f.calls, "utf8"), calls, "the worker did not run again");
  } finally {
    for (const controller of [first, second]) await controller.detach().catch(() => undefined);
    await f.cleanup();
  }
});

const salvageStep = /the worker cannot be resumed safely, but its files remain\. Use SubtasksInspect to review them, then SubtasksForceMerge to salvage them unreviewed/;

const outlivedStep = /a worker may still be writing\. Wait until SubtasksInspect shows that it has stopped, then use SubtasksForceMerge, not SubtasksContinue, .*If that is refused, copy what you need from /;

async function followUpInterrupted({ state, pending, reason, landedBefore = false, firstLanded = false }: {
  state: "running" | "stopped_for_application_exit"; pending: boolean; reason: RegExp; landedBefore?: boolean; firstLanded?: boolean;
}): Promise<void> {
  const f = await fixture();
  const messages: SubtaskEventMessage[] = [];
  const restored = new BackgroundExecutionController({
    pi: { sendMessage: (message: SubtaskEventMessage) => { messages.push(message); } },
    config: { ...f.config, execution: { ...f.config.execution!, maxWorkers: 0 } }, state: createState(), cwd: () => f.root,
  });
  try {
    const associations = f.controller.associations();
    await f.controller.detach();
    const group = (await readGroup(f.started.root)).group;
    const task = group.tasks[0]!;
    assert.ok(task.result?.taskResults[0]?.acceptedCommitSha, "a continuation keeps the earlier accepted result");
    const command = { instructionId: "follow-up", action: "continue" as const, actor: "model" as const, text: "NEXT_CANDIDATE", createdAt: new Date().toISOString() };
    task.commands.push({ ...command, status: pending ? "queued" : "delivered" });
    transitionTaskState(task, "queued");
    transitionTaskState(task, state);
    if (pending) task.pendingContinuation = { instructions: command.text, instructionId: command.instructionId };
    await writeGroupSnapshot(group.root, serializeGroupSnapshot(group, new Map()));

    if (landedBefore || firstLanded) {
      const wave = join(f.bundle.waveRoot, "wave-manifest.json");
      const manifest = JSON.parse(await readFile(wave, "utf8"));
      if (landedBefore) {
        // The first turn left base.txt at capture; the mapped candidate is the unlanded follow-up.
        manifest.integrationWorkerMappings = [];
        manifest.integrationStatus = "no_changes";
        manifest.integrationFinalCommitSha = JSON.parse(await readFile(join(f.bundle.waveRoot, "capture.json"), "utf8")).baseCommit;
      }
      await writeFile(wave, JSON.stringify({ ...manifest, landingStatus: "landed" }));
    }
    if (landedBefore) {
      // The accepted result belongs to the first follow-up, which has its own refs.
      const record = await readOperationRecord(join(f.bundle.waveRoot, "artifacts", f.taskId, "operation.json"));
      const resultPath = join(record.artifactDir, "result.json");
      const { repositoryPath } = JSON.parse(await readFile(join(f.bundle.waveRoot, "capture.json"), "utf8"));
      const firstRefs = `refs/pi-review-gate/waves/${record.waveId}/`;
      const followUpRefs = `refs/pi-review-gate/waves/${record.waveId}-g1/`;
      for (const line of (await git(repositoryPath, "for-each-ref", "--format=%(objectname) %(refname)", firstRefs)).split("\n")) {
        const [commit, ref] = line.trim().split(" ");
        await git(repositoryPath, "update-ref", ref!.replace(firstRefs, followUpRefs), commit!);
      }
      await writeFile(resultPath, (await readFile(resultPath, "utf8")).replaceAll(firstRefs, followUpRefs));
      record.generation = 1;
      await writeOperationRecord(record);
    }

    await restored.restore(associations);
    await restored.deliverRestoreNotices();
    assert.equal(restored.inspect(group.executionId, f.taskId).tasks[0]!.state, "paused_recoverable");
    assert.equal(messages.length, 1);
    if (landedBefore) {
      assert.match(messages[0]!.content, /check the accepted checkpoint, then SubtasksForceMerge to land it without running the worker again\./);
      assert.equal(messages[0]!.content.includes("Then repeat the queued follow-up."), pending);
      assertOnlyCheckedStep(messages[0]!);
      await writeFile(join(f.root, "base.txt"), "base\n");
      const landed = await restored.forceMerge({ executionId: group.executionId, taskId: f.taskId, actor: "model", mergeAnyhow: false, instructionId: "salvage" });
      assert.equal(landed.tasks[0]!.state, "landed");
      assert.equal(await readFile(join(f.root, "base.txt"), "utf8"), "accepted\n");
      return;
    }
    const notice = messages[0]!.content;
    assert.match(notice, reason);
    assert.match(notice, /SubtasksContinue to resume from it\. Repeat the interrupted follow-up in its instructions\./);
    assert.doesNotMatch(notice, /SubtasksForceMerge|has not landed/);
    const continued = await restored.continueTask({
      executionId: group.executionId, taskId: f.taskId, actor: "model", instructionId: "repeat", instructions: "NEXT_CANDIDATE",
    });
    assert.equal(continued.tasks[0]!.state, "queued", "the named step is accepted");
  } finally {
    await restored.detach().catch(() => undefined);
    await f.cleanup();
  }
}

test("restore after a crash during a follow-up names Continue, not the earlier accepted checkpoint", () =>
  followUpInterrupted({ state: "running", pending: false, reason: /ended without a verified clean shutdown/ }));

test("restore after a crash between accepting and landing a follow-up names ForceMerge, which lands it", () =>
  followUpInterrupted({ state: "running", pending: false, landedBefore: true, reason: /./ }));

test("restore with a follow-up queued behind an unlanded accepted one names ForceMerge first", () =>
  followUpInterrupted({ state: "stopped_for_application_exit", pending: true, landedBefore: true, reason: /./ }));

test("restore after a clean exit with a follow-up queued names Continue, not the earlier accepted checkpoint", () =>
  followUpInterrupted({ state: "stopped_for_application_exit", pending: true, reason: /stopped during a follow-up to an accepted checkpoint/ }));

test("restore with a follow-up queued behind a landed first result names Continue", () => followUpInterrupted({
  state: "stopped_for_application_exit", pending: true, firstLanded: true,
  reason: /stopped during a follow-up to an accepted checkpoint/,
}));

/** The generic recovery actions could contradict the step that restore checked. */
function assertOnlyCheckedStep(message: SubtaskEventMessage): void {
  const diagnostic = JSON.parse(message.content.slice(message.content.indexOf("\n{"))) as { message: string; recovery: { suggestedActions: string[] } };
  const [action, ...rest] = diagnostic.recovery.suggestedActions;
  assert.deepEqual(rest, []);
  assert.ok(diagnostic.message.toLowerCase().includes(`next: ${action!.toLowerCase()}`.slice(0, 200)), action);
}

async function landingInterrupted(forged: boolean, landedBefore = false): Promise<void> {
  const f = await fixture();
  const messages: SubtaskEventMessage[] = [];
  const restored = new BackgroundExecutionController({
    pi: { sendMessage: (message: SubtaskEventMessage) => { messages.push(message); } },
    config: { ...f.config, review: { ...f.config.review, activeReviewers: [] } }, state: createState(), cwd: () => f.root,
  });
  try {
    const associations = f.controller.associations();
    await f.controller.detach();
    const group = (await readGroup(f.started.root)).group;
    group.tasks[0]!.state = "landing";
    const accepted = group.tasks[0]!.result!.taskResults[0]!;
    await writeGroupSnapshot(group.root, serializeGroupSnapshot(group, new Map()));
    // The crash came after the original was moved aside and before its replacement.
    const capture = JSON.parse(await readFile(join(f.bundle.waveRoot, "capture.json"), "utf8"));
    const destination = join(f.root, "base.txt");
    const key = createHash("sha256").update("base.txt").digest("hex").slice(0, 12);
    const backup = `${destination}.pi-backup-crash-${key}`;
    await rm(destination);
    await mkdir(join(f.bundle.waveRoot, "landing"), { recursive: true });
    await writeFile(backup, "base\n");
    const { manifestPath } = await createTestSignedManifest(join(f.bundle.waveRoot, "landing"), {
      version: 1, timestamp: new Date().toISOString(), sourceRoot: capture.discovery.captureRoot, sourceIdentity: capture.sourceIdentity,
      baseCommit: capture.baseCommit, integratedCommit: accepted.acceptedCommitSha!, integratedRef: accepted.acceptedRef!,
      paths: [{
        path: "base.txt", destination, temp: join(f.root, `.pi-landing-tmp-crash-${key}`), backup, phase: "backup_created", originalState: "present", mode: "100644",
        blobId: await git(capture.repositoryPath, "rev-parse", `${accepted.acceptedCommitSha}:base.txt`),
        baseBlobId: await git(capture.repositoryPath, "rev-parse", `${capture.baseCommit}:base.txt`),
      }],
      createdDirs: [], state: "in_progress",
    }, "crash");
    if (landedBefore) {
      const wave = join(f.bundle.waveRoot, "wave-manifest.json");
      await writeFile(wave, JSON.stringify({
        ...JSON.parse(await readFile(wave, "utf8")),
        landingStatus: "landed",
        integrationWorkerMappings: [],
        integrationStatus: "no_changes",
        integrationFinalCommitSha: capture.baseCommit,
      }));
    }
    if (forged) await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(await readFile(manifestPath, "utf8")), authTag: "00" }));

    await restored.restore(associations);
    await restored.deliverRestoreNotices();
    assert.equal(messages.length, 1);
    const request = { executionId: group.executionId, taskId: f.taskId, actor: "model" as const };
    await assert.rejects(restored.forceMerge({ ...request, mergeAnyhow: false, instructionId: "refused" }), /landing recovery/);
    if (forged) {
      assert.match(messages[0]!.content, /cannot be recovered automatically\. Use SubtasksInspect to find its recovery manifest and resolve it before changing the workspace/);
      assertOnlyCheckedStep(messages[0]!);
      return;
    }
    const notice = messages[0]!;
    assert.equal(await readFile(join(f.bundle.waveRoot, "workers", f.taskId, "base.txt"), "utf8"), "accepted\n",
      "the named folder retains the edits until landing recovers");
    // Attempt Continue before asserting either notice: the baseline must
    // exercise recovery rather than failing only on wording.
    await restored.continueTask({ ...request, instructionId: "recover", instructions: "NEXT_CANDIDATE" });
    await waitFor(() => restored.inspect(group.executionId).tasks[0]!.state !== "queued" && !dispatchInternals(restored).runs.size);
    const settled = restored.inspect(group.executionId).tasks[0]!;
    assert.equal(settled.state, "landed", settled.error ?? settled.summary);
    assert.equal(await readFile(destination, "utf8"), "next\n");
    assert.match(notice.content, /check the unfinished landing, then SubtasksContinue, which recovers that landing before any worker runs/);
    assertOnlyCheckedStep(notice);
  } finally {
    await restored.shutdown().catch(() => undefined);
    await restored.detach().catch(() => undefined);
    await f.cleanup();
  }
}

test("restore after an interrupted landing names Continue, which recovers the landing and finishes", () => landingInterrupted(false));

test("restore after an interrupted landing with a forged manifest names no command that would be refused", () => landingInterrupted(true));

test("restore after an interrupted landing of a follow-up names Continue, which recovers the landing", () => landingInterrupted(false, true));

async function crashInterrupted({ kind = "execute", fallback = true, toolOnly = false, retry = false, followUp = false, midTurn = false, unchanged = false, outlived = false, attached = false, forgeAccepted = false, afterAcceptance = false, captureReviewEvidence = false, staleIncident = false, reviewRetryCrash = false, failFirstContinue = false, manual, refuse, step, act }: {
  kind?: "execute" | "inplace"; fallback?: boolean; toolOnly?: boolean; retry?: boolean; followUp?: boolean; midTurn?: boolean; unchanged?: boolean; outlived?: boolean; attached?: boolean;
  forgeAccepted?: boolean; afterAcceptance?: boolean; captureReviewEvidence?: boolean; staleIncident?: boolean; reviewRetryCrash?: boolean; failFirstContinue?: boolean; manual?: "clean" | "conflict" | "waiting" | "revert" | "delete" | "ignored" | "untrack"; refuse?: "strict" | "in-place";
  step: RegExp; act: "salvage" | "in-place" | "replace" | "continue";
}): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "crash-recovery-")));
  const owned = new Set([root]);
  const messages: SubtaskEventMessage[] = [];
  const controllers: BackgroundExecutionController[] = [];
  try {
    await git(root, "init", "-q");
    await git(root, "config", "--local", "core.autocrlf", "false");
    await git(root, "config", "user.email", "test@example.com");
    await git(root, "config", "user.name", "Test");
    await writeFile(join(root, "base.txt"), "base\n");
    await git(root, "add", "base.txt");
    await git(root, "commit", "-qm", "base");
    // The worker edits a file, then kills its own host, so nothing it started outlives it.
    const config = `(worker, reviewer) => ({ enabled: true, retainBundles: "always",
      externalAgents: { worker: { adapter: "run-as-binary", command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1", args: ["-e", worker] } },
        reviewer: { adapter: "generic-cli", command: process.execPath, args: [], review: { args: ["-e", reviewer], timeoutMs: 30000 } } },
      review: { activeReviewers: ${followUp ? '[{ source: "external", id: "reviewer" }]' : "[]"}, evidence: { worktreeToolOnly: ${toolOnly}, inplaceToolOnly: ${toolOnly}, snapshotFailureFallback: ${fallback} } },
      execution: { workerResources: { default: { selection: { source: "external", id: "worker" }, maxConcurrent: 1 } },
        routes: { execute: [{ resourceId: "default" }], research: [] }, maxWorkers: 1,
        retryPolicy: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, jitter: false, maxSameIncidentRepeats: 1 } } })`;
    const started = join(root, ".git", "started.json");
    const attempted = join(root, ".git", "attempted");
    const reviewCalls = join(root, ".git", "review-calls.txt");
    const reviewPrompts = join(root, ".git", "review-prompts.jsonl");
    const reviewRetryMarker = join(root, ".git", "review-retry-failed");
    // Every crash waits until the host has recorded what it started.
    // With a retry, the first attempt fails after its edit and leaves a checkpoint.
    const fail = retry ? `if(!fs.existsSync(${JSON.stringify(attempted)})){fs.writeFileSync(${JSON.stringify(attempted)},'');process.exit(1);}` : "";
    const kill = `setInterval(()=>{if(fs.existsSync(${JSON.stringify(started)}))process.kill(HOST,'SIGKILL'),process.exit(1);},10);`;
    const reply = captureReviewEvidence
      ? "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID}));console.log(JSON.stringify({type:'assistant',text:'done-'+((typeof again==='undefined')?'recovery':again?'follow-up':'initial')}));"
      : "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID}));console.log(JSON.stringify({type:'assistant',text:'done'}));";
    // The follow-up starts once the first result has landed. It ends in its turn, or in its review.
    const reviewLog = `fs.appendFileSync(${JSON.stringify(reviewCalls)},'review\\n');`;
    const reviewStart = captureReviewEvidence
      ? `let prompt='';process.stdin.on('data',chunk=>prompt+=chunk);process.stdin.resume();process.stdin.on('end',()=>{fs.appendFileSync(${JSON.stringify(reviewPrompts)},JSON.stringify(prompt)+String.fromCharCode(10));`
      : "process.stdin.resume();process.stdin.on('end',()=>{";
    const passReviewing = `const fs=require('node:fs');${reviewStart}${reviewLog}process.stdout.write(JSON.stringify({verdict:'pass',summary:'ok',findings:[]}));});`;
    const reviewing = reviewRetryCrash
      ? passReviewing.replace("process.stdout.write",
        `if(fs.existsSync(${JSON.stringify(attempted)})){if(!fs.existsSync(${JSON.stringify(reviewRetryMarker)})){fs.writeFileSync(${JSON.stringify(reviewRetryMarker)},'');process.exit(1);}${kill}return;}process.stdout.write`)
      : afterAcceptance ? passReviewing : passReviewing.replace("process.stdout.write",
        `if(fs.existsSync(${JSON.stringify(attempted)})){${kill}return;}process.stdout.write`);
    const edit = manual === "untrack"
      ? `if(again){
           fs.writeFileSync('base.txt','base\\n');
           fs.writeFileSync('.gitignore','base.txt\\n');
           require('node:child_process').execFileSync('git',['rm','--cached','--ignore-unmatch','base.txt']);
         }else{fs.writeFileSync('base.txt','first\\n');}`
      : manual === "ignored"
      ? `if(again){
           fs.writeFileSync('.gitignore','*.log\\n');
           fs.writeFileSync('base.txt','second\\n');
           if(${afterAcceptance}){
             fs.writeFileSync('out.log','tracked\\n');
             require('node:child_process').execFileSync('git',['add','-f','out.log']);
           }
         }else{
           fs.writeFileSync('base.txt','first\\n');
           if(!${afterAcceptance})fs.writeFileSync('out.log','tracked\\n');
         }`
      : manual === "delete"
      ? `if(again){fs.unlinkSync('new.txt');}else{fs.writeFileSync('base.txt','first\\n');fs.writeFileSync('new.txt','new\\n');}`
      : manual === "revert"
      ? `if(again){fs.rmSync('new.txt',{force:true});fs.writeFileSync('base.txt','base\\n');fs.writeFileSync('more.txt','more\\n');}
         else{fs.writeFileSync('base.txt','first\\n');fs.writeFileSync('new.txt','new\\n');}`
      : `fs.writeFileSync('base.txt',again?'second\\n':'${unchanged ? "base" : "first"}\\n');`;
    const crashing = followUp ? `process.stdin.resume();process.stdin.on('end',()=>{const fs=require('node:fs');const again=fs.existsSync(${JSON.stringify(attempted)});${edit}${midTurn ? `if(again){${kill}return;}` : ""}${reply}});` : `process.stdin.resume();process.stdin.on('end',()=>{const fs=require('node:fs');fs.writeFileSync('base.txt','unfinished\\n');${fail}${kill}});`;
    const host = `const { BackgroundExecutionController } = require(${JSON.stringify(require.resolve("../src/execution/background-controller"))});
      if (${afterAcceptance}) {
        const landing = require(${JSON.stringify(require.resolve("../src/execution/wave-landing"))});
        const plan = landing.planWaveLanding;
        landing.planWaveLanding = (...args) => {
          if (require("node:fs").existsSync(${JSON.stringify(attempted)})) process.kill(process.pid, "SIGKILL");
          return plan(...args);
        };
      }
      const { normalizeConfig } = require(${JSON.stringify(require.resolve("../src/config"))});
      const { createState } = require(${JSON.stringify(require.resolve("../src/state"))});
      const [worker, reviewer] = ${JSON.stringify([crashing, reviewing])}.map((script) => script.replace("HOST", String(process.pid)));
      const controller = new BackgroundExecutionController({ pi: {}, config: normalizeConfig((${config})(worker, reviewer)), state: createState(), cwd: () => ${JSON.stringify(root)} });
      controller.start([{ title: "crash", instructions: "Edit base.txt", acceptanceCriteria: ["edited"] }], ${JSON.stringify(kind)}).then((group) =>
        { const fs = require("node:fs"), path = ${JSON.stringify(started)};
          fs.writeFileSync(path + ".new", JSON.stringify({ root: group.root, executionId: group.executionId })); fs.renameSync(path + ".new", path);
          if (${followUp}) { const task = () => controller.inspect(group.executionId).tasks[0];
            const timer = setInterval(() => { if (task().state !== "landed" || controller.dispatch.runningTaskIds().length) return; clearInterval(timer);
              fs.writeFileSync(${JSON.stringify(attempted)}, "");
              controller.continueTask({ executionId: group.executionId, taskId: task().taskId, actor: "model", instructionId: "more", instructions: "Add more" }); }, 20); } });
      setTimeout(() => { for (const { executionId } of controller.list()) for (const task of controller.inspect(executionId).tasks) console.error(task.state, task.error ?? task.summary);
        process.exit(3); }, 60_000);`;
    const crash = await exec(process.execPath, ["-e", host], { cwd: root }).then(() => undefined, (error: { code?: number; stderr?: string }) => error);
    assert.ok(crash && crash.code !== 3 && !crash.stderr, `only the worker ended its host: ${crash?.stderr ?? crash?.code}`);
    const { root: groupRoot, executionId } = JSON.parse(await readFile(started, "utf8")) as { root: string; executionId: string };
    owned.add(groupRoot);
    const saved = (await readGroup(groupRoot)).group.tasks[0]!;
    if (saved.waveRoot) owned.add(saved.waveRoot);
    assert.equal(saved.bundle === undefined, !followUp, "the interrupted first turn never settled");
    let originalResult: string | undefined;
    let forgedResult: string | undefined;
    let resultPath: string | undefined;
    if (forgeAccepted) {
      assert.ok(followUp && saved.waveRoot, "forged acceptance requires a reviewed follow-up");
      resultPath = join(saved.waveRoot, "artifacts", saved.taskId, "result.json");
      originalResult = await readFile(resultPath, "utf8");
      const forged = JSON.parse(originalResult);
      const capture = JSON.parse(await readFile(join(saved.waveRoot, "capture.json"), "utf8"));
      forged.acceptedCommitSha = capture.baseCommit;
      forgedResult = JSON.stringify(forged);
      await writeFile(resultPath, forgedResult);
    }
    const record = () => readOperationRecord(join(saved.waveRoot ?? groupRoot, "artifacts", saved.taskId, "operation.json"));
    // The process that killed the host must be gone too, or it still counts as the writer.
    for (const deadline = Date.now() + 30_000; operationOwnershipStatus(await record()).processAlive;) {
      assert.ok(Date.now() < deadline, "the interrupted worker exited");
      await new Promise((done) => setTimeout(done, 20));
    }

    const finish = act === "continue"
      ? `process.stdin.resume();process.stdin.on('end',()=>{require('node:fs').writeFileSync('other.txt','other'+String.fromCharCode(10));${reply}});`
      : `process.stdin.resume();process.stdin.on('end',()=>{require('node:fs').appendFileSync('base.txt','finished\\n');${reply}});`;
    const owner = () => {
      const controller = new BackgroundExecutionController({
        pi: { sendMessage: (message: SubtaskEventMessage) => { messages.push(message); } },
        config: normalizeConfig((new Function("process", `return ${config}`)(process) as (...scripts: string[]) => Parameters<typeof normalizeConfig>[0])(finish, act === "continue" ? passReviewing : reviewing)),
        state: createState(), cwd: () => root,
      });
      controllers.push(controller);
      return controller;
    };
    // A worker can outlive its host: record a running turn whose writer is a live
    // process until the first restore is done. In a review that is a correction turn.
    const setWriter = async (hostPid: number): Promise<number> => {
      const current = await record();
      const previous = current.owner!.hostPid;
      current.owner!.hostPid = hostPid;
      current.owner!.status = "active";
      current.state = "running";
      await writeOperationRecord(current);
      return previous;
    };
    // In-place continuation refuses a worktree whose worker left its detached HEAD.
    if (attached) await git(join(saved.waveRoot!, "workers", saved.taskId), "checkout", "-q", "-b", "worker-branch");
    const deadHost = outlived ? await setWriter(process.pid) : 0;
    const associations = { groupRoots: [groupRoot], waveRoots: saved.waveRoot ? [saved.waveRoot] : [], bundles: [] };
    const first = owner();
    await first.restore(associations);
    await first.deliverRestoreNotices();
    assert.equal(first.inspect(executionId).tasks[0]!.state, "paused_recoverable");
    assert.equal(messages.length, 1);
    if (act !== "continue" || outlived) {
      assert.match(messages[0]!.content, step);
      assertOnlyCheckedStep(messages[0]!);
    }
    const request = { executionId, taskId: saved.taskId, actor: "model" as const,
      instructions: act === "continue" ? "Add only other.txt" : "Finish base.txt" };
    const reviewCount = async () => (await readFile(reviewCalls, "utf8").catch(() => ""))
      .split(/\r?\n/).filter(Boolean).length;
    let failedFirstContinue = false;
    const recoverWithContinue = async (controller: BackgroundExecutionController, expectContinueNotice = true, instructionId = "recover") => {
      const notice = messages.at(-1);
      if (followUp) {
        assert.equal(await readFile(join(root, "base.txt"), "utf8"), unchanged ? "base\n" : "first\n",
          "the initial result landed before the follow-up crashed");
        assert.equal(await readFile(join(saved.waveRoot!, "workers", saved.taskId, "base.txt"), "utf8"), "second\n",
          "the interrupted follow-up edit is retained");
        await assert.rejects(readFile(join(root, "other.txt"), "utf8"), /ENOENT/,
          "other.txt is added only by the recovery continuation");
      }
      if (failFirstContinue && !failedFirstContinue) {
        failedFirstContinue = true;
        const current = await record();
        const validEffectiveCwd = current.effectiveCwd;
        current.effectiveCwd = root;
        await writeOperationRecord(current);
        await controller.continueTask({
          ...request,
          instructionId: "recover-fails",
          bundle: createReattachmentBundle(current, saved.waveRoot!),
        });
        await waitFor(() => controller.inspect(executionId).tasks[0]!.state !== "queued"
          && !dispatchInternals(controller).runs.size);
        const failedTaskState = controller.inspect(executionId).tasks[0]!.state;
        assert.ok(failedTaskState === "failed" || failedTaskState === "paused_recoverable",
          `the first Continue stops recoverably, not as a queued task: ${failedTaskState}`);
        const failed = await record();
        assert.equal(failed.state, "paused_recoverable");
        assert.ok(failed.incidents.some((incident) => incident.cause === "interruption" && incident.stage === "application_restart"),
          "the first Continue reconciles the abandoned writer before failing");
        const earlyEvidence = JSON.parse(await readFile(join(saved.waveRoot!, "artifacts", saved.taskId, "observed-tool-evidence.json"), "utf8")) as { reviewEvidenceNotes?: string[] };
        assert.equal(earlyEvidence.reviewEvidenceNotes?.filter((note) => note.includes("Tool observations from the interrupted worker turn may be missing")).length ?? 0, 1,
          "the first Continue saves the gap before reconciliation leaves the active state");
        failed.effectiveCwd = validEffectiveCwd;
        await writeOperationRecord(failed);
        await recoverWithContinue(controller, false, instructionId);
        return;
      }
      const continuationRequest: Parameters<BackgroundExecutionController["continueTask"]>[0] = { ...request, instructionId,
        ...(failFirstContinue ? { bundle: createReattachmentBundle(await record(), saved.waveRoot!) } : {}) };
      if (staleIncident) {
        const current = await record();
        current.incidents.push(createIncident({
          attempt: Math.max(1, current.attempts.length - 1),
          generation: Math.max(0, current.generation - 1),
          cause: "interruption",
          stage: "application_restart",
          message: "An earlier recovery incident retained after a completed turn.",
          retryable: true,
        }));
        await writeOperationRecord(current);
        continuationRequest.bundle = createReattachmentBundle(current, saved.waveRoot!);
      }
      if (reviewRetryCrash) {
        const current = await record();
        assert.equal(current.state, "retrying", "the host died during the reviewer retry");
        assert.equal(current.attempts.at(-1)?.outcome, "completed",
          "the worker turn completed before the reviewer retry");
      }
      const beforeReviews = await reviewCount();
      const continued = await controller.continueTask(continuationRequest);
      assert.equal(continued.tasks[0]!.state, "queued");
      if (manual === "waiting") {
        await waitFor(() => controller.inspect(executionId).tasks[0]!.state === "landing");
        assert.equal((await controller.markClean()).cleared, true);
      }
      await waitFor(() => controller.inspect(executionId).tasks[0]!.state !== "queued"
        && !dispatchInternals(controller).runs.size);
      const settled = controller.inspect(executionId).tasks[0]!;
      assert.equal(settled.state, "landed", settled.error ?? settled.summary);
      assert.equal(await readFile(join(root, "base.txt"), "utf8"), manual ? "first\n" : "second\n");
      assert.equal(await readFile(join(root, "other.txt"), "utf8"), "other\n");
      assert.equal(await reviewCount(), beforeReviews + 1, "the recovered candidate gets a fresh review");
      if (captureReviewEvidence) {
        const prompts = (await readFile(reviewPrompts, "utf8")).trim().split(/\r?\n/).filter(Boolean)
          .map((line) => JSON.parse(line) as string);
        const fresh = prompts.at(-1)!;
        const gap = "Tool observations from the interrupted worker turn may be missing";
        assert.ok(fresh.includes("done-initial"), "the fresh reviewer retains earlier turn history");
        if (midTurn) {
          assert.ok(fresh.includes(gap), "the fresh review discloses observations that may be missing");
          assert.ok(!fresh.includes("done-follow-up"), "the interrupted turn is not invented into the retained history");
          assert.ok(prompts.slice(0, -1).every((prompt) => !prompt.includes(gap)),
            "the gap is not retroactively added to earlier reviewer inputs");
        } else {
          assert.ok(prompts.at(-2)!.includes("done-follow-up"),
            "the interrupted reviewer follows a completed follow-up turn");
          assert.ok(prompts.every((prompt) => !prompt.includes(gap)),
            "a reviewer interruption after a completed turn is not an executor-history gap");
        }
        assert.equal(fresh.split(gap).length - 1, midTurn ? 1 : 0,
          midTurn ? "the gap is disclosed once in the fresh review" : "the fresh review has no gap disclosure");
        const persistedEvidence = JSON.parse(await readFile(join(saved.waveRoot!, "artifacts", saved.taskId, "observed-tool-evidence.json"), "utf8")) as { reviewEvidenceNotes?: string[] };
        assert.equal(persistedEvidence.reviewEvidenceNotes?.filter((note) => note.includes(gap)).length ?? 0, midTurn ? 1 : 0,
          "the durable evidence stores one canonical gap note without duplicate entries");
      }
      const cycle = settled.result?.taskResults[0]?.reviewCycles?.at(-1);
      assert.ok(cycle, "the recovered result has a fresh review cycle");
      assert.equal(cycle!.verdict, "pass");
      const durableResult = JSON.parse(await readFile(join(saved.waveRoot!, "artifacts", saved.taskId, "result.json"), "utf8")) as { evidenceMethod?: string };
      assert.equal(durableResult.evidenceMethod, toolOnly ? "tool-only" : "snapshot");
      const capture = JSON.parse(await readFile(join(saved.waveRoot!, "capture.json"), "utf8"));
      assert.equal(await git(capture.repositoryPath, "show", `${cycle!.candidateCommit}:base.txt`),
        "second", "the fresh review contains the interrupted edit");
      assert.equal(await git(capture.repositoryPath, "show", `${cycle!.candidateCommit}:other.txt`), "other",
        "the fresh review also contains other.txt");
      if (expectContinueNotice) {
        // Continue is attempted before this notice assertion so a baseline with
        // the old recovery route still exercises the real command.
        assert.ok(notice);
        assert.match(notice.content, step, "the recovery notice names a usable step");
        assert.doesNotMatch(notice.content, /do not rely on SubtasksContinue|not SubtasksContinue/,
          "the recovery notice recommends Continue rather than refusing it");
        assertOnlyCheckedStep(notice);
      }
    };
    if (outlived) {
      const early = { executionId, taskId: saved.taskId, actor: "model" as const, mergeAnyhow: false, instructionId: "early" };
      await assert.rejects(first.forceMerge(early), /live( or uncertain)? writer/);
      await setWriter(deadHost);
    }
    if (kind === "execute") {
      assert.equal((await inspectOperation(createReattachmentBundle(await readOperationRecord(join(saved.waveRoot!, "artifacts", saved.taskId, "operation.json")), saved.waveRoot!)))
        .checkpointVerification.status, retry || followUp ? "verified" : "missing");
      if (!retry && !followUp && refuse === undefined) await assert.rejects(first.continueTask({ ...request, instructionId: "strict" }), /Recovery checkpoint is not verified: missing/);
    }
    if (refuse || forgeAccepted) {
      const snapshot = async () => {
        const { state, commands, pendingContinuation, result, bundle } = first.inspect(executionId).tasks[0]!;
        return structuredClone({ state, commands, pendingContinuation, result, bundle, operation: await record(),
          source: await readFile(join(root, "base.txt"), "utf8"),
          retained: await readFile(join(saved.waveRoot!, "workers", saved.taskId, "base.txt"), "utf8") });
      };
      const before = await snapshot();
      const mismatch = /Accepted result (?:ref|identity) does not match/;
      await assert.rejects(first.continueTask({
        ...request, instructionId: "refused", ...(refuse === "in-place" ? { inPlace: true } : {}),
      }), forgeAccepted ? mismatch : /SubtasksForceMerge.*Persisted tool evidence .* is missing/);
      if (forgeAccepted) {
        await assert.rejects(first.forceMerge({ executionId, taskId: saved.taskId, actor: "model",
          mergeAnyhow: false, instructionId: "forged-merge" }), mismatch);
        assert.equal(await readFile(resultPath!, "utf8"), forgedResult);
        await writeFile(resultPath!, originalResult!);
      }
      assert.deepEqual(await snapshot(), before, "refusal leaves task, operation and files unchanged");
      assert.equal(dispatchInternals(first).runs.size, 0);
    }
    await first.detach();

    const second = owner();
    await second.restore(associations);
    await second.deliverRestoreNotices();
    assert.equal(messages.length, 1, "the task is still paused, so nothing is repeated");
    if (act === "replace") {
      const added = await second.add(executionId, [{ title: "replacement", instructions: "Finish base.txt", acceptanceCriteria: ["finished"] }]);
      const replacement = added.tasks.find((task) => task.taskId !== saved.taskId)!.taskId;
      await waitFor(() => second.inspect(executionId, replacement).tasks[0]!.state !== "queued" && !dispatchInternals(second).runs.size);
      const settled = second.inspect(executionId, replacement).tasks[0]!;
      assert.equal(settled.state, "reported", settled.error ?? settled.summary);
      assert.equal(await readFile(join(root, "base.txt"), "utf8"), "unfinished\nfinished\n");
      return;
    }
    if (act === "salvage") {
      if (midTurn) await writeFile(join(root, "base.txt"), "owner\n");
      const landed = await second.forceMerge({ executionId, taskId: saved.taskId, actor: "model", mergeAnyhow: false, instructionId: "salvage" });
      if (midTurn) {
        // Explicit salvage still brings both versions to the owner.
        assert.equal(landed.tasks[0]!.state, "conflicted");
        assert.match(await readFile(join(root, "base.txt"), "utf8"), /<<<<<<< current workspace\nowner\n[\s\S]*=======\nsecond\n>>>>>>>/);
        // Another follow-up starts before the conflict is cleared, edits, and is lost with its host.
        const gated = second.associations();
        await second.detach();
        const group = (await readGroup(groupRoot)).group;
        group.tasks[0]!.state = "running";
        await writeGroupSnapshot(groupRoot, serializeGroupSnapshot(group, new Map()));
        const retained = join(saved.waveRoot!, "workers", saved.taskId);
        await writeFile(join(retained, "base.txt"), "third\n");
        const third = owner();
        await third.restore(gated);
        const before = messages.length;
        await third.deliverRestoreNotices();
        assert.equal(messages.length, before + 1);
        const notice = messages.at(-1)!;
        assert.match(notice.content, /copy any newer edits you need from .* Then resolve the conflict markers, verify the workspace and call SubtasksMarkClean/);
        assert.ok(notice.content.includes(JSON.stringify(retained).slice(1, -1)), "the notice names the folder");
        assertOnlyCheckedStep(notice);
        await writeFile(join(root, "base.txt"), await readFile(join(retained, "base.txt"), "utf8"));
        assert.equal((await third.markClean()).cleared, true);
        assert.equal(third.inspect(executionId).tasks[0]!.state, "landed", "clearing the conflict settles the task, so its folder may go");
        assert.equal(await readFile(join(root, "base.txt"), "utf8"), "third\n");
        return;
      }
      assert.equal(landed.tasks[0]!.state, "landed");
      assert.equal(await readFile(join(root, "base.txt"), "utf8"), followUp ? "second\n" : "unfinished\n", "the interrupted edit landed");
      return;
    }
    if (act === "continue") {
      if (manual) {
        assert.equal(await readFile(join(root, "base.txt"), "utf8"), "first\n");
        if (manual === "untrack") {
          assert.match(messages[0]!.content, step);
          assert.equal(await readFile(join(saved.waveRoot!, "workers", saved.taskId, "base.txt"), "utf8"), "base\n");
          const merged = await second.forceMerge({ executionId, taskId: saved.taskId, actor: "model",
            mergeAnyhow: false, instructionId: "force-untrack" });
          assert.equal(merged.tasks[0]!.state, "landed");
          assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "base.txt\n");
          await assert.rejects(readFile(join(root, "base.txt")), { code: "ENOENT" });
          return;
        }
        if (manual === "ignored") {
          assert.match(messages[0]!.content, step);
          if (midTurn) assert.equal(await readFile(join(root, "out.log"), "utf8"), "tracked\n");
          const merged = await second.forceMerge({ executionId, taskId: saved.taskId, actor: "model",
            mergeAnyhow: false, instructionId: "force-ignored" });
          assert.equal(merged.tasks[0]!.state, "landed");
          assert.equal(await readFile(join(root, "base.txt"), "utf8"), "second\n");
          assert.equal(await readFile(join(root, "out.log"), "utf8"), "tracked\n");
          return;
        }
        if (manual === "revert" || manual === "delete") {
          assert.match(messages[0]!.content, step);
          assert.equal(await readFile(join(root, "new.txt"), "utf8"), "new\n");
          const merged = await second.forceMerge({ executionId, taskId: saved.taskId, actor: "model",
            mergeAnyhow: false, instructionId: "force-revert" });
          assert.equal(merged.tasks[0]!.state, "landed");
          if (manual === "revert") assert.equal(await readFile(join(root, "more.txt"), "utf8"), "more\n");
          await assert.rejects(readFile(join(root, "new.txt")), { code: "ENOENT" });
          assert.equal(await readFile(join(root, "base.txt"), "utf8"), manual === "delete" ? "first\n" : "base\n");
          return;
        }
        if (manual !== "clean") await writeFile(join(root, "base.txt"), "owner\n");
        const merged = await second.forceMerge({ executionId, taskId: saved.taskId, actor: "model",
          mergeAnyhow: false, instructionId: "force-follow-up" });
        assert.equal(merged.tasks[0]!.state, manual === "clean" ? "landed" : "conflicted");
        if (manual === "clean") assert.equal(await readFile(join(root, "base.txt"), "utf8"), "second\n");
        await writeFile(join(root, "base.txt"), "first\n");
        if (manual === "waiting") {
          await recoverWithContinue(second, false);
          return;
        }
        if (manual === "conflict") assert.equal((await second.markClean()).cleared, true);
        const resumed = second.associations();
        await second.detach();
        const third = owner();
        await third.restore(resumed);
        await recoverWithContinue(third, false);
        return;
      }
      await recoverWithContinue(second, !forgeAccepted && !outlived);
      return;
    }
    await second.continueTask({ ...request, instructionId: "in-place", inPlace: true });
    await waitFor(() => second.inspect(executionId).tasks[0]!.state !== "queued" && !dispatchInternals(second).runs.size);
    const settled = second.inspect(executionId).tasks[0]!;
    assert.equal(settled.state, "landed", settled.error ?? settled.summary);
    assert.equal(await readFile(join(root, "base.txt"), "utf8"), "unfinished\nfinished\n", "the interrupted edit was kept");
  } finally {
    for (const controller of controllers) { await controller.shutdown().catch(() => undefined); await controller.detach().catch(() => undefined); }
    for (const path of owned) await rm(path, { recursive: true, force: true });
  }
}

test("a crash in the first turn with evidence fallback On refuses in-place continuation, then salvages the interrupted edit", () =>
  crashInterrupted({ step: salvageStep, act: "salvage", refuse: "in-place" }));

test("a crash in the first turn with evidence fallback Off names in-place continuation, which finishes the work", () => crashInterrupted({
  fallback: false, act: "in-place",
  step: /no saved checkpoint can be used, but the worker's files remain\. Use SubtasksInspect to review them, then SubtasksContinue with inPlace: true/,
}));

test("a crash in a first turn that switched branches names salvage, which lands the interrupted edit", () =>
  crashInterrupted({ fallback: false, attached: true, step: salvageStep, act: "salvage" }));

test("a crash in the first turn after a retry refuses strict continuation, then salvages", () =>
  crashInterrupted({ retry: true, step: salvageStep, act: "salvage", refuse: "strict" }));

test("a crash in the first turn of an in-place task names a replacement, which finishes the work", () => crashInterrupted({
  kind: "inplace", act: "replace",
  step: /the worker cannot be resumed, but its writes remain in the workspace\. Confirm that no worker is still writing and check them there, then start a replacement with SubtasksAdd/,
}));

test("a crash between accepting and landing a follow-up preserves both edits on Continue", () =>
  crashInterrupted({ followUp: true, afterAcceptance: true, act: "continue",
    step: /SubtasksForceMerge to land it without running the worker again/ }));

test("ForceMerge after a crash before landing applies a deletion and a revert to captured content", () =>
  crashInterrupted({ followUp: true, afterAcceptance: true, manual: "revert", act: "continue",
    step: /SubtasksForceMerge to land it without running the worker again/ }));

test("ForceMerge after a mid-turn crash applies a deletion and a revert to captured content", () =>
  crashInterrupted({ followUp: true, midTurn: true, outlived: true, manual: "revert", act: "continue", step: outlivedStep }));

test("ForceMerge after a mid-turn crash does not skip a deletion alone", () =>
  crashInterrupted({ followUp: true, midTurn: true, outlived: true, manual: "delete", act: "continue", step: outlivedStep }));

test("ForceMerge keeps a checkpoint file ignored during an interrupted follow-up", () =>
  crashInterrupted({ followUp: true, midTurn: true, outlived: true, manual: "ignored", act: "continue", step: outlivedStep }));

test("ForceMerge lands a force-added ignored file from an accepted follow-up", () =>
  crashInterrupted({ followUp: true, afterAcceptance: true, manual: "ignored", act: "continue", step: /SubtasksForceMerge/ }));

test("ForceMerge respects an ignored index deletion after a mid-turn crash", () =>
  crashInterrupted({ followUp: true, midTurn: true, outlived: true, manual: "untrack", act: "continue", step: outlivedStep }));

test("ForceMerge respects an ignored index deletion after a review crash", () =>
  crashInterrupted({ followUp: true, manual: "untrack", act: "continue", step: /SubtasksContinue/ }));

test("ForceMerge respects an ignored index deletion after an acceptance crash", () =>
  crashInterrupted({ followUp: true, afterAcceptance: true, manual: "untrack", act: "continue", step: /SubtasksForceMerge/ }));

test("Continue respects an owner edit after ForceMerge lands an accepted follow-up", () =>
  crashInterrupted({ followUp: true, afterAcceptance: true, manual: "clean", act: "continue", step: /SubtasksForceMerge/ }));

test("Continue respects the conflict resolution after MarkClean settles a follow-up", () =>
  crashInterrupted({ followUp: true, afterAcceptance: true, manual: "conflict", act: "continue", step: /SubtasksForceMerge/ }));

test("Continue waiting for MarkClean respects the resolution made after dispatch", () =>
  crashInterrupted({ followUp: true, afterAcceptance: true, manual: "waiting", act: "continue", step: /SubtasksForceMerge/ }));

test("a crash mid-follow-up names Continue and lands second plus other.txt after a fresh review", async () => {
  for (const toolOnly of [false, true]) {
    await crashInterrupted({ followUp: true, midTurn: true, act: "continue", captureReviewEvidence: true, toolOnly,
      step: /SubtasksContinue to resume from it|SubtasksContinue, which recovers/ });
    await crashInterrupted({ followUp: true, midTurn: true, failFirstContinue: true, act: "continue", captureReviewEvidence: true, toolOnly,
      step: /SubtasksContinue to resume from it|SubtasksContinue, which recovers/ });
  }
});

test("a crash that a follow-up worker outlives says to wait, then names salvage, which keeps the edit", () => crashInterrupted({
  followUp: true, midTurn: true, outlived: true, act: "salvage",
  step: outlivedStep,
}));

test("a crash that a first-turn worker outlives says to wait, then names salvage, which lands the edit", () =>
  crashInterrupted({ outlived: true, act: "salvage", step: outlivedStep }));

test("a crash that a worker outlives during a reviewed follow-up also names the folder that holds the edit", () =>
  crashInterrupted({ followUp: true, outlived: true, act: "continue", step: outlivedStep }));

test("a crash while a follow-up to no-changes work is reviewed names Continue and recovers", () =>
  crashInterrupted({ followUp: true, unchanged: true, act: "continue",
    step: /SubtasksContinue to resume from it|SubtasksContinue, which recovers/ }));

test("a crash while a follow-up is reviewed names Continue and runs a fresh review without skipping second", async () => {
  for (const toolOnly of [false, true]) {
    await crashInterrupted({
      followUp: true, act: "continue", captureReviewEvidence: true, staleIncident: true, toolOnly,
      step: /SubtasksContinue to resume from it|SubtasksContinue, which recovers/,
    });
    await crashInterrupted({
      followUp: true, act: "continue", captureReviewEvidence: true, reviewRetryCrash: true, toolOnly,
      step: /SubtasksContinue to resume from it|SubtasksContinue, which recovers/,
    });
  }
});

test("a forged older acceptance refuses Continue and ForceMerge before mutation, then recovers", () => crashInterrupted({
  followUp: true, act: "continue", forgeAccepted: true,
  step: /SubtasksContinue to resume from it|SubtasksContinue, which recovers/,
}));

test("a legacy operation adopted by restore is reported once, and one adopted by Continue is not", async () => {
  const f = await fixture();
  const messages: SubtaskEventMessage[] = [];
  const owner = () => new BackgroundExecutionController({
    pi: { sendMessage: (message: SubtaskEventMessage) => { messages.push(message); } },
    config: { ...f.config, execution: { ...f.config.execution!, maxWorkers: 0 } }, state: createState(), cwd: () => f.root,
  });
  const controllers = [owner(), owner(), owner()];
  const [first, second, direct] = controllers as [BackgroundExecutionController, BackgroundExecutionController, BackgroundExecutionController];
  const adoptedRoots = new Set<string>();
  try {
    await f.controller.detach();
    await first.restore({ waveRoots: [], bundles: [f.bundle], groupRoots: [] });
    for (const group of internals(first).groups.values()) adoptedRoots.add(group.root);
    await first.deliverRestoreNotices();
    assert.equal(messages.length, 1);
    assert.match(messages[0]!.content, /Restore recovered this task from its saved operation and paused it for your decision\. Next: use SubtasksInspect to check the accepted checkpoint, then SubtasksForceMerge/);
    const associations = first.associations();
    await first.detach();
    await second.restore(associations);
    await second.deliverRestoreNotices();
    assert.equal(messages.length, 1);
    await second.detach();

    await direct.restore({ waveRoots: [], bundles: [], groupRoots: [] });
    await direct.continueTask({ bundle: f.bundle, actor: "model", instructionId: "adopt", instructions: "Finish" });
    for (const group of internals(direct).groups.values()) adoptedRoots.add(group.root);
    await direct.deliverRestoreNotices();
    assert.equal(messages.length, 1, "the caller of Continue already has its result");
  } finally {
    for (const controller of controllers) await controller.detach().catch(() => undefined);
    for (const path of adoptedRoots) await rm(path, { recursive: true, force: true });
    await f.cleanup();
  }
});

test("a strict continuation with missing task metadata keeps its command across repeated restores", async () => {
  const f = await fixture();
  try {
    // A valid operation record and a verifying checkpoint, but the durable task
    // metadata the continuation runs from is gone.
    const group = await seedFailedCriticalContinuation(f, "queued");
    const artifacts = join(f.bundle.waveRoot, "artifacts", f.taskId);
    const record = await readOperationRecord(join(artifacts, "operation.json"));
    record.state = "paused_recoverable";
    await writeOperationRecord(record);
    const taskMetadataPath = join(artifacts, "task.json");
    const taskMetadata = await readFile(taskMetadataPath);
    await rm(taskMetadataPath);
    const inspection = await inspectOperation(f.bundle);
    assert.equal(inspection.checkpointVerification.status, "verified",
      "the checkpoint really does verify: only the task metadata is missing");
    const associations = f.controller.associations();
    await f.controller.detach();
    const manifestPath = join(associations.groupRoots![0]!, "execution.json");
    for (const restart of [1, 2]) {
      const restored = f.newController();
      const result = await restored.restore(associations);
      assert.equal(result.recovery.complete, false, `restart ${restart} still cannot verify task metadata`);
      assert.ok(result.recovery.reasons.some((reason) => /task\.json/.test(reason.detail)),
        `the shared result names the unreadable task metadata, got ${JSON.stringify(result.recovery.reasons)}`);
      const before = assertUnverifiedRestart(restored, group, f);
      const saved = await readFile(manifestPath, "utf8");
      assert.equal((await readGroup(group.root)).group.tasks[0]!.restoreRecoveryUnverified, true);
      for (const bundle of [undefined, inspection.bundle]) {
        await assert.rejects(restored.continueTask({
          executionId: group.executionId, taskId: f.taskId, actor: "model", bundle,
          instructionId: "manual-retry-without-metadata", instructions: "Try the same work again",
        }), /durable task\.json metadata/);
        const after = assertUnverifiedRestart(restored, group, f);
        assert.deepEqual(after.commands, before.commands);
        assert.deepEqual(after.pendingContinuation, before.pendingContinuation);
        assert.equal(await readFile(manifestPath, "utf8"), saved, "refused admission does not save partial recovery");
      }
      assert.equal(dispatchInternals(restored).runs.size, 0, "the dispatcher never consumes a continuation that cannot run");
      await restored.detach();
    }

    await writeFile(taskMetadataPath, taskMetadata);
    const repaired = f.newController();
    assert.equal((await repaired.restore(associations)).recovery.complete, true);
    assert.equal((await readGroup(group.root)).group.tasks[0]!.restoreRecoveryUnverified, undefined,
      "the durable hold clears once the same recovery material verifies");
    const verified = repaired.inspect(group.executionId, f.taskId).tasks[0]!;
    assert.equal(verified.state, "paused_recoverable", "a previously refused task does not auto-run after repair");
    assert.equal(verified.pendingContinuation?.instructionId, "seeded-continue");
  } finally { await f.cleanup(); }
});

test("a queued legacy operation without durable writer ownership keeps its continuation command", async () => {
  const f = await fixture();
  try {
    // An active legacy record with no durable writer lease: its checkpoint
    // verifies, so only the shared operation-state refusal can stop it.
    const group = await seedFailedCriticalContinuation(f, "queued");
    const op = await readOperationRecord(join(f.bundle.waveRoot, "artifacts", f.taskId, "operation.json"));
    op.state = "running";
    delete op.owner;
    await writeOperationRecord(op);
    assert.equal((await inspectOperation(f.bundle)).checkpointVerification.status, "verified",
      "the checkpoint really does verify: the refusal is about the missing writer lease");
    const associations = f.controller.associations();
    await f.controller.detach();
    const restored = f.newController();
    const result = await restored.restore(associations);

    assert.equal(result.recovery.complete, false,
      "an unrecorded writer may still own the worktree, whatever the checkpoint proves");
    assert.match(
      result.recovery.reasons.map((reason) => reason.detail).join("\n"),
      /predates durable writer ownership/,
      "the shared result carries the canonical operation's own refusal",
    );
    assertUnverifiedRestart(restored, group, f);
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(dispatchInternals(restored).runs.size, 0, "the dispatcher never clears the pending instruction");
  } finally { await f.cleanup(); }
});
