/**
 * Owner lifecycle (src/execution/owner-lifecycle.ts): which session a controller
 * works for, and what may begin, continue, or settle for it.
 *
 * `OwnerLifecycle` runs here with the real conflict-gate store and the real
 * worker dispatch. Only the controller's records are replaced: {@linkcode harness}
 * logs each step a transition asks for and can hold the save drain. Promises are
 * the only barriers and nothing touches the filesystem, so no case depends on
 * timing or the platform. The controller's own wiring is covered by the
 * background-controller tests.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG, type ReviewGateConfig } from "../src/config";
import { GROUP_VERSION, type BackgroundExecutionGroup } from "../src/execution/background-group-store";
import { ConflictGateStore, type ConflictGate } from "../src/execution/conflict-gate-store";
import { OwnerLifecycle, type DrainedHandoff, type OwnerShutdownWork, type RestoreHandoff } from "../src/execution/owner-lifecycle";
import type { GateChanges } from "../src/execution/recovery-commands";
import type { RestoreGatePlan } from "../src/execution/restore-walk";
import { newTask, type BackgroundTaskRecord } from "../src/execution/task-state";
import { WorkerDispatch } from "../src/execution/worker-dispatch";

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
}

function deferred(): Deferred {
  let resolvePromise!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolvePromise = done; reject = fail; });
  return { promise, resolve: resolvePromise, reject };
}

/** Long enough for every promise reaction that is already due. */
const settleTurns = () => new Promise<void>((done) => setImmediate(done));

const NO_PLAN: RestoreGatePlan = { blockedRoots: [], heldGates: new Map() };
const NO_HANDOFF: RestoreHandoff = { roots: [], changes: [], groupRoots: [] };

let roots = 0;
/** The coordinator is process-wide, so every case blocks roots of its own. Never created on disk. */
const sourceRoot = () => resolve(`owner-lifecycle-root-${++roots}`);

const gateOn = (root: string, taskId = "task-a"): ConflictGate => ({
  executionId: "exec-a", taskId, sourceRoot: root, paths: ["file.txt"],
  activatedAt: "2026-01-01T00:00:00.000Z", manifestPath: "manifest.json", reason: `conflict of ${taskId}`,
});

/** A lifecycle whose owner has no records: `log` is what each transition asked for, in order. */
function harness() {
  const gates = new ConflictGateStore();
  const log: string[] = [];
  /** Replaceable per test: what the controller does at these steps. */
  const on = {
    fence: (): void => undefined,
    saves: async (): Promise<void> => undefined,
    clear: (): void => undefined,
  };
  let sealed: number | undefined;
  const lifecycle: OwnerLifecycle = new OwnerLifecycle({
    gates,
    signals: {
      readiness: () => { log.push("readiness"); },
      hostReadiness: () => { log.push("host readiness"); },
    },
    attachment: {
      retain: () => { log.push(`retain epoch=${lifecycle.epoch()}`); },
      fence: () => { log.push(`fence epoch=${lifecycle.epoch()}`); on.fence(); },
      quiesce: async (finalize) => {
        log.push("quiesce");
        await on.saves();
        finalize();
      },
      clear: () => {
        log.push(`clear ${lifecycle.lifetime()}`);
        on.clear();
        return () => { log.push(`release ${lifecycle.lifetime()}`); };
      },
      sealed: (revision) => { sealed = revision; log.push("sealed"); },
    },
  });
  const blocked = (root: string) => gates.blockedState(root).blocked;
  return { lifecycle, gates, log, on, blocked, sealed: () => sealed };
}

/** Shutdown work that does nothing but log its steps, except where a test replaces one. */
function shutdownWork(log: string[], replaced: Partial<OwnerShutdownWork> = {}): OwnerShutdownWork {
  return {
    announce: () => { log.push("announce"); },
    stop: async () => { log.push("stop"); },
    settle: async () => { log.push("settle"); },
    ...replaced,
  };
}

// ── epoch fences ──

