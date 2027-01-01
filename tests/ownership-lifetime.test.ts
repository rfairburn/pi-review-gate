/**
 * Recovery command ownership (src/execution/recovery-commands.ts): a manual
 * ForceMerge or MarkClean from its admission until its evidence is settled.
 *
 * `RecoveryCommands` runs here with the real conflict-gate store, the real
 * source-mutation coordinator, the real parent-checkpoint ledger, and real
 * captured waves. Only the controller is replaced: {@linkcode Owner} keeps an
 * epoch, the attached groups, and the one set of owner commits, and detaches in
 * the controller's order.
 *
 * Covered: every way to cancel a merge in every phase it can be in, detach
 * during source preparation, a later owner's same-id merge, clearance order and
 * refusals, the evidence of each landing source, failed bookkeeping, held
 * same-root gates, and the gate changes a restore reads during its drain.
 * Hooks and lease waits are the only barriers; no case depends on timing. The
 * controller's own wiring is covered by the background-controller tests.
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { normalizeConfig } from "../src/config";
import type { BackgroundFaultHooks, BackgroundInspection } from "../src/execution/background-controller";
import type { BackgroundExecutionGroup } from "../src/execution/background-group-store";
import { ConflictGateStore, conflictGatePrompt, type ConflictGate } from "../src/execution/conflict-gate-store";
import { EFFECT_GUARD_FORCE_MERGE_REVOKED, EFFECT_GUARD_MARK_CLEAN_REVOKED, type ControllerEffectGuard } from "../src/execution/effect-guard";
import { createOperationRecord, createReattachmentBundle, writeOperationRecord, type ReattachmentBundle } from "../src/execution/operation-record";
import { ParentCheckpointLedger } from "../src/execution/parent-checkpoint-ledger";
import { RecoveryCommands, type RecoveryOwner, type RecoveryRecords } from "../src/execution/recovery-commands";
import { sourceMutationCoordinator } from "../src/execution/source-mutation-lease";
import { newTask, taskTiming, transitionTaskState, type BackgroundTaskRecord } from "../src/execution/task-state";
import { normalizeCandidate } from "../src/execution/wave-commits";
import type { WaveManifest } from "../src/execution/wave-controller";
import { acquireWaveOwner, releaseWaveOwner } from "../src/execution/wave-owner";
import { captureWaveBase } from "../src/execution/wave-repository";
import { createWorkerWorktree } from "../src/execution/wave-worktrees";
import { createState } from "../src/state";
import { createCommittedRepository } from "./helpers/repository-copies";

// Every fixture tree lives under one short private directory. The prefix counts
// against the Windows path limit of the deepest Git ref lock inside a wave.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ol-")));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const TASK = "task-a";
const CANCELLED_SUMMARY = "Force-merge was cancelled while waiting for source workspace access; no checkpoint landed and the main workspace is unchanged.";
const OWNER_CHANGED = "Force-merge cancelled: the owning session changed while the merge waited for source workspace access; no checkpoint landed and the main workspace is unchanged.";

interface Barrier {
  readonly arrived: Promise<void>;
  hold(): Promise<void>;
  release(): void;
}

function barrier(): Barrier {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((done) => { arrive = done; });
  const released = new Promise<void>((done) => { release = done; });
  return { arrived, release, hold: () => { arrive(); return released; } };
}

/** The barrier was reached. An operation that settles first fails the test with its own error. */
async function reached(point: Barrier, operation: Promise<unknown>): Promise<void> {
  await Promise.race([point.arrived, operation.then(() => assert.fail("the operation settled before the barrier"))]);
}

/** The controller's part of the contract: the epoch, attachments, and owner commits. */
class Owner implements RecoveryOwner {
  readonly groups = new Map<string, BackgroundExecutionGroup>();
  readonly commits = new Set<Promise<unknown>>();
  readonly changes: Array<{ at: "admitted" | "settled"; merging: boolean }> = [];
  stopping = false;
  private current_ = 1;
  private detaching = 0;

  constructor(private readonly gates: ConflictGateStore, private readonly saves: Set<Promise<unknown>>, private readonly recovery: () => RecoveryCommands) {}

  epoch = (): number => this.current_;
  current = (epoch: number): boolean => this.detaching === 0 && this.current_ === epoch;
  inTransition = (): boolean => this.detaching > 0;
  shuttingDown = (): boolean => this.stopping;
  attached = (group: BackgroundExecutionGroup): boolean => this.groups.get(group.executionId) === group;

  commit = <T>(operation: Promise<T>): Promise<T> => {
    const settled = operation.then(() => undefined, () => undefined);
    this.commits.add(settled);
    void settled.then(() => this.commits.delete(settled));
    return operation;
  };

  mergeChanged = (task: BackgroundTaskRecord, at: "admitted" | "settled"): void => {
    this.changes.push({ at, merging: this.recovery().isMerging(task.taskId) });
  };