test("a detach fences its epoch before it returns and reopens under a new one", async () => {
  const h = harness();
  const epoch = h.lifecycle.epoch();
  assert.deepEqual([h.lifecycle.accepts(epoch), h.lifecycle.current(epoch), h.lifecycle.attached(epoch)], [true, true, true]);

  const saves = deferred();
  h.on.saves = () => saves.promise;
  const detaching = h.lifecycle.detach();
  assert.deepEqual(h.log, [`retain epoch=${epoch}`, `fence epoch=${epoch + 1}`, "quiesce"],
    "evidence is kept under the old epoch, and the fence and the save drain begin in the caller's own turn");
  assert.equal(h.lifecycle.lifetime(), "detaching");
  assert.throws(() => h.lifecycle.requireAccepting(), /shutdown or controller detach is in progress/);
  for (const candidate of [epoch, h.lifecycle.epoch()]) {
    assert.deepEqual([h.lifecycle.accepts(candidate), h.lifecycle.current(candidate), h.lifecycle.attached(candidate)], [false, false, false],
      "not even the new epoch is attached before the records are gone");
  }

  h.log.length = 0;
  saves.resolve();
  await detaching;
  assert.deepEqual(h.log, ["clear detaching", "release detaching", "host readiness", "sealed"]);
  assert.equal(h.sealed(), h.lifecycle.revision(), "the evidence is sealed at the revision the detach ended on");
  assert.equal(h.lifecycle.accepts(epoch), false, "work of the detached owner stays refused");
  assert.equal(h.lifecycle.accepts(h.lifecycle.epoch()), true);
});

test("overlapping detaches keep the owner closed until the last one ends, and only the latest acts for the next owner", async () => {
  const h = harness();
  const root = sourceRoot();
  const first = deferred();
  const second = deferred();
  const restore = h.lifecycle.beginRestore();
  const selected: string[] = [];
  h.on.saves = () => first.promise;
  const restoring = restore.detachPrior({ ...NO_HANDOFF, roots: [root] }, () => { selected.push("restore"); return NO_PLAN; });
  h.on.saves = () => second.promise;
  const detaching = h.lifecycle.detach();
  assert.equal(h.lifecycle.detachesInFlight(), 2);

  first.resolve();
  await restoring;
  assert.deepEqual(selected, [], "a detach that was superseded selects nothing for an owner that will not attach");
  assert.equal(h.lifecycle.lifetime(), "detaching", "the later detach still closes the owner");
  assert.equal(restore.owns(), false);
  assert.equal(h.blocked(root), true, "its roots stay blocked until the later detach settles the handoff");

  second.resolve();
  await detaching;
  assert.equal(h.lifecycle.lifetime(), "open");
  assert.equal(h.blocked(root), false, "the superseded restore need not finish first");
  assert.equal(h.lifecycle.inTransition(), false);
  assert.equal(h.lifecycle.stable(), false, "but it still keeps activity unknown");
  restore.finish();
  assert.equal(h.lifecycle.stable(), true);
});

test("a failed save drain still reopens the owner, and its evidence is never sealed", async () => {
  const h = harness();
  h.on.saves = async () => { throw new Error("drain failed"); };
  await assert.rejects(h.lifecycle.detach(), /drain failed/);
  assert.equal(h.lifecycle.detachesInFlight(), 0);
  assert.equal(h.log.at(-1), "host readiness");
  assert.equal(h.sealed(), undefined);
});

// ── owner commits ──