  async detach(beforeClear?: () => void): Promise<void> {
    this.detaching += 1;
    this.current_ += 1;
    this.recovery().fenceOwner();
    while (this.commits.size > 0) await Promise.allSettled([...this.commits]);
    while (this.saves.size > 0) await Promise.allSettled([...this.saves]);
    beforeClear?.();
    this.groups.clear();
    this.recovery().forgetOwner();
    this.gates.clear();
    this.detaching -= 1;
  }
}

/** One RecoveryCommands with the collaborators a controller would give it. */
function harness(options: { faults?: BackgroundFaultHooks } = {}) {
  const gates = new ConflictGateStore();
  const config = normalizeConfig({ enabled: true, review: { activeReviewers: [] } });
  const state = createState();
  const faults: BackgroundFaultHooks = options.faults ?? {};
  const pendingSaves = new Set<Promise<unknown>>();
  const log = {
    saves: [] as string[],
    published: 0,
    wakes: [] as Array<{ kind: string; content: string }>,
    suppressed: 0,
    activity: [] as string[],
    tolerated: [] as string[],
  };
  let recovery: RecoveryCommands;
  const owner = new Owner(gates, pendingSaves, () => recovery);
  /** Replaceable per test: what the controller does at each of these steps. */
  const on = {
    recoverAssociation: async (): Promise<void> => undefined,
    save: async (_task: BackgroundTaskRecord): Promise<void> => undefined,
    publish: async (): Promise<void> => undefined,
    wake: async (): Promise<void> => undefined,
  };
  const records: RecoveryRecords = {
    find: (executionId, taskId) => {
      const group = owner.groups.get(executionId);
      const task = group?.tasks.find((candidate) => candidate.taskId === taskId);
      return group && task ? { group, task } : undefined;
    },
    recoverAssociation: async (_group, _task, beforeUpdate) => {
      await on.recoverAssociation();
      beforeUpdate();
    },
    save: async (group) => {
      if (!owner.attached(group)) throw new Error("detached group saved");
      const task = group.tasks[0]!;
      log.saves.push(`${task.state}:${task.commands.at(-1)?.status ?? "none"}`);
      const saving = on.save(task);
      const settled = saving.then(() => undefined, () => undefined);
      pendingSaves.add(settled);
      void settled.then(() => pendingSaves.delete(settled));
      await saving;
      return { revision: 1, updatedAt: group.updatedAt, peakConcurrency: 1, integritySha256: "" };
    },
    publishAssociations: async () => { log.published += 1; await on.publish(); },
    inspect: (group, task) => inspection(group, task),
    completionAggregate: () => "group aggregate",
  };
  recovery = new RecoveryCommands({
    gates, owner, records,
    ledger: new ParentCheckpointLedger({
      config: () => config,
      state: () => state,
      cwd: () => scratch,
      associationsSnapshot: () => ({ waveRoots: [], bundles: [], groupRoots: [] }),
      addActivityContext: (_context, _phase, message) => { log.activity.push(message); },
      faults: () => faults,
    }),
    wakes: {
      wake: async (_task, kind, content) => { log.wakes.push({ kind, content }); await on.wake(); },
      suppressWake: () => { log.suppressed += 1; },
    },
    activity: { add: (_task, _phase, message) => { log.activity.push(message); } },
    bookkeeping: {
      tolerate: async (_task, step, run, outcome, onFailure) => {
        try {
          await run();
        } catch (error) {
          onFailure?.(step, error);
          log.tolerated.push(`${outcome}:${step}`);
        }
      },
    },
    indicator: { update: () => undefined },
    live: { config: () => config, parentState: () => state, faults: () => faults },
  });
  const merge = (group: BackgroundExecutionGroup, instructionId: string, actor: "user" | "model" = "user", guard?: ControllerEffectGuard) => {
    const merging = recovery.forceMerge({ group, task: group.tasks[0]!, epoch: owner.epoch() }, { instructionId, actor }, guard);
    merging.catch(() => undefined);
    return merging;
  };
  return { recovery, gates, owner, on, log, faults, merge };
}

function inspection(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): BackgroundInspection {
  return {
    executionId: group.executionId, kind: group.kind, revision: group.revision, root: group.root, cwd: group.cwd,
    createdAt: group.createdAt, updatedAt: group.updatedAt, peakConcurrency: 1, activeCount: 0, historicalCount: 1, archivedCount: 0,
    scheduling: {
      configuredWorkerLimit: 1, configuredPoolCapacity: 1, activeWorkers: 0, activePoolLeases: 0, availableWorkerSlots: 1,
      availablePoolSlots: 1, estimatedImmediatelyAvailableSlots: 1, dispatchPending: 0, dispatchAssigned: 0, globallyDispatchPending: 0,
    },
    tasks: [{ ...task, timing: taskTiming(task) }],
  };
}

/** A fresh attachment of one stopped task, as a controller would hand it over. */
function attach(
  owner: Owner, cwd: string,
  options: { executionId?: string; taskId?: string; wave?: Wave; conflicted?: boolean } = {},
): { group: BackgroundExecutionGroup; task: BackgroundTaskRecord } {
  const task = newTask({ title: "recover", instructions: "work", acceptanceCriteria: ["done"] });
  task.taskId = options.taskId ?? TASK;
  const waveRoot = options.wave?.bundle.waveRoot ?? join(cwd, "wave-unread");
  task.waveRoot = waveRoot;
  task.bundle = options.wave?.bundle
    ?? { version: 1, operationId: `w/${task.taskId}`, waveId: "w", taskId: task.taskId, waveRoot, expectedRevision: 0 };
  transitionTaskState(task, options.conflicted ? "conflicted" : "interrupted");
  const now = new Date().toISOString();
  const group: BackgroundExecutionGroup = {
    version: 3, revision: 1, integritySha256: "", executionId: options.executionId ?? "exec-a", kind: "execute",
    root: cwd, cwd, createdAt: now, updatedAt: now, tasks: [task],
  };
  owner.groups.set(group.executionId, group);
  return { group, task };
}

interface Wave {
  readonly source: string;
  readonly bundle: ReattachmentBundle;
  readonly checkpointCommit?: string;
}

/**
 * A captured wave whose worker changed shared.txt and added added.txt, then
 * stopped. `later` is work the worker did after its checkpoint.
 */
async function stoppedWave(name: string, options: { checkpoint: boolean; later?: boolean; state?: "failed_critical" | "paused_recoverable" }): Promise<Wave> {
  const source = await mkdtemp(join(scratch, "s-"));
  await createCommittedRepository(source, {
    // The landing assertions compare exact bytes, independent of Git's checkout defaults.
    ".gitattributes": "*.txt text eol=lf\n",
    "shared.txt": "base\n",
  });
  const capture = await captureWaveBase({
    cwd: source, maxSnapshotBytes: 1_000_000, waveId: `w-${name}`, artifactDir: await mkdtemp(join(scratch, "a-")),
  });
  const { worktreeRoot } = await createWorkerWorktree(capture, TASK);
  await writeFile(join(worktreeRoot, "shared.txt"), "worker\n", "utf8");
  await writeFile(join(worktreeRoot, "added.txt"), "added\n", "utf8");
  const artifactDir = join(capture.waveRoot, "artifacts", TASK);
  await mkdir(artifactDir, { recursive: true });
  const operation = createOperationRecord({
    waveId: capture.waveId, taskId: TASK, title: "recover", worktreeRoot, effectiveCwd: worktreeRoot, artifactDir, retryBudget: 0,
  });
  operation.state = options.state ?? "paused_recoverable";
  if (options.checkpoint) {
    const candidate = await normalizeCandidate(capture, worktreeRoot, TASK, "recover");
    operation.checkpoint = {
      checkpointId: `${capture.waveId}/${TASK}`, commitSha: candidate.commitSha, treeSha: candidate.treeSha, ref: candidate.candidateRef,
      differsFromBase: candidate.differsFromBase, createdAt: new Date().toISOString(), verified: true, changedPaths: ["added.txt", "shared.txt"],
    };
  }
  if (options.later) await writeFile(join(worktreeRoot, "later.txt"), "later\n", "utf8");
  await writeOperationRecord(operation);
  const manifest: WaveManifest = {
    version: 1, revision: 1, waveId: capture.waveId, phase: "aborted", baseCommit: capture.baseCommit, baseRef: capture.baseRef,
    repositoryPath: capture.repositoryPath, sourceType: "git", sourceRoot: capture.discovery.captureRoot,
    updatedAt: new Date().toISOString(), includesUntracked: true, excludesIgnored: true, snapshotPolicy: "", totalBytes: 0, tasks: [],
  };
  await writeFile(join(capture.waveRoot, "wave-manifest.json"), JSON.stringify(manifest), "utf8");
  await releaseWaveOwner(capture.waveRoot, await acquireWaveOwner(capture.waveRoot, capture.waveId));
  return { source, bundle: createReattachmentBundle(operation, capture.waveRoot), checkpointCommit: operation.checkpoint?.commitSha };
}

const read = (root: string, file: string) => readFile(join(root, file), "utf8").catch(() => undefined);
const leaseIsFree = async (root: string) => { (await sourceMutationCoordinator.acquire(root, AbortSignal.timeout(5_000)))(); };

function gateOn(sourceRoot: string, executionId: string, taskId: string): ConflictGate {
  return {
    executionId, taskId, sourceRoot, paths: ["shared.txt"], activatedAt: "2026-01-01T00:00:00.000Z",
    manifestPath: join(sourceRoot, `${executionId}.json`), reason: `private detail of ${taskId}`,
  };
}