test("a detach drains every commit, including one registered while draining, before it waits for saves", async () => {
  const h = harness();
  const crossed = deferred();
  const late = deferred();
  const fenced = deferred();
  const result = h.lifecycle.commit(crossed.promise.then(() => "landed"));
  h.on.fence = () => { void h.lifecycle.commit(fenced.promise); };
  const detaching = h.lifecycle.detach();
  void h.lifecycle.commit(late.promise).catch(() => undefined);

  crossed.resolve();
  fenced.resolve();
  assert.equal(await result, "landed", "the caller keeps its own operation's result");
  await settleTurns();
  assert.equal(h.log.includes("quiesce"), false, "the late commit still runs under its original owner");
  late.reject(new Error("the operation itself failed"));
  await detaching;
  assert.deepEqual(h.log.slice(-5), ["quiesce", "clear detaching", "release detaching", "host readiness", "sealed"],
    "a failed commit is settled, not a failed detach");
});

// ── admissions ──

test("each admission keeps activity unknown until it settles once, reconciling before readers are signalled", () => {
  const h = harness();
  for (const admit of [
    () => h.lifecycle.admitStart(),
    () => h.lifecycle.admitRecovery(),
    () => h.lifecycle.admitContinuation("task-a"),
  ]) {
    h.log.length = 0;
    const fresh = h.lifecycle.freshness();
    const before = h.lifecycle.revision();
    const admission = admit();
    assert.equal(admission.epoch, h.lifecycle.epoch());
    assert.deepEqual([h.lifecycle.admitting(), fresh()], [true, false]);
    assert.deepEqual(h.log, ["host readiness"]);

    const during = h.lifecycle.revision();
    assert.ok(during > before);
    admission.settle(() => { h.log.push(`reconcile admitting=${h.lifecycle.admitting()}`); });
    admission.settle(() => { h.log.push("reconciled twice"); });
    assert.deepEqual(h.log, ["host readiness", "reconcile admitting=false", "readiness"]);
    assert.ok(h.lifecycle.revision() > during, "a read made during the admission is outdated by its end");
    assert.equal(h.lifecycle.admitting(), false);
    assert.equal(fresh(), false, "and so is one made before it");
  }
});

test("a continuation reserves only its own task, and a refused one changes nothing", () => {
  const h = harness();
  const start = h.lifecycle.admitStart();
  const held = h.lifecycle.admitContinuation("task-a");
  assert.deepEqual(h.lifecycle.unsettledAdmissions(), { taskIds: ["task-a"], unidentified: true });

  const revision = h.lifecycle.revision();
  assert.throws(() => h.lifecycle.admitContinuation("task-a"), /^Error: Task task-a has a continuation admission in progress\.$/);
  assert.equal(h.lifecycle.revision(), revision);
  h.lifecycle.requireNoContinuation("task-b");
  const other = h.lifecycle.admitContinuation("task-b");
  held.settle();
  start.settle();
  assert.deepEqual(h.lifecycle.unsettledAdmissions(), { taskIds: ["task-b"], unidentified: false });
  other.settle();
  h.lifecycle.admitContinuation("task-a").settle();
});

test("a start admitted before a detach belongs to the detached epoch; one admitted during it is counted but refused", async () => {
  const h = harness();
  const before = h.lifecycle.admitStart();
  const saves = deferred();
  h.on.saves = () => saves.promise;
  let atClear: unknown;
  h.on.clear = () => { atClear = h.lifecycle.unsettledAdmissions(); };
  const detaching = h.lifecycle.detach();
  before.settle();
  const during = h.lifecycle.admitStart();
  assert.throws(() => h.lifecycle.requireAccepting(), /detach is in progress/);
  assert.throws(() => h.lifecycle.admitContinuation("task-a"), /detach is in progress/);
  saves.resolve();
  await detaching;
  assert.deepEqual(atClear, { taskIds: [], unidentified: true }, "the detach sees the start that is still validating");
  assert.equal(h.lifecycle.accepts(before.epoch), false);

  const sealed = h.sealed();
  during.settle();
  assert.notEqual(h.lifecycle.revision(), sealed, "its end outdates the sealed evidence");
});

// ── activity revision ──