/** A workspace with one conflicted file, and a harness whose owner has that conflict's gate installed. */
async function gatedWorkspace(content = "resolved\n") {
  const root = await mkdtemp(join(scratch, "g-"));
  await writeFile(join(root, "shared.txt"), content, "utf8");
  const h = harness();
  const { group, task } = attach(h.owner, root, { conflicted: true });
  const gate = gateOn(root, group.executionId, task.taskId);
  h.gates.install(gate);
  return { ...h, root, group, task, gate };
}

type Phase = "admitted" | "recorded" | "waiting" | "crossed";
type Trigger = "interrupt" | "shutdown" | "detach" | "guard";

test("a force-merge cancelled before it crosses changes nothing, and one that crossed settles, for every trigger in every phase", async (t) => {
  const unlanded = await stoppedWave("cancel", { checkpoint: true });
  const reason: Record<Trigger, string> = {
    interrupt: "stop requested", shutdown: "application is exiting", detach: OWNER_CHANGED, guard: EFFECT_GUARD_FORCE_MERGE_REVOKED,
  };
  const phases: Phase[] = ["admitted", "recorded", "waiting", "crossed"];
  const triggers: Trigger[] = ["interrupt", "shutdown", "detach", "guard"];
  for (const phase of phases) for (const trigger of triggers) await t.test(`${trigger} while ${phase}`, async () => {
    // Nothing lands before the crossing, so those cases share one wave.
    const wave = phase === "crossed" ? await stoppedWave(`crossed-${trigger}`, { checkpoint: true }) : unlanded;
    const h = harness();
    const { recovery, owner, on, log } = h;
    const { group, task } = attach(owner, wave.source, { wave });
    const point = barrier();
    let releaseLease: (() => void) | undefined;
    if (phase === "admitted") on.recoverAssociation = () => point.hold();
    if (phase === "recorded") on.save = (saved) => saved.commands.at(-1)?.status === "queued" && log.saves.length === 1 ? point.hold() : Promise.resolve();
    if (phase === "crossed") on.save = (saved) => saved.state === "waiting_to_land" ? point.hold() : Promise.resolve();
    if (phase === "waiting") {
      releaseLease = await sourceMutationCoordinator.acquire(wave.source);
      h.faults.forceMergeBeforeLease = () => { void point.hold(); };
    }
    // Keeps the attachment alive until the cancelled merge itself has settled.
    const finalized = barrier();
    if (phase === "waiting" && trigger === "detach") on.save = (saved) => saved.commands.at(-1)?.status === "failed" ? finalized.hold() : Promise.resolve();
    const caller = new AbortController();
    let current = true;
    const guard = trigger === "guard" ? { isCurrent: () => current, signal: caller.signal } : undefined;
    try {
      const merging = h.merge(group, "merge-1", "user", guard);
      assert.deepEqual(recovery.mergingTaskIds(), [TASK], "registered in the calling turn");
      await reached(point, merging);
      // The hook runs just before the lease request; a full turn puts the merge in its queue.
      if (phase === "waiting") await nextTurn();
      assert.equal(recovery.crossedGateChanges().length, phase === "crossed" ? 1 : 0);

      const fail = (error: unknown): never => { throw error; };
      let reach: ReturnType<RecoveryCommands["cancelWaiting"]>;
      let detached: Promise<void> | undefined;
      let cleared = false;
      if (trigger === "interrupt") reach = recovery.cancelWaiting(TASK, new Error(reason.interrupt));
      if (trigger === "shutdown") recovery.cancelAll(new Error(reason.shutdown), fail);
      if (trigger === "detach") {
        detached = owner.detach().then(() => { cleared = true; });
        // The transition finalizes a recorded command itself, in its own turn.
        assert.deepEqual(task.commands.map((command) => [command.status, command.error]),
          phase === "admitted" ? [] : phase === "crossed" ? [["delivered", undefined]] : [["failed", OWNER_CHANGED]]);
      }
      if (trigger === "guard") { current = false; caller.abort(); }

      if (phase === "crossed") {
        assert.equal(reach, undefined, "a crossed merge is not an interrupt's to cancel");
        await nextTurn();
        assert.equal(cleared, false, "a detach waits for it");
        point.release();
        await merging;
        await detached;
        assert.equal(task.state, "landed");
        assert.equal(task.commands[0]?.status, "acknowledged");
        assert.equal(await read(wave.source, "added.txt"), "added\n");
        assert.equal(await read(wave.source, "shared.txt"), "worker\n");
        assert.deepEqual(log.saves, ["interrupted:queued", "waiting_to_land:delivered", "landed:acknowledged", "landed:acknowledged"]);
      } else {
        point.release();
        await assert.rejects(merging, { message: reason[trigger] });
        finalized.release();
        await detached;
        if (trigger === "interrupt") assert.equal(await reach, "cancelled");
        assert.equal(task.state, "interrupted", "the earlier state is kept");
        assert.equal(await read(wave.source, "added.txt"), undefined, "nothing landed");
        assert.equal(await read(wave.source, "shared.txt"), "base\n");
        if (phase === "admitted") {
          assert.deepEqual([task.commands.length, log.saves.length, task.summary], [0, 0, undefined], "nothing was recorded");
        } else {
          assert.deepEqual(task.commands.map((command) => [command.status, command.error]), [["failed", reason[trigger]]]);
          assert.deepEqual(log.saves, ["interrupted:queued", "interrupted:failed"], "recorded, then finalized exactly once");
          // A revoked caller is refused at the next preparation, before it waits for anything.
          assert.equal(task.summary, phase === "recorded" && trigger === "guard" ? undefined : CANCELLED_SUMMARY);
        }
      }
      assert.deepEqual(owner.changes, [
        { at: "admitted", merging: true }, { at: "settled", merging: false },
      ], "the census reads a registered merge, then a removed one");
      assert.equal(recovery.isMerging(TASK), false);
      releaseLease?.();
      await leaseIsFree(wave.source);
    } finally {
      point.release();
      finalized.release();
      releaseLease?.();
    }
  });
});

test("settled() waits for every registered merge, and a request made during an owner transition is registered already cancelled", async () => {
  const root = await mkdtemp(join(scratch, "t-"));
  const h = harness();
  const { group, task } = attach(h.owner, root);
  const point = barrier();
  h.on.recoverAssociation = () => point.hold();
  const drain = barrier();
  void h.owner.commit(drain.hold());
  const detached = h.owner.detach();
  const merging = h.merge(group, "during-detach");
  assert.equal(h.recovery.isMerging(TASK), true, "admitted work stays visible to the census");
  let settled = false;
  const waiting = h.recovery.settled().then(() => { settled = true; });
  await nextTurn();
  assert.equal(settled, false);
  point.release();
  await assert.rejects(merging, /^Error: Force-merge refused: the owning session is changing/);
  await waiting;
  assert.equal(task.commands.length, 0);
  drain.release();
  await detached;
});

test("a detach during source preparation drains it, and a later owner's merge of the same task id survives the old one's removal", async () => {
  const wave = await stoppedWave("prepare", { checkpoint: true });
  const prepared = barrier();
  const h = harness({ faults: { forceMergeSourcePrepared: () => prepared.hold() } });
  const { group, task } = attach(h.owner, wave.source, { wave });
  const merging = h.merge(group, "old-owner");
  await reached(prepared, merging);
  assert.equal(h.owner.commits.size, 1, "preparation can pin a ref, so it is an owner commit");
  let cleared = false;
  const detached = h.owner.detach().then(() => { cleared = true; });
  await nextTurn();
  assert.equal(cleared, false, "the detach waits for the preparation");
  prepared.release();
  await detached;
  await assert.rejects(merging, { message: OWNER_CHANGED });
  assert.equal(task.commands[0]?.status, "failed");
  assert.equal(await read(wave.source, "added.txt"), undefined);

  // The old request outlives its owner here: it is paused before it recorded anything.
  const old = attach(h.owner, wave.source, { wave });
  const oldPoint = barrier();
  h.on.recoverAssociation = () => oldPoint.hold();
  const oldMerge = h.merge(old.group, "outlives-owner");
  await reached(oldPoint, oldMerge);
  await h.owner.detach();
  assert.equal(h.recovery.isMerging(TASK), false, "the next owner starts without it");
  const next = attach(h.owner, wave.source, { wave });
  const nextPoint = barrier();
  h.on.recoverAssociation = () => nextPoint.hold();
  const nextMerge = h.merge(next.group, "next-owner");
  await reached(nextPoint, nextMerge);
  oldPoint.release();
  await assert.rejects(oldMerge, { message: OWNER_CHANGED });
  assert.equal(h.recovery.isMerging(TASK), true, "removal is by exact request, not by task id");
  await assert.rejects(h.merge(next.group, "second"), /already has a force-merge in progress/);
  h.faults.forceMergeSourcePrepared = undefined;
  nextPoint.release();
  await nextMerge;
  assert.equal(next.task.state, "landed");
  const repeated = await h.merge(next.group, "next-owner");
  assert.equal(repeated.tasks[0]?.commands.length, 1, "a repeated instruction is answered, not run again");
});