test("a freshness read survives nothing but quiet", async () => {
  const h = harness();
  const fresh = h.lifecycle.freshness();
  assert.equal(fresh(), true);
  h.lifecycle.changed();
  assert.equal(fresh(), false);

  const beforeShutdown = h.lifecycle.freshness();
  await h.lifecycle.shutdown(shutdownWork(h.log));
  assert.equal(beforeShutdown(), false, "a shutdown outdates a read although it changed no revision");
  await h.lifecycle.detach();
  assert.equal(beforeShutdown(), false);

  const restore = h.lifecycle.beginRestore();
  assert.equal(h.lifecycle.freshness()(), false, "nothing read during a restore is fresh");
  await restore.detachPrior(NO_HANDOFF, () => NO_PLAN);
  const sealed = h.sealed();
  restore.finish();
  assert.equal(h.lifecycle.revision(), sealed, "finishing a restore keeps the revision its detach sealed");
});

// ── restore handoff ──

test("a restore blocks its roots before the prior owner is fenced and holds them until it finishes", async () => {
  const h = harness();
  const incoming = sourceRoot();
  const drainedRoot = sourceRoot();
  const sibling = gateOn(incoming, "task-sibling");
  const restore = h.lifecycle.beginRestore();
  assert.equal(restore.owns(), false, "it owns nothing before it detached its predecessor");
  let blockedAtFence = false;
  h.on.fence = () => { blockedAtFence = h.blocked(incoming); };
  const changes: GateChanges = { created: [gateOn(drainedRoot)], cleared: [] };
  let seen: DrainedHandoff | undefined;
  await restore.detachPrior({ roots: [incoming], changes: [changes], groupRoots: [["exec-a", "root-a"]] }, (drained) => {
    seen = { changes: new Set(drained.changes), groupRoots: new Map(drained.groupRoots) };
    assert.equal(h.log.some((entry) => entry.startsWith("clear")), false, "selected while the prior owner's records still exist");
    return { blockedRoots: [incoming, drainedRoot], heldGates: new Map([["held", sibling]]) };
  });
  assert.equal(blockedAtFence, true);
  assert.deepEqual([...seen!.changes], [changes]);
  assert.deepEqual([...seen!.groupRoots], [["exec-a", "root-a"]]);
  assert.equal(h.gates.heldForRoot(incoming), sibling);
  assert.equal(restore.owns(), true);
  assert.throws(() => restore.detachPrior(NO_HANDOFF, () => NO_PLAN), /exactly once/);

  const epoch = h.lifecycle.epoch();
  assert.deepEqual([h.lifecycle.current(epoch), h.lifecycle.accepts(epoch), h.lifecycle.attached(epoch)], [false, true, true],
    "recovery waits for the handoff; a start of this owner does not");
  assert.deepEqual([h.blocked(incoming), h.blocked(drainedRoot)], [true, true]);
  restore.finish();
  assert.deepEqual([h.blocked(incoming), h.blocked(drainedRoot)], [false, false]);
  assert.equal(h.lifecycle.current(epoch), true);
  assert.equal(restore.owns(), false);

  const restores = h.log.filter((entry) => entry === "readiness").length;
  restore.finish();
  assert.equal(h.log.filter((entry) => entry === "readiness").length, restores, "a second finish does nothing");
  await h.lifecycle.detach();
  assert.equal(h.gates.heldForRoot(incoming), undefined, "a held gate never outlives its owner");
});