for (const scenario of [
  { name: "checkpoint", wave: { checkpoint: true }, sourceKind: undefined, landed: /^Stopped task force-merged mechanically/ },
  { name: "forced checkpoint", wave: { checkpoint: true, state: "failed_critical" as const }, sourceKind: "verified_checkpoint", landed: /^Verified checkpoint force-merged .* despite the operation lifecycle state/ },
  { name: "salvage", wave: { checkpoint: false }, sourceKind: "worktree", landed: /^Salvage force-merge landed .* without an ordinary checkpoint or review/ },
  { name: "superseding salvage", wave: { checkpoint: true, later: true }, sourceKind: "worktree", landed: /^Salvage force-merge landed .* superseding verified checkpoint/ },
]) {
  test(`${scenario.name}: a landed and a conflicted force-merge each record their own evidence`, async () => {
    const wave = await stoppedWave(scenario.name.replace(" ", "-"), scenario.wave);
    const superseding = scenario.name === "superseding salvage";

    for (const actor of ["user", "model"] as const) {
      const h = harness();
      const { group, task } = attach(h.owner, wave.source, { wave });
      const result = await h.merge(group, `land-${actor}`, actor);
      const command = task.commands[0]!;
      assert.equal(result.tasks[0]?.state, "landed", "inspected inside the transaction");
      assert.equal(command.salvage?.sourceKind, scenario.sourceKind);
      assert.equal(command.salvage?.supersededCheckpoint?.commitSha, superseding ? wave.checkpointCommit : undefined);
      assert.equal(task.manualLandingBase, command.salvage?.candidateCommit ?? wave.checkpointCommit);
      assert.equal(await read(wave.source, "shared.txt"), "worker\n");
      assert.equal(await read(wave.source, "later.txt"), superseding ? "later\n" : undefined);
      if (actor === "user") {
        assert.match(task.summary ?? "", scenario.landed);
        assert.deepEqual([h.log.wakes.length, h.log.wakes[0]?.kind, h.log.suppressed, result.completionAggregate], [1, "completion", 0, undefined]);
      } else {
        assert.deepEqual([h.log.wakes.length, h.log.suppressed, result.completionAggregate], [0, 1, "group aggregate"], "the direct result replaces the wake");
      }
      assert.deepEqual(h.log.tolerated, []);
    }

    // Now the same work meets a parent edit of the same line.
    await writeFile(join(wave.source, "shared.txt"), "parent\n", "utf8");
    await rm(join(wave.source, "added.txt"));
    const h = harness();
    const { group, task } = attach(h.owner, wave.source, { wave });
    const notified = barrier();
    h.on.wake = () => notified.hold();
    const merging = h.merge(group, "conflict", "model");
    await reached(notified, merging);
    const gate = h.gates.list()[0]!;
    assert.deepEqual([gate.taskId, gate.paths], [TASK, ["shared.txt"]]);
    assert.equal(task.state, "conflicted");
    assert.equal(h.recovery.crossedGateChanges()[0]?.created[0], gate, "the installed gate itself, not a copy");
    await assert.rejects(h.recovery.markClean({ actor: "user" }), /Conflict markers remain in: /);
    await writeFile(join(wave.source, "shared.txt"), "resolved\n", "utf8");
    await assert.rejects(h.recovery.markClean({ actor: "user" }), /a force-merge is still recording its conflict outcome/);
    assert.deepEqual(h.gates.list(), [gate], "the refusal released nothing");
    notified.release();
    const conflicted = await merging;
    assert.equal(conflicted.completionAggregate, undefined);
    assert.deepEqual(h.log.wakes, [{ kind: "failure", content: conflictGatePrompt([gate]) }], "a conflict always wakes, whoever asked");
    assert.equal(task.commands[0]?.salvage?.sourceKind, scenario.sourceKind);
    assert.match(task.summary ?? "", /materialized conflicts in shared\.txt\. Resolve them and manually inspect/);
    assert.equal(await read(wave.source, "added.txt"), "added\n", "paths without a conflict were applied");
    assert.deepEqual(h.recovery.crossedGateChanges(), []);

    // Once settled, the clearance lands the exact commit that conflicted.
    h.on.wake = async () => undefined;
    const commit = task.conflictCandidate?.commitSha;
    const cleared = await h.recovery.markClean({ actor: "user" });
    assert.deepEqual([cleared.cleared, cleared.paths, task.state], [true, ["shared.txt"], "landed"]);
    assert.ok(commit);
    assert.equal(task.manualLandingBase, commit);
    assert.equal(sourceMutationCoordinator.blocked(wave.source).blocked, false);
  });
}