test("a superseding restore inherits what the earlier one drained, and the earlier one can no longer release it", async () => {
  const h = harness();
  const root = sourceRoot();
  const drained: GateChanges = { created: [gateOn(root)], cleared: [] };
  const first = h.lifecycle.beginRestore();
  await first.detachPrior({ roots: [root], changes: [drained], groupRoots: [["exec-a", "root-a"]] }, () => NO_PLAN);
  assert.equal(first.owns(), true);

  const second = h.lifecycle.beginRestore();
  assert.equal(first.owns(), false, "superseded in the turn the next restore began");
  first.finish();
  assert.equal(h.blocked(root), true, "only the current restore settles the handoff");
  assert.equal(h.lifecycle.inTransition(), true);

  let inherited: DrainedHandoff | undefined;
  const later: GateChanges = { created: [], cleared: [] };
  await second.detachPrior({ roots: [root], changes: [later], groupRoots: [["exec-b", "root-b"]] }, (handoff) => {
    inherited = { changes: new Set(handoff.changes), groupRoots: new Map(handoff.groupRoots) };
    return NO_PLAN;
  });
  assert.deepEqual([...inherited!.changes], [drained, later]);
  assert.deepEqual([...inherited!.groupRoots.keys()], ["exec-a", "exec-b"]);
  second.finish();
  assert.equal(h.blocked(root), false, "one shared hold, released once");

  const third = h.lifecycle.beginRestore();
  await third.detachPrior(NO_HANDOFF, (handoff) => {
    assert.deepEqual([handoff.changes.size, handoff.groupRoots.size], [0, 0], "a settled handoff leaves nothing to the next");
    return NO_PLAN;
  });
  third.finish();
});

// ── dispatch admission ──

test("a restore holds back queued work but not work already bound to a worker, and only its own pump passes", async () => {
  const h = harness();
  const config: ReviewGateConfig = {
    ...DEFAULT_CONFIG,
    execution: {
      maxWorkers: 4, subtaskModelSelection: true,
      workerResources: { a: { selection: { source: "external", id: "model-a" }, maxConcurrent: 4 } },
    },
  };
  const route = () => Object.entries(config.execution!.workerResources!)
    .map(([entryId, { selection, maxConcurrent }]) => ({ entryId, selection, maxConcurrent }));
  const group: BackgroundExecutionGroup = {
    version: GROUP_VERSION, revision: 0, integritySha256: "", executionId: "exec-owner", kind: "execute", root: "root", cwd: "cwd",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", peakConcurrency: 0,
    totalTaskCount: 0, settledArchivedCount: 0, tasks: [],
  };
  const launched: string[] = [];
  const worker = deferred();
  const dispatch = new WorkerDispatch({
    config: () => config,
    ownership: {
      lifetime: () => h.lifecycle.lifetime(),
      current: (restore) => h.lifecycle.dispatchOwner(restore),
      owns: (owner) => h.lifecycle.ownsDispatch(owner),
    },
    work: {
      queued: () => group.tasks.filter((task) => task.state === "queued").map((task) => ({ group, task })),
      awaitsWorker: ({ task }) => task.state === "queued",
      route,
      refuseRoute: () => undefined,
      preferredEntry: () => undefined,
      settingsDigest: () => "digest",
      launchNotice: () => undefined,
      execute: ({ task }) => {
        task.state = "running";
        launched.push(task.definition.title);
        return worker.promise;
      },
      runRegistered: () => undefined,
      runRemoved: () => undefined,
      slotFreed: () => undefined,
    },
  });
  const add = (title: string): BackgroundTaskRecord => {
    const task = newTask({ title, instructions: "work", acceptanceCriteria: ["done"] });
    group.tasks.push(task);
    return task;
  };

  const restore = h.lifecycle.beginRestore();
  await restore.detachPrior(NO_HANDOFF, () => NO_PLAN);
  const reservation = dispatch.reservation();
  reservation.take("execute", route(), ["model-a"]);
  reservation.bind([add("bound")]);
  add("queued");
  await dispatch.pump();
  assert.deepEqual(launched, [], "an ordinary pump starts nothing during the handoff");
  await dispatch.pump(Symbol("another restore"));
  assert.deepEqual(launched, []);
  dispatch.launchReserved(group);
  assert.deepEqual(launched, ["bound"]);
  await dispatch.pump(restore.token);
  assert.deepEqual(launched, ["bound", "queued"]);

  const superseding = h.lifecycle.beginRestore();
  add("later");
  await dispatch.pump(restore.token);
  assert.deepEqual(launched, ["bound", "queued"], "a superseded restore's token opens nothing");
  await superseding.detachPrior(NO_HANDOFF, () => NO_PLAN);
  superseding.finish();
  restore.finish();

  const owner = h.lifecycle.dispatchOwner();
  await h.lifecycle.shutdown(shutdownWork([]));
  await dispatch.pump();
  assert.deepEqual(launched, ["bound", "queued"], "a shutdown starts nothing");
  assert.deepEqual([h.lifecycle.ownsDispatch(owner), h.lifecycle.attachedOwner(owner)], [false, true],
    "but it does not change who the owner is, so that owner can still be told about its work");
  worker.resolve();
  await settleTurns();
});