test("failed bookkeeping never undoes a landed or conflicted merge, and failures before the crossing leave the workspace alone", async () => {
  const wave = await stoppedWave("faults", { checkpoint: true });
  const h = harness({ faults: { checkpointParent: () => { throw new Error("no checkpoint"); } } });

  // The command itself cannot be saved: refused, and nothing stays registered.
  const unsaved = attach(h.owner, wave.source, { wave });
  h.on.save = async () => { throw new Error("disk full"); };
  await assert.rejects(h.merge(unsaved.group, "unsaved"), /disk full/);
  assert.equal(h.recovery.isMerging(TASK), false);

  // An error after the crossing but before the landing pauses the task.
  const unplanned = attach(h.owner, wave.source, { wave });
  h.on.save = async (task) => { if (task.state === "waiting_to_land") throw new Error("disk full"); };
  await assert.rejects(h.merge(unplanned.group, "crossed-unsaved"), /disk full/);
  assert.deepEqual([unplanned.task.state, unplanned.task.error], ["paused_recoverable", "disk full"]);
  assert.equal(await read(wave.source, "added.txt"), undefined);
  await leaseIsFree(wave.source);

  const landed = attach(h.owner, wave.source, { wave });
  h.on.save = async (task) => { if (task.state === "landed") throw new Error("disk full"); };
  h.on.publish = async () => { throw new Error("no session file"); };
  h.on.wake = async () => { throw new Error("no wake"); };
  const result = await h.merge(landed.group, "landed");
  assert.equal(landed.task.state, "landed");
  assert.deepEqual(h.log.tolerated, [
    "landed:parent checkpoint", "landed:durable save", "landed:association publish", "landed:completion wake", "landed:durable save",
  ]);
  assert.deepEqual(result.durabilityWarning?.split("\n").map((line) => line.replace(/\..*/, "")), [
    "Force-merge landed mechanically (durable save)", "Force-merge landed mechanically (association publish)", "Force-merge landed mechanically (durable save)",
  ]);

  // A real conflict keeps its gate even when everything that records it fails.
  await writeFile(join(wave.source, "shared.txt"), "parent\n", "utf8");
  h.log.tolerated.length = 0;
  const conflicted = attach(h.owner, wave.source, { wave });
  h.on.save = async (task) => { if (task.state === "conflicted") throw new Error("disk full"); };
  h.on.wake = async () => undefined;
  const conflict = await h.merge(conflicted.group, "conflicted");
  assert.equal(conflicted.task.state, "conflicted");
  assert.equal(h.gates.size, 1);
  assert.deepEqual(h.log.tolerated, ["conflicted:parent checkpoint", "conflicted:durable save", "conflicted:association publish"]);
  assert.match(conflict.durabilityWarning ?? "", /^Force-merge materialized conflicts; gate remains active \(durable save\)/);
  h.gates.clear();
});

test("a blocked workspace refuses a force-merge with the owner's own reason, and never with another owner's", async () => {
  const { root, gates, merge, owner, log } = await gatedWorkspace();
  const other = attach(owner, root, { executionId: "exec-b", taskId: "task-b" });
  await assert.rejects(merge(other.group, "own"), /blocked by an active conflict gate \(private detail of task-a\)/);
  gates.clear();
  const foreign = new ConflictGateStore();
  foreign.install(gateOn(root, "exec-foreign", "task-foreign"));
  try {
    await assert.rejects(merge(other.group, "foreign"), (error: Error) => {
      assert.match(error.message, /held outside this session; nothing was merged/);
      assert.doesNotMatch(error.message, /foreign|private detail/);
      return true;
    });
    assert.equal(other.task.commands[1]?.status, "failed");
    assert.doesNotMatch(JSON.stringify([other.task, log.activity]), /task-foreign/);
  } finally {
    foreign.clear();
  }
});

test("clearances run one at a time, and a later one never clears a successor gate it did not validate", async () => {
  const w = await gatedWorkspace();
  const point = barrier();
  let validations = 0;
  w.faults.markCleanValidated = () => { validations += 1; return validations === 1 ? point.hold() : undefined; };
  const first = w.recovery.markClean({ actor: "user" });
  await reached(point, first);
  const second = w.recovery.markClean({ actor: "user" });
  await nextTurn();
  assert.equal(validations, 1, "the second call waits for the first");
  // A successor replaces the gate the first call validated, and it is not resolved.
  const successor = { ...w.gate, reason: "successor" };
  w.gates.install(successor);
  await writeFile(join(w.root, "shared.txt"), "<<<<<<< ours\na\n||||||| base\nb\n=======\nc\n>>>>>>> theirs\n", "utf8");
  point.release();
  assert.deepEqual(await first, { cleared: false, paths: [] });
  await assert.rejects(second, /Conflict markers remain in: shared\.txt/);
  assert.deepEqual(w.gates.list(), [successor]);
  assert.equal(w.task.state, "conflicted");
  assert.deepEqual(w.log.saves, []);
  w.gates.clear();
});

test("a clearance is refused when its owner, its caller, or the application went away before the commit", async () => {
  const cases: Array<{ name: string; change(w: Awaited<ReturnType<typeof gatedWorkspace>>, revoke: () => void): Promise<void> | void; refusal: RegExp }> = [
    { name: "detach", change: (w) => w.owner.detach(), refusal: /^Mark-clean refused: the owning session changed/ },
    { name: "shutdown", change: (w) => { w.owner.stopping = true; }, refusal: /^Mark-clean refused: application shutdown/ },
    { name: "guard", change: (_w, revoke) => revoke(), refusal: new RegExp(`^${EFFECT_GUARD_MARK_CLEAN_REVOKED}$`) },
  ];
  for (const { name, change, refusal } of cases) {
    const w = await gatedWorkspace();
    let current = true;
    const point = barrier();
    w.faults.markCleanValidated = () => point.hold();
    const clearing = w.recovery.markClean({ actor: "user", effectGuard: { isCurrent: () => current } });
    clearing.catch(() => undefined);
    await reached(point, clearing);
    await change(w, () => { current = false; });
    // The next owner's own clearance does not wait behind this one.
    if (name === "detach") assert.deepEqual(await w.recovery.markClean(), { cleared: false, paths: [] });
    point.release();
    await assert.rejects(clearing, (error: Error) => refusal.test(error.message), name);
    assert.deepEqual([w.task.state, w.log.saves.length], ["conflicted", 0], name);
    w.gates.clear();
  }
});

test("a committing clearance drains under its owner and reports only that another owner's gate exists", async () => {
  const w = await gatedWorkspace();
  const foreign = new ConflictGateStore();
  foreign.install(gateOn(w.root, "exec-foreign", "task-foreign"));
  try {
    const point = barrier();
    w.on.save = (task) => w.log.saves.length === 1 && task.state === "landed" ? point.hold() : Promise.resolve();
    const clearing = w.recovery.markClean({ actor: "model" });
    await reached(point, clearing);
    // What a restore reads when it begins, before the drain, and again after it.
    const atRestore = w.recovery.crossedGateChanges();
    assert.deepEqual(atRestore, [{ created: [], cleared: [] }]);
    let seenAtClear: readonly ConflictGate[] | undefined;
    const held = gateOn(w.root, "exec-held", "task-held");
    const detached = w.owner.detach(() => {
      seenAtClear = [...atRestore[0]!.cleared];
      w.gates.replaceHeld(new Map([["held", held]]));
    });
    await nextTurn();
    assert.equal(seenAtClear, undefined, "the detach waits for the commit");
    point.release();
    const result = await clearing;
    await detached;
    assert.equal(seenAtClear?.[0], w.gate, "the live record names the drained clearance");
    assert.deepEqual(w.recovery.crossedGateChanges(), []);
    assert.equal(w.gates.heldForRoot(w.root), held, "the next owner's held gates survive the detach's clear");
    assert.equal(result.completionAggregates?.[0]?.aggregate.endsWith("group aggregate"), true);
    assert.deepEqual([w.log.wakes.length, w.log.suppressed], [0, 1]);
    assert.ok(w.log.activity.some((message) => message.includes("Another overlapping conflict gate was still active at clearance.")));
    assert.doesNotMatch(JSON.stringify([result, w.log]), /foreign/);
    assert.equal(sourceMutationCoordinator.blocked(w.root).blocked, true, "the other owner's block stays");
  } finally {
    foreign.clear();
  }
});

test("a later gate whose landed save fails keeps its block, and the error names the gates already cleared", async () => {
  const w = await gatedWorkspace();
  const otherRoot = await mkdtemp(join(scratch, "g-"));
  await writeFile(join(otherRoot, "shared.txt"), "resolved\n", "utf8");
  const other = attach(w.owner, otherRoot, { executionId: "exec-b", taskId: "task-b", conflicted: true });
  const otherGate = gateOn(otherRoot, "exec-b", "task-b");
  w.gates.install(otherGate);
  w.on.save = async (task) => { if (task === other.task) throw new Error("disk full"); };
  await assert.rejects(w.recovery.markClean(), /^Error: Conflict gates already cleared for task-a\. Durability warning: clearance incomplete; task-b was not released\. disk full$/);
  assert.deepEqual(w.gates.list(), [otherGate]);
  w.on.save = async () => undefined;
  assert.deepEqual((await w.recovery.markClean()).paths, ["shared.txt"], "a failed call does not hold up the next one");
});

test("a held same-root gate protects its own task and root without counting as an outstanding gate", async () => {
  const w = await gatedWorkspace();
  const held = gateOn(w.root, "exec-held", "task-held");
  w.gates.replaceHeld(new Map([["held", held]]));
  assert.equal(w.gates.forTask("exec-held", "task-held"), held);
  assert.equal(w.gates.forExecution("exec-held"), held);
  assert.equal(w.gates.forExecution("exec-a"), w.gate, "an installed gate answers first");
  assert.deepEqual([w.gates.size, w.gates.list(), w.gates.blockingGates(w.root), w.gates.entries().length], [1, [w.gate], [w.gate], 1]);
  await assert.rejects(w.recovery.markClean(), /^Error: MarkClean refused: .* also carries a persisted conflict gate \(task task-held\)/);
  assert.deepEqual(w.gates.list(), [w.gate]);

  w.gates.clear();
  assert.equal(w.gates.heldForRoot(w.root), held, "clearing installed gates leaves the held one");
  const replacement = gateOn(join(w.root, "elsewhere"), "exec-next", "task-next");
  w.gates.replaceHeld(new Map([["next", replacement]]));
  assert.equal(w.gates.heldForRoot(w.root), undefined, "a replacement is not a merge, and a nested root is not the same root");
  w.gates.clearHeld();
  assert.equal(w.gates.forTask("exec-next", "task-next"), undefined);
});