// ── shutdown ──

test("a shutdown closes admission between its two first steps, drains commits before settling, and a detach reopens it", async () => {
  const h = harness();
  const commit = deferred();
  const order: string[] = [];
  const epoch = h.lifecycle.epoch();
  void h.lifecycle.commit(commit.promise);
  const stopping = h.lifecycle.shutdown(shutdownWork(order, {
    announce: () => { order.push(`announce ${h.lifecycle.lifetime()}`); },
    stop: async () => { order.push(`stop ${h.lifecycle.lifetime()}`); },
  }));
  assert.deepEqual(order, ["announce open", "stop shutdown"], "both run in the caller's own turn");
  assert.deepEqual([h.lifecycle.accepts(epoch), h.lifecycle.current(epoch), h.lifecycle.attached(epoch)], [false, true, true],
    "a shutdown refuses new work but the owner stays attached");
  await settleTurns();
  assert.equal(order.includes("settle"), false, "the commit settles under its owner first");
  commit.resolve();
  await stopping;
  assert.equal(order.at(-1), "settle");
  assert.equal(h.lifecycle.lifetime(), "shutdown", "a finished shutdown stays closed");

  h.log.length = 0;
  await h.lifecycle.detach();
  assert.deepEqual(h.log.filter((entry) => /^(clear|release)/.test(entry)), ["clear shutdown", "release detaching"],
    "the records are dropped as a shutdown, and their roots are released for the next owner");
  assert.equal(h.lifecycle.lifetime(), "open");
});

test("a shutdown finishes every attempted step and then reports each failure once", async () => {
  const h = harness();
  const save = new Error("save failed");
  const cleanup = new Error("cleanup failed");
  const order: string[] = [];
  const failing = shutdownWork(order, {
    stop: async (attempt) => {
      await attempt(async () => { h.lifecycle.recordShutdownFailure(save); throw save; });
      order.push("stopped");
    },
    settle: async (attempt) => {
      await attempt(async () => { throw cleanup; });
      order.push("settled");
    },
  });
  await assert.rejects(h.lifecycle.shutdown(failing), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [save, cleanup]);
    assert.equal(error.message, "Application shutdown completed with 2 failures: save failed; cleanup failed");
    return true;
  });
  assert.deepEqual(order, ["announce", "stopped", "settled"]);

  h.lifecycle.recordShutdownFailure(new Error("outside any shutdown"));
  await h.lifecycle.shutdown(shutdownWork([]));
  await assert.rejects(
    h.lifecycle.shutdown(shutdownWork([], { settle: async (attempt) => { await attempt(async () => { throw cleanup; }); } })),
    (error: unknown) => error === cleanup,
    "a single failure is thrown as it is",
  );
});

test("a detach during a shutdown reopens the owner while the shutdown still finishes its own steps", async () => {
  const h = harness();
  const workers = deferred();
  const order: string[] = [];
  const stopping = h.lifecycle.shutdown(shutdownWork(order, { stop: () => workers.promise }));
  await h.lifecycle.detach();
  assert.equal(h.lifecycle.lifetime(), "open");
  assert.equal(h.lifecycle.accepts(h.lifecycle.epoch()), true);
  workers.resolve();
  await stopping;
  assert.deepEqual(order, ["announce", "settle"]);
  assert.equal(h.lifecycle.lifetime(), "open", "a late end of the shutdown does not close the next owner");
});
