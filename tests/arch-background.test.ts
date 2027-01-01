import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { BackgroundExecutionController, type BackgroundFaultHooks } from "../src/execution/background-controller";
import { BackgroundGroupJournal, type BackgroundGroupJournalPorts } from "../src/execution/background-group-journal";
import {
  GROUP_VERSION,
  INLINE_SETTLED_TASK_LIMIT,
  type BackgroundExecutionGroup,
  type PersistedTaskArchiveIndex,
} from "../src/execution/background-group-store";
import { DEFAULT_CONFIG, type ExecutorPoolEntry, type ReviewGateConfig } from "../src/config";
import { setDurableWriteFaultInjectionForTesting } from "../src/execution/durable-write";
import { SubtaskModelRefusal } from "../src/execution/model-selection";
import type { ReattachmentBundle } from "../src/execution/operation-record";
import { reconcileExecutionRestore, type ExecutionRestoreResult } from "../src/execution/restore-reconciliation";
import { checkRestoredTask, pauseForRefusedCheck, restartRestoredTask } from "../src/execution/restore-task-decisions";
import { RestoreWalkStateMachine, type RestoreDrainedOwner } from "../src/execution/restore-walk";
import { newTask, transitionTaskState, type BackgroundTaskRecord } from "../src/execution/task-state";
import type { ExecutorLiveControl } from "../src/execution/types";
import { WorkerDispatch, type DispatchWork, type WorkerLaunch } from "../src/execution/worker-dispatch";
import type { ExecutionAssociationsSnapshot, PersistedConflictGate } from "../src/session-state";
import { createState } from "../src/state";
import { boundedScalingConfig, controllerInternals, dispatchInternals } from "./helpers/background-controller-fixtures";

const CREATED_AT = "2026-01-01T00:00:00.000Z";
const LIMIT = INLINE_SETTLED_TASK_LIMIT;

interface Manifest {
  revision: number;
  integritySha256: string;
  settledArchivedCount: number;
  tasks: Array<{ taskId: string; archived?: boolean; state: string }>;
}

function journalWith(ports: Partial<BackgroundGroupJournalPorts> = {}): BackgroundGroupJournal {
  return new BackgroundGroupJournal({
    beforeSerialize: () => undefined,
    beforeWrite: () => undefined,
    tailSettled: () => undefined,
    ...ports,
  });
}

async function makeRoot(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-review-execution-journal-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function makeGroup(t: TestContext, executionId: string, tasks: BackgroundTaskRecord[]): Promise<BackgroundExecutionGroup> {
  const root = await makeRoot(t);
  return {
    version: GROUP_VERSION, revision: 0, integritySha256: "", executionId, kind: "execute", root, cwd: root,
    createdAt: CREATED_AT, updatedAt: CREATED_AT, peakConcurrency: 1, totalTaskCount: tasks.length, settledArchivedCount: 0, tasks,
  };
}

/** Task `index` settles at minute `index`, so the lowest indexes are the oldest. */
function settledTask(index: number, label = "task"): BackgroundTaskRecord {
  const task = newTask({ title: `${label} ${index}`, instructions: "work", acceptanceCriteria: ["done"] });
  transitionTaskState(task, "landed", new Date(Date.parse(CREATED_AT) + index * 60_000).toISOString());
  task.summary = `${label} ${index} landed`;
  return task;
}

const settledTasks = (count: number) => Array.from({ length: count }, (_, index) => settledTask(index));
const archivePath = (group: { root: string }, taskId: string) => join(group.root, "tasks", `${taskId}.json`);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function readManifest(group: { root: string }): Promise<Manifest> {
  return JSON.parse(await readFile(join(group.root, "execution.json"), "utf8")) as Manifest;
}

/** Names of the files `run` durably replaced, in order. */
async function writesDuring(run: () => Promise<unknown>): Promise<string[]> {
  const writes: string[] = [];
  setDurableWriteFaultInjectionForTesting((stage, path) => {
    if (stage === "before_rename") writes.push(basename(path));
  });
  try {
    await run();
  } finally {
    setDurableWriteFaultInjectionForTesting(undefined);
  }
  return writes;
}

/** A hold on the first write: `reached` resolves once the save is inside its write chain. */
function gate(): { hold: () => Promise<void> | undefined; reached: Promise<void>; release: () => void } {
  let release!: () => void;
  let arrive!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { arrive = resolve; });
  let held = false;
  return {
    hold: () => {
      if (held) return undefined;
      held = true;
      arrive();
      return released;
    },
    reached,
    release,
  };
}

/** A version-2 manifest whose settled tasks are all unbound version-1 archives. */
async function writeLegacyGroup(t: TestContext, executionId: string, tasks: BackgroundTaskRecord[]): Promise<string> {
  const root = await makeRoot(t);
  await mkdir(join(root, "tasks"));
  const references = [];
  for (const task of tasks) {
    const archive = { version: 1, taskId: task.taskId, archivedAt: CREATED_AT, task };
    const integritySha256 = hash(archive);
    await writeFile(archivePath({ root }, task.taskId), JSON.stringify({ ...archive, integritySha256 }));
    references.push({
      archived: true, taskId: task.taskId, title: task.definition.title, state: task.state,
      createdAt: task.createdAt, updatedAt: task.updatedAt, timing: {},
      archivePath: join("tasks", `${task.taskId}.json`), archiveIntegritySha256: integritySha256,
    });
  }
  const manifest = {
    version: 2, revision: 7, executionId, kind: "execute", root, cwd: root,
    createdAt: CREATED_AT, updatedAt: CREATED_AT, tasks: references,
  };
  await writeFile(join(root, "execution.json"), JSON.stringify({ ...manifest, integritySha256: hash(manifest) }));
  return root;
}

test("a save is revised, projected, and pending before its caller gets control back", async (t) => {
  const events: string[] = [];
  let settled!: () => void;
  const tailSettled = new Promise<void>((resolve) => { settled = resolve; });
  const journal = journalWith({
    beforeSerialize: (group) => {
      events.push(`project r${group.revision}`);
      // A projection is part of what this save records.
      group.peakConcurrency = 9;
    },
    beforeWrite: (context) => { events.push(`write ${context.executionId} ${context.taskStates.join(",")}`); },
    tailSettled: () => {
      events.push(`settled pending=${journal.pending}`);
      settled();
    },
  });
  const group = await makeGroup(t, "exec-sync", [settledTask(0), newTask({ title: "next", instructions: "x", acceptanceCriteria: ["x"] })]);

  const saving = journal.save(group);
  assert.equal(journal.pending, true, "no other code can run before the save counts as pending");
  assert.equal(group.revision, 1);
  assert.deepEqual(events, ["project r1"]);
  // The write context is frozen with the snapshot, not read when the write runs.
  group.tasks[1]!.state = "running";

  const saved = await saving;
  await tailSettled;
  const manifest = await readManifest(group);
  assert.deepEqual(events, ["project r1", "write exec-sync landed,queued", "settled pending=false"]);
  assert.equal(manifest.tasks[1]!.state, "queued");
  assert.deepEqual(saved, {
    revision: 1, updatedAt: group.updatedAt, peakConcurrency: 9, integritySha256: manifest.integritySha256,
  });
});

test("a rejected projection queues nothing and leaves the journal usable", async (t) => {
  let reject = true;
  let writes = 0;
  const journal = journalWith({
    beforeSerialize: () => { if (reject) throw new Error("projection failed"); },
    beforeWrite: () => { writes += 1; },
  });
  const group = await makeGroup(t, "exec-projection", [settledTask(0)]);
  const saving = journal.save(group);
  assert.equal(journal.pending, false);
  await assert.rejects(saving, /projection failed/);
  assert.equal(writes, 0);
  reject = false;
  await journal.save(group);
  assert.equal((await readManifest(group)).revision, 2);
});

test("overlapping saves write in call order and a failed one rejects only its own caller", async (t) => {
  const first = gate();
  const order: string[] = [];
  const journal = journalWith({
    beforeWrite: async (context) => {
      order.push(`${context.executionId}:${context.taskStates.length}`);
      if (context.executionId !== "exec-order") return;
      await first.hold();
      if (context.taskStates.length === 2) throw new Error("second write failed");
    },
  });
  const group = await makeGroup(t, "exec-order", [settledTask(0)]);
  const other = await makeGroup(t, "exec-other", [settledTask(0)]);
  const saves = [journal.save(group)];
  for (const index of [1, 2]) {
    group.tasks.push(settledTask(index));
    saves.push(journal.save(group));
  }
  const results = Promise.allSettled(saves);
  await first.reached;
  // Another execution never waits behind this one.
  await journal.save(other);
  assert.deepEqual(order, ["exec-order:1", "exec-other:1"]);
  first.release();

  assert.deepEqual((await results).map((result) => result.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.deepEqual(order.slice(2), ["exec-order:2", "exec-order:3"]);
  const manifest = await readManifest(group);
  assert.equal(manifest.revision, 3);
  assert.equal(manifest.tasks.length, 3, "the later save still records what the failed one could not");
});

test("quiesce outlasts saves queued while it waits and finalizes in the same turn as its last check", async (t) => {
  const first = gate();
  const journal = journalWith({ beforeWrite: () => first.hold() });
  const group = await makeGroup(t, "exec-quiesce", [settledTask(0)]);

  let idle = false;
  const empty = journal.quiesce(() => { idle = true; });
  assert.equal(idle, true, "with nothing pending the finalizer runs synchronously");
  await empty;

  const firstSave = journal.save(group);
  let pendingAtFinalize: boolean | undefined;
  let revisionAtFinalize: number | undefined;
  const quiesced = journal.quiesce(() => {
    pendingAtFinalize = journal.pending;
    revisionAtFinalize = group.revision;
  });
  await first.reached;
  const lateSave = journal.save(group);
  assert.equal(pendingAtFinalize, undefined, "the held save still blocks quiescence");
  first.release();
  await Promise.all([firstSave, lateSave, quiesced]);
  assert.equal(pendingAtFinalize, false);
  assert.equal(revisionAtFinalize, 2);
  assert.equal((await readManifest(group)).revision, 2);
});

test("quiesce is not failed by a failing save", async (t) => {
  const journal = journalWith({ beforeWrite: () => { throw new Error("disk full"); } });
  const group = await makeGroup(t, "exec-quiesce-failure", [settledTask(0)]);
  const failed = assert.rejects(journal.save(group), /disk full/);
  let finalized = false;
  await journal.quiesce(() => { finalized = true; });
  await failed;
  assert.equal(finalized, true);
  assert.equal(journal.pending, false);
});

test("only a successful write moves the oldest settled tasks to their archives", async (t) => {
  let fail = true;
  const journal = journalWith({ beforeWrite: () => { if (fail) throw new Error("write failed"); } });
  const group = await makeGroup(t, "exec-evict", settledTasks(LIMIT + 2));
  const [oldest, second] = group.tasks.map((task) => task.taskId);

  await assert.rejects(journal.save(group), /write failed/);
  assert.equal(group.tasks.length, LIMIT + 2);
  assert.equal(group.settledArchivedCount, 0);
  assert.equal(journal.hasArchived(group), false);
  assert.equal(journal.handleIds("exec-evict").size, 0, "an unwritten archive gets no handle");

  fail = false;
  await journal.save(group);
  assert.equal(group.tasks.length, LIMIT);
  assert.equal(group.tasks.some((task) => task.taskId === oldest || task.taskId === second), false);
  assert.equal(group.settledArchivedCount, 2);
  assert.equal(journal.hasArchived(group), true);
  assert.deepEqual([...journal.handleIds("exec-evict")].sort(), group.tasks.map((task) => task.taskId).sort());
  const manifest = await readManifest(group);
  assert.equal(manifest.settledArchivedCount, 2);
  assert.equal(manifest.tasks.length, LIMIT);
  assert.equal((await journal.loadArchived(group, oldest!))?.summary, "task 0 landed");

  // Every inline archive is already durable, so a routine save writes only the manifest.
  assert.deepEqual(await writesDuring(() => journal.save(group)), ["execution.json"]);
  assert.equal(group.settledArchivedCount, 2);
});

test("a task reactivated while its evicting save waits stays inline in memory and on disk", async (t) => {
  const first = gate();
  const journal = journalWith({ beforeWrite: () => first.hold() });
  const group = await makeGroup(t, "exec-reactivate", settledTasks(LIMIT + 1));
  const candidate = group.tasks[0]!;
  const saving = journal.save(group);
  await first.reached;
  transitionTaskState(candidate, "queued");
  first.release();
  const saved = await saving;

  assert.ok(group.tasks.includes(candidate));
  assert.equal(group.settledArchivedCount, 0);
  const manifest = await readManifest(group);
  const persisted = manifest.tasks.find((task) => task.taskId === candidate.taskId);
  assert.equal(persisted?.archived, undefined);
  assert.equal(persisted?.state, "queued");
  assert.equal(manifest.settledArchivedCount, 0);
  assert.equal(saved.integritySha256, manifest.integritySha256, "the caller gets the revision that was actually written");
});

test("a readmitted task leaves the archive count and is archived again under a fresh handle", async (t) => {
  const journal = journalWith();
  const group = await makeGroup(t, "exec-readmit", settledTasks(LIMIT + 1));
  const taskId = group.tasks[0]!.taskId;
  await journal.save(group);
  const archived = (await journal.loadArchived(group, taskId))!;

  journal.readmit(group, archived);
  assert.equal(group.settledArchivedCount, 0);
  assert.equal(group.tasks.at(-1), archived);
  transitionTaskState(archived, "queued");
  await journal.save(group);
  assert.equal(group.tasks.length, LIMIT + 1);

  archived.summary = "settled again";
  transitionTaskState(archived, "landed", new Date(Date.parse(CREATED_AT) + 86_400_000).toISOString());
  await journal.save(group);
  assert.equal(group.settledArchivedCount, 1, "another task is now the oldest and takes its place");
  assert.ok(journal.handleIds("exec-readmit").has(taskId));
  assert.equal((await journal.loadArchived(group, taskId))?.summary, "settled again");

  // The count never goes negative, whatever the record said before.
  group.settledArchivedCount = 0;
  journal.readmit(group, settledTask(99));
  assert.equal(group.settledArchivedCount, 0);
});

test("reading a group installs nothing until it is attached", async (t) => {
  const writer = journalWith();
  const original = await makeGroup(t, "exec-attach", settledTasks(2));
  await writer.save(original);

  const journal = journalWith();
  const hydrated = await journal.read(original.root);
  assert.equal(hydrated.group.revision, 1);
  assert.equal(journal.handleIds("exec-attach").size, 0);
  journal.attach(hydrated);
  assert.deepEqual([...journal.handleIds("exec-attach")].sort(), original.tasks.map((task) => task.taskId).sort());
  assert.deepEqual(await writesDuring(() => journal.save(hydrated.group)), ["execution.json"],
    "attached handles let the next save reuse every archive");

  const unattached = journalWith();
  const again = await unattached.read(original.root);
  assert.equal((await writesDuring(() => unattached.save(again.group))).length, 3,
    "without its handles every archive is written again");
});

test("legacy memberships authenticate old archives and are indexed once", async (t) => {
  const tasks = settledTasks(LIMIT + 2);
  const evicted = [tasks[0]!.taskId, tasks[1]!.taskId].sort();
  const root = await writeLegacyGroup(t, "exec-legacy", tasks);
  const journal = journalWith();
  const hydrated = await journal.read(root);
  const { group } = hydrated;
  assert.equal(group.tasks.length, LIMIT);
  assert.equal(group.settledArchivedCount, 2);

  await assert.rejects(journal.loadArchived(group, evicted[0]!), /no authenticated membership/);
  journal.attach(hydrated);
  assert.equal((await journal.loadArchived(group, tasks[0]!.taskId))?.summary, "task 0 landed");

  // The first save rebinds the inline archives, then indexes the memberships
  // before the manifest drops its references to them.
  const migration = await writesDuring(() => journal.save(group));
  assert.equal(migration.length, LIMIT + 2);
  assert.deepEqual(migration.slice(-2), ["index.json", "execution.json"]);
  const index = JSON.parse(await readFile(join(root, "tasks", "index.json"), "utf8")) as PersistedTaskArchiveIndex;
  assert.deepEqual(Object.keys(index.entries).sort(), evicted);
  assert.deepEqual(await writesDuring(() => journal.save(group)), ["execution.json"]);

  // A restart finds the same memberships in the index and has nothing to rewrite.
  const restarted = journalWith();
  const restored = await restarted.read(root);
  restarted.attach(restored);
  assert.deepEqual(await writesDuring(() => restarted.save(restored.group)), ["execution.json"]);
  const readmitted = (await restarted.loadArchived(restored.group, tasks[0]!.taskId))!;

  // Back inline, the task no longer needs its membership: the save that holds
  // it retires the handle, and the next one rewrites the index without it.
  restarted.readmit(restored.group, readmitted);
  transitionTaskState(readmitted, "queued");
  assert.deepEqual(await writesDuring(() => restarted.save(restored.group)), ["execution.json"]);
  assert.equal(restarted.handleIds("exec-legacy").has(readmitted.taskId), false);
  assert.deepEqual(await writesDuring(() => restarted.save(restored.group)), ["index.json", "execution.json"]);
  const rewritten = JSON.parse(await readFile(join(root, "tasks", "index.json"), "utf8")) as PersistedTaskArchiveIndex;
  assert.deepEqual(Object.keys(rewritten.entries), [tasks[1]!.taskId]);
});

test("archive claimants are found by exact handle and an unreadable owner is never treated as absent", async (t) => {
  const journal = journalWith();
  const modern = await makeGroup(t, "exec-modern", settledTasks(LIMIT + 1));
  const evictedId = modern.tasks[0]!.taskId;
  await journal.save(modern);
  const uncompacted = await makeGroup(t, "exec-uncompacted", [settledTask(0)]);
  const groups = [uncompacted, modern];

  assert.deepEqual((await journal.archiveClaimants(groups, evictedId)).map((task) => task.taskId), [evictedId]);
  assert.deepEqual(await journal.archiveClaimants(groups, modern.tasks[0]!.taskId), [], "an inline task is not an archive claimant");
  assert.deepEqual(await journal.archiveClaimants(groups, "task-never-held"), [], "a missing archive at the exact path proves no claimant");

  await rm(archivePath(modern, evictedId));
  await mkdir(archivePath(modern, evictedId));
  await assert.rejects(journal.archiveClaimants(groups, evictedId));

  const legacyTasks = settledTasks(LIMIT + 1);
  const legacy = await journal.read(await writeLegacyGroup(t, "exec-legacy-claim", legacyTasks));
  journal.attach(legacy);
  await rm(archivePath(legacy.group, legacyTasks[0]!.taskId));
  await assert.rejects(journal.archiveClaimants([legacy.group], legacyTasks[0]!.taskId),
    /An authenticated archive handle could not be read/);
});

test("the archive walk yields only what authenticates for this execution", async (t) => {
  const journal = journalWith();
  const group = await makeGroup(t, "exec-walk", settledTasks(3));
  const foreign = await makeGroup(t, "exec-foreign", [settledTask(0, "foreign")]);
  assert.deepEqual(await collect(journal, group), [], "a group with no archives yet has nothing to walk");
  await journal.save(group);
  await journal.save(foreign);

  const [tampered, ...intact] = group.tasks.map((task) => task.taskId);
  const body = await readFile(archivePath(group, tampered!), "utf8");
  await writeFile(archivePath(group, tampered!), body.replace("task 0 landed", "task 0 forged"));
  const foreignId = foreign.tasks[0]!.taskId;
  await writeFile(archivePath(group, foreignId), await readFile(archivePath(foreign, foreignId)));
  await writeFile(join(group.root, "tasks", "index.json"), "{}");
  await writeFile(join(group.root, "tasks", "notes.txt"), "not an archive");

  assert.deepEqual((await collect(journal, group)).sort(), intact.sort());
});

async function collect(journal: BackgroundGroupJournal, group: BackgroundExecutionGroup): Promise<string[]> {
  const ids: string[] = [];
  for await (const task of journal.authenticatedArchives(group)) ids.push(task.taskId);
  return ids;
}

test("archive handles are scoped and retired per execution without dropping a save in flight", async (t) => {
  const held = gate();
  let hold = false;
  const journal = journalWith({ beforeWrite: () => hold ? held.hold() : undefined });
  const shared = settledTask(0, "first");
  const first = await makeGroup(t, "exec-first", [shared]);
  const second = await makeGroup(t, "exec-second", [{ ...structuredClone(shared), summary: "second 0 landed" }]);
  await journal.save(first);
  await journal.save(second);
  assert.equal((await journal.loadArchived(first, shared.taskId))?.summary, "first 0 landed");
  assert.equal((await journal.loadArchived(second, shared.taskId))?.summary, "second 0 landed");

  hold = true;
  const saving = journal.save(first);
  await held.reached;
  journal.forget("exec-first");
  assert.equal(journal.handleIds("exec-first").size, 0);
  assert.equal(journal.handleIds("exec-second").size, 1);
  assert.equal(journal.pending, true, "retiring handles must not hide the write from quiescence");
  held.release();
  await saving;
  assert.equal((await readManifest(first)).revision, 2);

  journal.forgetAll();
  assert.equal(journal.handleIds("exec-second").size, 0);
});

// ── Worker dispatch: one slot from claim to settlement ──

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

/** Long enough for every promise reaction that is already due. */
const settleTurns = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A real dispatch and pool around a scripted controller: `owner` is its lifetime,
 * `work` its answers, and `log` what dispatch told it. Workers run until finished.
 */
function dispatchWith(options: { maxWorkers: number; resources: Record<string, number>; work?: Partial<DispatchWork> }) {
  const config: ReviewGateConfig = {
    ...DEFAULT_CONFIG,
    execution: {
      maxWorkers: options.maxWorkers,
      subtaskModelSelection: true,
      workerResources: Object.fromEntries(Object.entries(options.resources).map(([id, maxConcurrent]) =>
        [id, { selection: { source: "external", id: `model-${id}` }, maxConcurrent }])),
    },
  };
  const route = (): ExecutorPoolEntry[] => Object.entries(config.execution!.workerResources!)
    .map(([entryId, { selection, maxConcurrent }]) => ({ entryId, selection, maxConcurrent }));
  const group: BackgroundExecutionGroup = {
    version: GROUP_VERSION, revision: 0, integritySha256: "", executionId: "exec-dispatch", kind: "execute", root: "root", cwd: "cwd",
    createdAt: CREATED_AT, updatedAt: CREATED_AT, peakConcurrency: 0, totalTaskCount: 0, settledArchivedCount: 0, tasks: [],
  };
  const owner: { lifetime: "open" | "detaching" | "shutdown"; epoch: number; restore?: symbol } = { lifetime: "open", epoch: 1 };
  const log: string[] = [];
  const launches = new Map<string, WorkerLaunch & Deferred>();
  const titles = () => [...launches.keys()];
  const activeWorkers = () => dispatch.capacity().activeWorkers;
  const dispatch: WorkerDispatch = new WorkerDispatch({
    config: () => config,
    ownership: {
      lifetime: () => owner.lifetime,
      current: (restore) => ({ epoch: owner.epoch, restore }),
      owns: ({ epoch, restore }) => owner.lifetime === "open" && owner.epoch === epoch
        && (owner.restore === undefined || owner.restore === restore),
    },
    work: {
      queued: () => group.tasks.filter((task) => task.state === "queued").map((task) => ({ group, task })),
      awaitsWorker: ({ task }) => group.tasks.includes(task) && task.state === "queued",
      route,
      refuseRoute: () => undefined,
      preferredEntry: () => undefined,
      settingsDigest: () => "digest",
      launchNotice: () => undefined,
      execute: (launch) => {
        const worker = deferred();
        launch.task.state = "running";
        launches.set(launch.task.definition.title, { ...launch, ...worker });
        return worker.promise;
      },
      runRegistered: () => { log.push("registered"); },
      runRemoved: (task) => { log.push(`removed ${task.definition.title} workers=${activeWorkers()}`); },
      slotFreed: () => { log.push(`freed workers=${activeWorkers()}`); },
      ...options.work,
    },
  });
  return {
    dispatch, config, route, group, owner, log, launches, titles,
    add(title: string, continuation = false): BackgroundTaskRecord {
      const task = newTask({ title, instructions: "work", acceptanceCriteria: ["done"] });
      if (continuation) task.pendingContinuation = { instructions: "more", instructionId: title };
      group.tasks.push(task);
      return task;
    },
    /** Ends one worker as its runner would: the task settles, then the run. */
    async finish(title: string) {
      const launch = launches.get(title)!;
      transitionTaskState(launch.task, "landed");
      launch.resolve();
      await dispatch.run(launch.task.taskId)?.settled;
    },
  };
}

test("a pass fills free slots before it returns and each settlement starts the next task", async () => {
  const h = dispatchWith({ maxWorkers: 2, resources: { a: 1, b: 2 } });
  for (const title of ["one", "two", "three"]) h.add(title);
  void h.dispatch.pump();
  assert.deepEqual(h.titles(), ["one", "two"], "nothing needed a wait, so the caller already sees both launched");
  assert.deepEqual([...h.launches.values()].map(({ lease, runningWorkers }) => [lease.entry.entryId, runningWorkers]), [["a", 1], ["b", 2]]);
  assert.deepEqual(h.dispatch.waiting().map(({ task }) => task.definition.title), ["three"]);
  const { activeWorkers, activePoolLeases, availablePoolSlots, estimatedImmediatelyAvailableSlots } = h.dispatch.capacity();
  assert.deepEqual([activeWorkers, activePoolLeases, availablePoolSlots, estimatedImmediatelyAvailableSlots], [2, 2, 1, 0],
    "a free pool slot is no use while the session limit is reached");

  h.log.length = 0;
  await h.finish("one");
  assert.deepEqual(h.log, ["removed one workers=2", "freed workers=1", "registered"],
    "the run is gone before its slot is, and the slot is free before the next launch");
  assert.equal(h.launches.get("three")!.lease.entry.entryId, "a");
});

test("a releasing task's capacity counts its slot as free only while its run is registered", async () => {
  const h = dispatchWith({ maxWorkers: 1, resources: { a: 1 } });
  const task = h.add("one");
  void h.dispatch.pump();
  task.executorEntryId = "a";
  assert.equal(h.dispatch.capacity().estimatedImmediatelyAvailableSlots, 0);
  assert.equal(h.dispatch.capacity(task).estimatedImmediatelyAvailableSlots, 1);
  await h.finish("one");
  assert.deepEqual(h.dispatch.capacity(task), h.dispatch.capacity());
});

test("a run is registered after its worker's synchronous start and keeps its reports until it settles", async () => {
  const seen: unknown[] = [];
  const worker = deferred();
  const h = dispatchWith({
    maxWorkers: 1, resources: { a: 1 },
    work: {
      execute: ({ task, isRunning }) => {
        seen.push(h.dispatch.run(task.taskId), h.dispatch.isAssigned(task.taskId), isRunning(), h.dispatch.capacity().activeWorkers);
        task.state = "running";
        return worker.promise;
      },
    },
  });
  const { taskId } = h.add("one");
  void h.dispatch.pump();
  assert.deepEqual(seen, [undefined, false, true, 1], "the slot is already counted, but there is no run to report to yet");

  const run = h.dispatch.run(taskId)!;
  const control: ExecutorLiveControl = {
    adapter: "test", generation: 1, capabilities: { steer: true, interrupt: false },
    steer: async () => ({ status: "acknowledged", message: "steered" }),
    interrupt: async () => ({ status: "acknowledged", message: "unused" }),
  };
  run.setControl(control);
  run.reportUnconfirmedClose("first");
  run.reportUnconfirmedClose("later", { keepEarlier: true });
  assert.equal(run.unconfirmedClose, "first");
  run.reportUnconfirmedClose("replaced");
  run.markConflictNotified();
  const again = h.dispatch.run(taskId)!;
  assert.equal(again, run);
  assert.equal(again.control, control, "the adapter's own control is handed on unwrapped");
  assert.deepEqual([again.unconfirmedClose, again.conflictNotified], ["replaced", true]);
  run.setControl(undefined);
  assert.equal(run.control, undefined);

  worker.resolve();
  await run.settled;
  assert.equal(h.dispatch.run(taskId), undefined);
  assert.equal(run.unconfirmedClose, "replaced", "whoever awaited the run can still read its report");
});

test("requests made during a pass run exactly one more pass after it", async () => {
  const lookups: Deferred[] = [];
  const h = dispatchWith({
    maxWorkers: 2, resources: { a: 2 },
    work: {
      preferredEntry: (task) => {
        if (!task.pendingContinuation) return undefined;
        const lookup = deferred();
        lookups.push(lookup);
        return lookup.promise.then(() => "a");
      },
    },
  });
  h.add("waits", true);
  const first = h.dispatch.pump();
  h.add("late");
  await h.dispatch.pump();
  await h.dispatch.pump();
  assert.deepEqual([lookups.length, h.titles()], [1, []], "a second pass never overlaps the first");

  h.group.tasks[0]!.pendingContinuation = undefined;
  h.group.tasks[0]!.state = "interrupted";
  lookups[0]!.resolve();
  await first;
  await settleTurns();
  assert.deepEqual(h.titles(), ["late"]);
  assert.equal(lookups.length, 1);
});

test("a continuation replaced during the worker lookup is not launched from the stale selection", async () => {
  const lookup = deferred();
  const h = dispatchWith({
    maxWorkers: 1, resources: { a: 1, b: 1 },
    work: { preferredEntry: () => lookup.promise.then(() => "b") },
  });
  const task = h.add("again", true);
  const pass = h.dispatch.pump();
  task.pendingContinuation = { instructions: "different", instructionId: "other" };
  lookup.resolve();
  await pass;
  assert.deepEqual(h.titles(), []);
  assert.equal(h.dispatch.capacity().activeWorkers, 0);

  await h.dispatch.pump();
  assert.equal(h.launches.get("again")!.lease.entry.entryId, "b", "the preferred worker wins over route order");
});

test("a task no route can serve is left queued or refused without blocking the others", async () => {
  const refused = deferred();
  const refusals: string[] = [];
  const unroutable = { ...dispatchWith({ maxWorkers: 1, resources: { a: 1 } }).group, executionId: "exec-unroutable" };
  const pinned = newTask({ title: "pinned", instructions: "work", acceptanceCriteria: ["done"] });
  const ordinary = newTask({ title: "ordinary", instructions: "work", acceptanceCriteria: ["done"] });
  const attached = [{ group: unroutable, task: ordinary }, { group: unroutable, task: pinned }];
  const h = dispatchWith({
    maxWorkers: 1, resources: { a: 1 },
    work: {
      queued: () => [...attached, ...h.group.tasks.map((task) => ({ group: h.group, task }))].filter(({ task }) => task.state === "queued"),
      awaitsWorker: ({ task }) => task.state === "queued",
      route: (group) => group === unroutable ? [] : h.route(),
      refuseRoute: ({ task }) => {
        refusals.push(task.definition.title);
        if (task !== pinned) return undefined;
        transitionTaskState(task, "failed");
        return refused.promise;
      },
    },
  });
  h.add("routable");
  const pass = h.dispatch.pump();
  assert.deepEqual([refusals, h.titles()], [["ordinary", "pinned"], []]);
  refused.resolve();
  await pass;
  assert.deepEqual(h.titles(), ["routable"]);
  assert.equal(ordinary.state, "queued");
});

test("a launch notice holds its slot while it is saved and gives it up before a failure is reported", async () => {
  const save = deferred();
  const report = deferred();
  const events: string[] = [];
  const h = dispatchWith({
    maxWorkers: 1, resources: { a: 1 },
    work: {
      launchNotice: ({ task }) => task.pendingContinuation === undefined ? undefined : {
        save: () => { events.push("save"); return save.promise; },
        show: () => { events.push("show"); },
        notShown: () => { events.push("notShown"); },
        notSaved: async (error) => {
          events.push(`notSaved ${(error as Error).message} workers=${h.dispatch.capacity().activeWorkers}`);
          await report.promise;
        },
      },
    },
  });
  h.add("changed", true);
  h.add("plain");
  const pass = h.dispatch.pump();
  assert.deepEqual(events, ["save"]);
  const competing = h.dispatch.reservation();
  assert.throws(() => competing.take("execute", h.route(), ["model-a"]), /session worker limit is full/,
    "an unlaunched claim already counts against the session limit");

  save.reject(new Error("disk full"));
  await settleTurns();
  assert.deepEqual(events, ["save", "notSaved disk full workers=0"]);
  report.resolve();
  await pass;
  assert.deepEqual(h.titles(), ["plain"], "the task is passed over for this pass, and the next one gets its slot");
  assert.equal(h.group.tasks[0]!.state, "queued");
  await h.finish("plain");
  assert.equal(events.filter((event) => event === "save").length, 2, "a later pass considers it again");
});

test("a saved notice that cannot be shown still launches, but never into another owner", async () => {
  for (const ownerChanges of [false, true]) {
    const shown = deferred();
    const events: string[] = [];
    const h = dispatchWith({
      maxWorkers: 1, resources: { a: 1 },
      work: {
        launchNotice: () => ({
          save: async () => undefined,
          show: () => shown.promise,
          notShown: (error) => { events.push((error as Error).message); },
          notSaved: async () => { events.push("notSaved"); },
        }),
      },
    });
    h.add("changed", true);
    const pass = h.dispatch.pump();
    await settleTurns();
    assert.equal(h.dispatch.capacity().activeWorkers, 1);
    if (ownerChanges) h.owner.epoch += 1;
    shown.reject(new Error("no display"));
    await pass;
    assert.deepEqual([h.titles(), events], ownerChanges ? [[], []] : [["changed"], ["no display"]]);
    assert.equal(h.dispatch.capacity().activePoolLeases, ownerChanges ? 0 : 1, "an abandoned claim goes back to the pool");
  }
});

test("only the restore that owns the handoff may dispatch, even behind an active pass", async () => {
  const lookup = deferred();
  const h = dispatchWith({
    maxWorkers: 2, resources: { a: 2 },
    work: { preferredEntry: (task) => task.pendingContinuation ? lookup.promise.then(() => undefined) : undefined },
  });
  const current = Symbol("current restore");
  h.add("old", true);
  const stale = h.dispatch.pump();
  h.owner.epoch += 1;
  h.owner.restore = current;
  h.add("restored");
  await h.dispatch.pump(current);
  // A later ordinary request must not replace the one that names the restore.
  await h.dispatch.pump();
  assert.deepEqual(h.titles(), [], "the old owner's pass still holds the pump");
  h.group.tasks.shift();
  lookup.resolve();
  await stale;
  await settleTurns();
  assert.deepEqual(h.titles(), ["restored"]);

  h.add("fenced");
  await h.dispatch.pump();
  await h.dispatch.pump(Symbol("superseded restore"));
  assert.deepEqual(h.titles(), ["restored"]);
  h.owner.restore = undefined;
  await h.dispatch.pump();
  assert.deepEqual(h.titles(), ["restored", "fenced"]);
});

test("a refused reservation starts nothing and returns what it had claimed", async () => {
  const h = dispatchWith({ maxWorkers: 3, resources: { a: 1, b: 1 } });
  const refusal = (models: Array<string | undefined>) => {
    const reservation = h.dispatch.reservation();
    assert.throws(() => reservation.take("execute", h.route(), models), SubtaskModelRefusal);
    return reservation;
  };
  refusal(["model-a", "model-unknown"]).release();
  refusal(["model-a", "model-b", "model-a", "model-b"]).release();
  assert.equal(h.dispatch.capacity().activeWorkers, 0, "these refusals come before any claim");

  const partial = refusal(["model-b", undefined, "model-a", "model-a"]);
  assert.equal(h.dispatch.capacity().activeWorkers, 2);
  h.add("waiting");
  void h.dispatch.pump();
  assert.deepEqual(h.titles(), [], "a claim is not available to the pump");
  partial.release();
  assert.deepEqual(h.titles(), ["waiting"], "giving claims back lets queued work start at once");
  partial.release();
  assert.equal(h.dispatch.capacity().activeWorkers, 1, "a second release has nothing left to give back");

  h.config.execution!.subtaskModelSelection = false;
  assert.throws(() => h.dispatch.reservation().take("execute", h.route(), ["model-b"]), /selection is off/);
  h.dispatch.reservation().take("execute", h.route(), [undefined]);
});

test("a bound reservation launches on its own worker, and only for a task that can still start", async () => {
  for (const lifetime of ["open", "detaching", "shutdown"] as const) {
    const h = dispatchWith({ maxWorkers: 3, resources: { a: 2, b: 2 } });
    const reservation = h.dispatch.reservation();
    reservation.take("execute", h.route(), ["model-b", undefined, "model-b"]);
    const [chosen, unnamed, stopped] = ["chosen", "unnamed", "stopped"].map((title) => h.add(title));
    assert.deepEqual(reservation.bind(h.group.tasks).map(({ task, entry }) => [task.definition.title, entry.entryId]),
      [["chosen", "b"], ["stopped", "b"]]);
    assert.deepEqual([chosen!, unnamed!, stopped!].map((task) => h.dispatch.isAssigned(task.taskId)), [true, false, true]);
    await h.dispatch.pump();
    assert.deepEqual(h.titles(), ["unnamed"], "the pump leaves bound tasks to their reservation");

    transitionTaskState(stopped!, "interrupted");
    h.owner.lifetime = lifetime;
    h.dispatch.launchReserved(h.group);
    assert.deepEqual(h.titles(), lifetime === "shutdown" ? ["unnamed"] : ["unnamed", "chosen"]);
    assert.equal(h.dispatch.capacity().activeWorkers, lifetime === "shutdown" ? 1 : 2, "an unused claim is returned");
    reservation.release();
    assert.equal(h.dispatch.capacity().activePoolLeases, lifetime === "shutdown" ? 1 : 2, "a launched worker keeps its lease");
  }
});

test("stopping a run asks a capable adapter first, then aborts, and leaves settlement to the worker", async () => {
  for (const interrupt of [true, false]) {
    const h = dispatchWith({ maxWorkers: 1, resources: { a: 1 } });
    const { taskId } = h.add("one");
    void h.dispatch.pump();
    const launch = h.launches.get("one")!;
    const order: string[] = [];
    launch.abort.signal.addEventListener("abort", () => { order.push(`abort ${(launch.abort.signal.reason as Error).message}`); });
    const answer = Promise.resolve({ status: "acknowledged" as const, message: "stopped" });
    const run = h.dispatch.run(taskId)!;
    run.setControl({
      adapter: "test", generation: 1, capabilities: { steer: false, interrupt },
      steer: async () => ({ status: "failed", message: "unused" }),
      interrupt: () => { order.push("interrupt"); return answer; },
    });
    assert.equal(run.stop(new Error("user")), interrupt ? answer : undefined);
    assert.deepEqual(order, interrupt ? ["interrupt", "abort user"] : ["abort user"]);
    assert.equal(launch.isRunning(), false);
    assert.equal(h.dispatch.isRunning(taskId), true, "an aborted worker keeps its slot until it settles");
    await h.finish("one");
    assert.equal(h.dispatch.capacity().activeWorkers, 0);
  }
});

test("stopping every run survives a refused abort and waits for all of them", async () => {
  const h = dispatchWith({ maxWorkers: 2, resources: { a: 2 } });
  h.add("stuck");
  h.add("other");
  void h.dispatch.pump();
  const [stuck, other] = [h.launches.get("stuck")!, h.launches.get("other")!];
  stuck.abort.abort = () => { throw new Error("abort refused"); };
  h.owner.lifetime = "shutdown";
  const refused: unknown[] = [];
  let finished = false;
  const stopping = h.dispatch.stopAll("session_shutdown", (error) => refused.push(error)).then(() => { finished = true; });
  assert.deepEqual(refused.map((error) => (error as Error).message), ["abort refused"]);
  assert.equal((other.abort.signal.reason as Error).message, "session_shutdown");

  await h.finish("other");
  await settleTurns();
  assert.equal(finished, false);
  await h.finish("stuck");
  await stopping;
  assert.deepEqual(h.dispatch.runningTaskIds(), []);
});

test("a retired owner leaves no run, claim, or requested pass to the next one", async () => {
  const lookup = deferred();
  const h = dispatchWith({
    maxWorkers: 3, resources: { a: 3 },
    work: { preferredEntry: (task) => task.pendingContinuation ? lookup.promise.then(() => undefined) : undefined },
  });
  const running = h.add("running");
  void h.dispatch.pump();
  const reservation = h.dispatch.reservation();
  reservation.take("execute", h.route(), ["model-a"]);
  const bound = h.add("bound");
  reservation.bind([bound]);
  h.add("selecting", true);
  const pass = h.dispatch.pump();
  await h.dispatch.pump();

  h.owner.epoch += 1;
  h.dispatch.retire();
  h.group.tasks.length = 0;
  assert.deepEqual([h.dispatch.isRunning(running.taskId), h.dispatch.isAssigned(bound.taskId)], [false, false]);
  assert.equal(h.dispatch.capacity().activeWorkers, 0);
  assert.equal(h.launches.get("running")!.abort.signal.aborted, false, "a forgotten run is not stopped");
  const next = h.add("next owner");
  lookup.resolve();
  await pass;
  await settleTurns();
  assert.deepEqual([h.titles(), next.state], [["running"], "queued"], "the old owner's request does not reach the next one");
  await h.dispatch.pump();
  assert.deepEqual(h.titles(), ["running", "next owner"]);
});

test("a retired worker settling cannot free the current owner's only slot", async () => {
  // Leave model capacity available so only the session limit holds the queue.
  const h = dispatchWith({ maxWorkers: 1, resources: { a: 2 } });
  const old = h.add("retired");
  await h.dispatch.pump();
  const retired = h.dispatch.run(old.taskId)!;
  h.owner.epoch += 1;
  h.dispatch.retire();
  h.group.tasks.length = 0;

  const current = h.add("current");
  const queued = h.add("queued");
  await h.dispatch.pump();
  assert.deepEqual([current.state, queued.state], ["running", "queued"]);
  await h.finish("retired");
  await retired.settled;
  assert.deepEqual(h.dispatch.runningTaskIds(), [current.taskId]);
  assert.equal(h.dispatch.capacity().activeWorkers, 1);
  assert.equal(queued.state, "queued");

  await h.finish("current");
  assert.deepEqual(h.dispatch.runningTaskIds(), [queued.taskId]);
  await h.finish("queued");
  assert.equal(h.dispatch.capacity().activeWorkers, 0);
});

test("changed resources reach waiting failovers and queued work, while a replaced pool starts empty", async () => {
  const h = dispatchWith({ maxWorkers: 4, resources: { a: 1, b: 1 } });
  h.add("first");
  h.add("second");
  void h.dispatch.pump();
  const first = h.launches.get("first")!;
  const granted: string[] = [];
  const failover = h.dispatch.acquireFailover(first.lease, h.route, first.abort.signal).then((lease) => { granted.push(lease!.entry.entryId); });
  h.add("third");
  await h.dispatch.pump();
  assert.deepEqual([granted, h.titles()], [[], ["first", "second"]]);

  h.config.execution!.workerResources!.b!.maxConcurrent = 3;
  h.dispatch.reconfigure();
  await failover;
  assert.deepEqual([granted, h.titles()], [["b"], ["first", "second", "third"]]);

  const wavePool = h.dispatch.failoverPool();
  h.dispatch.replacePool();
  assert.equal(h.dispatch.capacity().activePoolLeases, 0);
  assert.equal(wavePool.tryAcquire(), undefined, "a wave keeps the pool it started with, which is still full");
  assert.ok(h.dispatch.failoverPool().tryAcquire());
});

// ── Restore walk: what one restore established, and what may follow ──

const sourcePath = (name: string) => resolve("restore-walk", name);

function conflictGate(taskId: string, source: string, paths: string[] = ["a.ts"]): PersistedConflictGate {
  return {
    executionId: `exec-${taskId}`, taskId, sourceRoot: sourcePath(source), paths,
    activatedAt: CREATED_AT, manifestPath: sourcePath("manifest.json"), reason: `conflict of ${taskId}`,
  };
}

function legacyBundle(name: string, waveRoot = sourcePath(`wave-${name}`)): ReattachmentBundle {
  return { version: 1, operationId: `op-${name}`, waveId: `wave-${name}`, taskId: `task-${name}`, waveRoot, expectedRevision: 1 };
}

function savedTask(state: BackgroundTaskRecord["state"], fields: Partial<BackgroundTaskRecord> = {}): BackgroundTaskRecord {
  return { ...newTask({ title: "saved", instructions: "work", acceptanceCriteria: ["done"] }), state, ...fields };
}

const emptySnapshot = (): ExecutionAssociationsSnapshot => ({ waveRoots: [], bundles: [], groupRoots: [] });
const NOTHING_DRAINED: RestoreDrainedOwner = { changes: [], groupRoots: new Map(), installedGates: [] };
const classified = (incoming: ExecutionAssociationsSnapshot, complete: boolean): ExecutionRestoreResult =>
  ({ associations: incoming, recovery: { complete, reasons: [], reconciled: 0, truncated: false } });
const SETTLED_FACTS = { authoritative: true, sourceRetired: false, admissionsOpen: false };

/** The phases a walk passes through, each with the events that lead to the next. */
const WALK_STEPS: Array<{ name: string; take: (walk: RestoreWalkStateMachine, incoming: ExecutionAssociationsSnapshot) => void }> = [
  { name: "begin", take: (walk) => { walk.begin(); } },
  { name: "drained", take: (walk) => { walk.drained(NOTHING_DRAINED); } },
  { name: "detached", take: (walk) => { walk.detached(); } },
  { name: "groupsWalked", take: (walk) => { walk.groupsWalked([]); } },
  { name: "bundlesWalked", take: (walk) => { walk.bundlesWalked(); } },
  { name: "gatesInstalled", take: (walk) => { walk.gatesInstalled(false); } },
  { name: "reconciled", take: (walk, incoming) => { walk.reconciled(classified(incoming, true)); } },
  { name: "finish", take: (walk) => { walk.finish(SETTLED_FACTS); } },
];

/** Takes the steps in [from, to). */
function advanceWalk(walk: RestoreWalkStateMachine, incoming: ExecutionAssociationsSnapshot, from: string, to?: string): void {
  const names = WALK_STEPS.map(({ name }) => name);
  for (const step of WALK_STEPS.slice(names.indexOf(from), to === undefined ? undefined : names.indexOf(to))) step.take(walk, incoming);
}

function walkAt(to: string, incoming = emptySnapshot()): RestoreWalkStateMachine {
  const walk = new RestoreWalkStateMachine(incoming);
  advanceWalk(walk, incoming, "begin", to);
  return walk;
}

test("a walk superseded after any step keeps every reference and can neither resume nor act", () => {
  const incoming = { ...emptySnapshot(), groupRoots: [sourcePath("group")], conflictGates: [conflictGate("gated", "a")] };
  for (let taken = 0; taken <= WALK_STEPS.length; taken += 1) {
    const walk = new RestoreWalkStateMachine(incoming);
    for (const step of WALK_STEPS.slice(0, taken)) {
      assert.equal(walk.proceed(true), true);
      step.take(walk, incoming);
    }
    const after = WALK_STEPS[taken - 1]?.name ?? "nothing";
    assert.equal(walk.proceed(false), false, after);
    assert.equal(walk.proceed(true), false, `after ${after}: a lost owner never becomes current again`);
    for (const step of WALK_STEPS) assert.throws(() => step.take(walk, incoming), /superseded/, `${step.name} after ${after}`);
    const outcome = walk.outcome(true);
    assert.deepEqual(outcome.recovery.reasons.map(({ code }) => code), ["restore-superseded"], after);
    assert.equal(outcome.recovery.complete, false);
    assert.deepEqual(outcome.associations, incoming);
  }
});

test("a walk's result is handed out only when it finished under the owner that is still current", () => {
  const incoming = { ...emptySnapshot(), groupRoots: [sourcePath("collected")] };
  const result = classified(emptySnapshot(), true);
  const finished = () => {
    const walk = walkAt("reconciled", incoming);
    walk.reconciled(result);
    walk.finish(SETTLED_FACTS);
    return walk;
  };
  assert.equal(finished().outcome(true), result);
  assert.deepEqual(finished().outcome(false).associations, incoming);
  assert.equal(walkAt("finish", incoming).outcome(true).recovery.complete, false, "a classified but undecided walk proves nothing");
});

test("steps taken out of order are refused and leave the walk where it was", () => {
  for (const [index, { name }] of WALK_STEPS.entries()) {
    const walk = walkAt(name);
    for (const other of WALK_STEPS.filter((step) => step.name !== name)) {
      assert.throws(() => other.take(walk, emptySnapshot()), /Restore walk is in phase/, `${other.name} while ${name} is due`);
    }
    if (name !== "groupsWalked") assert.throws(() => walk.groupNotSaved("root", "late"), /not groups/);
    if (name !== "bundlesWalked") assert.throws(() => walk.deferAdoptionPublication(), /not bundles/);
    WALK_STEPS[index]!.take(walk, emptySnapshot());
  }
});

test("drained changes are reconciled with the snapshot's gates by exact identity", () => {
  const cleared = conflictGate("cleared", "shared");
  const sibling = conflictGate("sibling", "shared", ["b.ts"]);
  const shadowed = conflictGate("shadowed", "pair");
  const winner = conflictGate("winner", "pair");
  const walk = new RestoreWalkStateMachine({
    ...emptySnapshot(), groupRoots: [sourcePath("group")], conflictGates: [sibling, cleared, shadowed, winner],
  });
  assert.deepEqual(walk.begin(), [sourcePath("shared"), sourcePath("pair")], "one reservation per root");

  const carried = conflictGate("carried", "new");
  const undone = conflictGate("undone", "undone");
  const replaced = conflictGate("replaced", "replaced");
  const plan = walk.drained({
    changes: [
      { created: [carried, conflictGate("late", "pair"), conflictGate("foreign", "foreign"), conflictGate("unknown", "unknown"), replaced, undone], cleared: [] },
      // A cleared record is matched by what it says, not by which object says it.
      { created: [], cleared: [structuredClone(cleared), undone] },
    ],
    groupRoots: new Map([
      ...["carried", "late", "replaced", "undone"].map((id) => [`exec-${id}`, sourcePath("group")] as const),
      ["exec-foreign", sourcePath("other group")],
    ]),
    installedGates: [
      { key: sourcePath("new"), gate: structuredClone(carried) },
      { key: sourcePath("replaced"), gate: conflictGate("successor", "replaced") },
    ],
  });
  assert.deepEqual(plan.blockedRoots, [sourcePath("shared"), sourcePath("pair"), sourcePath("new")]);
  assert.deepEqual([...plan.heldGates.values()], [shadowed], "the sibling its root has no room for is held, a cleared one is not");

  const gated = walk.detached();
  assert.deepEqual([...gated].sort(), ["carried", "shadowed", "sibling", "winner"]);
  walk.groupsWalked([]);
  assert.deepEqual(walk.bundlesWalked(), [sibling, winner, carried]);
  walk.gatesInstalled(false);
  assert.equal(walk.evidence().clearedGateIdentities.size, 1, "only a gate the snapshot carried is evidence about it");
  assert.deepEqual([...walk.evidence().collapsedGateRoots], [sourcePath("shared"), sourcePath("pair")]);
});

test("ownership and activity are accounted for separately", () => {
  const unaccounted = { positivelyAbsent: false, reason: "unreadable", stillLive: false };
  const cases: Array<[name: string, observe: (walk: RestoreWalkStateMachine) => void, ownership: boolean, activity: boolean]> = [
    ["nothing to restore", () => undefined, true, true],
    ["a collected group", (walk) => { assert.equal(walk.groupNotAttached("gone", { ...unaccounted, positivelyAbsent: true }), false); }, true, true],
    ["an unreadable group", (walk) => { assert.equal(walk.groupNotAttached("broken", unaccounted), true, "it is announced"); }, false, true],
    ["a live group that lost its record", (walk) => { walk.groupNotAttached("live", { ...unaccounted, positivelyAbsent: true, stillLive: true }); }, true, false],
    ["an unsaved group", (walk) => { walk.groupNotSaved("unsaved", "disk full"); }, false, true],
    ["a refused task", (walk) => { walk.taskRefused(savedTask("paused_recoverable"), "no record", false); }, false, true],
    ["a rejected notice", (walk) => { walk.noticeRejected(new Error("sink")); }, true, true],
  ];
  for (const [name, observe, ownership, activity] of cases) {
    const walk = walkAt("groupsWalked");
    observe(walk);
    advanceWalk(walk, emptySnapshot(), "groupsWalked", "gatesInstalled");
    assert.equal(walk.gatesInstalled(false), activity, `${name}: activity`);
    walk.reconciled(classified(emptySnapshot(), true));
    assert.equal(walk.finish(SETTLED_FACTS).ownershipKnown, ownership, `${name}: ownership`);
  }

  const admitted = walkAt("gatesInstalled");
  assert.equal(admitted.gatesInstalled(true), false, "work the walk never observed leaves both unknown");
  admitted.reconciled(classified(emptySnapshot(), true));
  assert.equal(admitted.finish(SETTLED_FACTS).ownershipKnown, false);
});

test("ownership settles only for a complete, authoritative record with a full roster and no open admission", () => {
  const ownershipKnown = (facts: Partial<typeof SETTLED_FACTS>, complete = true, incoming = emptySnapshot()) => {
    const walk = walkAt("reconciled", incoming);
    walk.reconciled(classified(incoming, complete));
    return walk.finish({ ...SETTLED_FACTS, ...facts }).ownershipKnown;
  };
  assert.equal(ownershipKnown({}), true);
  assert.equal(ownershipKnown({}, false), false);
  assert.equal(ownershipKnown({ authoritative: false }), false);
  assert.equal(ownershipKnown({ sourceRetired: true }), false);
  assert.equal(ownershipKnown({ admissionsOpen: true }), false);
  assert.equal(ownershipKnown({}, true, { waveRoots: [], bundles: [] }), false, "an omitted roster is not an empty one");
});

test("only a bundle nothing accounts for is adopted, and its publication waits for a complete record", () => {
  const collected = { collected: true } as const;
  const surviving = { collected: false, code: "bundle-unrecoverable", detail: "still there" } as const;
  const [normalized, attached, gone, adopted, failed] = ["normalized", "attached", "gone", "adopted", "failed"].map((name) => legacyBundle(name));
  for (const complete of [true, false]) {
    const walk = walkAt("groupsWalked");
    walk.groupNormalized({ operationIds: [normalized!.operationId], claimants: [{ taskId: "task-normalized", waveKey: normalized!.waveRoot }] });
    const claims = walk.groupsWalked([attached!.operationId]);
    assert.deepEqual(claims.normalizedTaskClaimants, [{ taskId: "task-normalized", waveKey: normalized!.waveRoot }]);
    assert.deepEqual([normalized!, attached!, gone!, adopted!].map((bundle) => walk.bundleOutstanding(bundle)), [false, false, true, true]);

    assert.equal(walk.bundleInspected(gone!, collected), false);
    assert.equal(walk.bundleOutstanding(gone!), false, "a repeated reference is not inspected twice");
    assert.equal(walk.bundleInspected(adopted!, surviving), true);
    assert.equal(walk.bundleOutstanding(adopted!), true, "inspecting a bundle does not adopt it");
    walk.deferAdoptionPublication();
    walk.bundleAdopted(adopted!);
    assert.equal(walk.bundleOutstanding(adopted!), false);

    advanceWalk(walk, emptySnapshot(), "bundlesWalked", "reconciled");
    walk.reconciled(classified(emptySnapshot(), complete));
    assert.deepEqual(walk.finish(SETTLED_FACTS), { ownershipKnown: complete, publishAdoption: complete });
  }

  const refused = walkAt("bundlesWalked");
  refused.bundleNotAdopted(failed!, "unreadable operation");
  assert.equal(refused.bundleOutstanding(failed!), true);
  refused.bundlesWalked();
  assert.equal(refused.gatesInstalled(false), true, "a failed adoption attached no live work");
  assert.deepEqual([...refused.evidence().bundleAdoptionFailures.values()], ["unreadable operation"]);
  refused.reconciled(classified(emptySnapshot(), true));
  assert.deepEqual(refused.finish(SETTLED_FACTS), { ownershipKnown: false, publishAdoption: false });
});

test("the last rejected notice is reported with the decision, even when it rejected with nothing", () => {
  const walk = walkAt("groupsWalked");
  walk.noticeRejected(new Error("first"));
  walk.noticeRejected(undefined);
  advanceWalk(walk, emptySnapshot(), "groupsWalked", "finish");
  assert.deepEqual(walk.finish(SETTLED_FACTS), { ownershipKnown: true, publishAdoption: false, rejection: { error: undefined } });
});

test("a newly paused task gets one notice, which never looks beside a live Git child", () => {
  const gated = savedTask("running");
  const incoming = { ...emptySnapshot(), conflictGates: [{ ...conflictGate("gated", "a"), taskId: gated.taskId }] };
  const walk = walkAt("groupsWalked", incoming);
  const pause = (task: BackgroundTaskRecord, refusal?: { reason: string; live: boolean }) => {
    walk.taskRead(task);
    if (refusal) {
      task.restoreRecoveryUnverified = true;
      walk.taskRefused(task, refusal.reason, refusal.live);
    }
    task.state = "paused_recoverable";
    return walk.taskPause(task);
  };
  assert.deepEqual(pause(gated, { reason: "blocked", live: true }), { kind: "lost", route: "conflict", unverified: "blocked" });
  assert.deepEqual(pause(savedTask("queued"), { reason: "git", live: true }), { kind: "stopped", route: "unknown", unverified: "git" });
  assert.deepEqual(pause(savedTask("stopped_for_application_exit")), { kind: "stopped", route: "inspect" },
    "an earlier task's live child says nothing about this one");
  assert.equal(pause(savedTask("paused_recoverable"), { reason: "still unproven", live: false }), undefined, "it was already paused");
  const unchanged = savedTask("queued");
  walk.taskRead(unchanged);
  assert.equal(walk.taskPause(unchanged), undefined);
});

test("a restored task is checked by the verifier its own record calls for", () => {
  const inPlace: Pick<BackgroundTaskRecord, "pendingContinuation" | "commands"> = {
    pendingContinuation: { instructions: "more", instructionId: "c1" },
    commands: [{ instructionId: "c1", action: "continue", actor: "user", text: "more", status: "queued", createdAt: CREATED_AT, inPlace: true }],
  };
  const waveRoot = sourcePath("wave");
  const strict = { action: "verify", inPlace: false, requireVerifiedRestartCheckpoint: true, verifyContinuationAdmission: false };

  assert.equal(checkRestoredTask("execute", savedTask("queued")), undefined, "an undispatched task has nothing to verify");
  assert.equal(checkRestoredTask("execute", savedTask("landed", { waveRoot })), undefined);
  assert.equal(checkRestoredTask("inplace", savedTask("queued", inPlace)), undefined);
  assert.deepEqual(checkRestoredTask("execute", savedTask("running", { waveRoot })), strict);
  for (const lost of [{ bundle: legacyBundle("lost") }, { restoreRecoveryUnverified: true as const }, inPlace]) {
    assert.equal(checkRestoredTask("execute", savedTask("queued", lost))?.action, "refuse", "no wave root anchors it");
  }
  assert.deepEqual(checkRestoredTask("execute", savedTask("queued", { waveRoot, ...inPlace })),
    { ...strict, inPlace: true, requireVerifiedRestartCheckpoint: false });
  assert.deepEqual(checkRestoredTask("execute", savedTask("stopped_for_application_exit", { waveRoot, ...inPlace })),
    { ...strict, requireVerifiedRestartCheckpoint: false }, "a stopped one is re-verified when it restarts");
  assert.deepEqual(checkRestoredTask("execute", savedTask("paused_recoverable", { waveRoot, ...inPlace, restoreRecoveryUnverified: true })),
    { action: "verify", inPlace: true, requireVerifiedRestartCheckpoint: false, verifyContinuationAdmission: true });
  assert.deepEqual(checkRestoredTask("research", savedTask("queued", { pendingContinuation: inPlace.pendingContinuation })),
    { ...strict, requireVerifiedRestartCheckpoint: false }, "research has no execute checkpoint policy");

  assert.match(pauseForRefusedCheck(savedTask("queued", inPlace))!, /pending continuation instruction is preserved/);
  assert.doesNotMatch(pauseForRefusedCheck(savedTask("stopped_for_application_exit"))!, /preserved/);
  assert.equal(pauseForRefusedCheck(savedTask("running")), undefined);
});

test("a restart resumes only what it can, and keeps accepted or lost work for its owner", () => {
  const stopped = (fields: Partial<BackgroundTaskRecord> = {}) => savedTask("stopped_for_application_exit", fields);
  const waveRoot = sourcePath("wave");
  const bundle = legacyBundle("resumed", waveRoot);
  const accepted = { taskResults: [{ acceptedCommitSha: "abc" }] } as unknown as BackgroundTaskRecord["result"];
  const session = { session: {} } as unknown as BackgroundTaskRecord["inplaceResult"];

  assert.equal(restartRestoredTask("execute", stopped({ waveRoot, bundle, result: accepted }))?.action, "retain-accepted");
  const worktree = restartRestoredTask("execute", stopped({ waveRoot, bundle }));
  assert.ok(worktree?.action === "continue" && worktree.admittedFirst);
  assert.match(worktree.instructions, /preserved worktree/);
  const workspace = restartRestoredTask("inplace", stopped({ inplaceResult: session }));
  assert.ok(workspace?.action === "continue" && !workspace.admittedFirst);
  assert.match(workspace.instructions, /were not rolled back/);
  assert.equal(restartRestoredTask("execute", stopped())?.action, "queue");
  assert.equal(restartRestoredTask("execute", stopped({ waveRoot })), undefined, "a wave without a bundle cannot be resumed");
  assert.equal(restartRestoredTask("execute", savedTask("running"))?.action, "pause-lost");
  for (const state of ["queued", "paused_recoverable", "landed", "failed"] as const) {
    assert.equal(restartRestoredTask("execute", savedTask(state)), undefined, state);
  }
});

test("the shared classification prunes only what the walk proved collected", async (t) => {
  const root = await makeRoot(t);
  const [goneGroup, normalizedWave, clearedSource] = ["gone", "wave", "source"].map((name) => join(root, name));
  const cleared = { ...conflictGate("cleared", "unused"), sourceRoot: clearedSource! };
  const incoming: ExecutionAssociationsSnapshot = {
    waveRoots: [normalizedWave!], bundles: [], groupRoots: [goneGroup!], conflictGates: [cleared],
  };
  const classify = async (proven: boolean) => {
    const walk = new RestoreWalkStateMachine(incoming);
    walk.begin();
    walk.drained({ ...NOTHING_DRAINED, changes: proven ? [{ created: [], cleared: [cleared] }] : [] });
    walk.detached();
    walk.groupNotAttached(goneGroup!, { positivelyAbsent: proven, reason: "unreadable", stillLive: false });
    if (proven) walk.groupNormalized({ operationIds: [], claimants: [{ taskId: "settled", waveKey: normalizedWave! }] });
    const claims = walk.groupsWalked([]);
    walk.bundlesWalked();
    walk.gatesInstalled(false);
    // An archive of settled work makes a wave without any claimant unprovable.
    return reconcileExecutionRestore(incoming, emptySnapshot(), walk.evidence(),
      { tasks: [], restoredTaskHandles: [], hasArchivedTasks: true, ...claims });
  };
  const proven = await classify(true);
  assert.deepEqual([proven.recovery.complete, proven.recovery.reconciled, proven.associations], [true, 3, emptySnapshot()]);
  const unproven = await classify(false);
  assert.deepEqual([unproven.recovery.complete, unproven.recovery.reconciled, unproven.associations], [false, 0, incoming]);
});

/** A controller that reports the restore's outside effects, in order. */
function restoringController(cwd: string, log: string[], hooks: {
  notify?: (message: string) => void;
  faults?: BackgroundFaultHooks;
} = {}): BackgroundExecutionController {
  const controller = new BackgroundExecutionController({
    pi: {}, config: boundedScalingConfig(), state: createState(), cwd: () => cwd,
    notify: (message) => {
      log.push(`notice ${/was not restored|could not be durably saved/.exec(message)?.[0] ?? message}`);
      hooks.notify?.(message);
    },
    onAssociationsChanged: (associations) => { log.push(`published gates=${associations.conflictGates?.length ?? 0}`); },
    faults: {
      ...hooks.faults,
      restoreReconciling: (context) => {
        log.push("reconciling");
        return hooks.faults?.restoreReconciling?.(context);
      },
    },
  });
  const dispatch = dispatchInternals(controller);
  const pump = dispatch.pump;
  dispatch.pump = function (this: unknown, ...args: []) {
    log.push("pump");
    return pump.apply(dispatch, args);
  };
  return controller;
}

/** Saves one group with a single undispatched task, as an earlier session left it. */
async function savedRoot(t: TestContext, executionId: string, cwd: string): Promise<string> {
  const group = await makeGroup(t, executionId, [savedTask("queued")]);
  group.cwd = cwd;
  await journalWith().save(group);
  return group.root;
}

test("a rejected durability notice surfaces only after the walk finished and dispatch resumed", async (t) => {
  const cwd = await makeRoot(t);
  const root = await savedRoot(t, "exec-unsaved", cwd);
  const log: string[] = [];
  const sinkFailure = new Error("sink closed");
  const controller = restoringController(cwd, log, {
    notify: () => { throw sinkFailure; },
    faults: { save: () => { throw new Error("disk full"); } },
  });
  try {
    await assert.rejects(controller.restore({ ...emptySnapshot(), groupRoots: [root] }), (error) => error === sinkFailure);
    assert.deepEqual(log, ["notice could not be durably saved", "reconciling", "pump"]);
    assert.equal(controller.inspect("exec-unsaved").tasks[0]?.state, "queued", "the group it could not save stays attached");
  } finally {
    controller.setFaultHooks(undefined);
    await controller.detach();
  }
});

test("a detach during a group's save stops the walk without a late notice, attachment, or dispatch", async (t) => {
  const cwd = await makeRoot(t);
  const groupRoots = [await savedRoot(t, "exec-first", cwd), await savedRoot(t, "exec-second", cwd)];
  const log: string[] = [];
  const saving = gate();
  const controller = restoringController(cwd, log, {
    faults: {
      save: async () => {
        await saving.hold();
        throw new Error("disk full");
      },
    },
  });
  const incoming = { ...emptySnapshot(), groupRoots };
  const restoring = controller.restore(incoming);
  await saving.reached;
  const detaching = controller.detach();
  saving.release();
  const result = await restoring;
  await detaching;
  assert.deepEqual(result.recovery.reasons.map(({ code }) => code), ["restore-superseded"]);
  assert.deepEqual(result.associations, incoming);
  assert.deepEqual(log, []);
  assert.deepEqual(controller.list(), []);
  assert.equal((await readManifest({ root: groupRoots[1]! })).revision, 1, "the second group was never rewritten");
});

test("an adoption is published once, after its gate is installed, and never for an owner that left", async (t) => {
  const cwd = await makeRoot(t);
  const waveRoot = await makeRoot(t);
  const bundle = legacyBundle("adopted", waveRoot);
  const blocking = { ...conflictGate("adopted", "unused"), sourceRoot: cwd, taskId: bundle.taskId };
  const incoming: ExecutionAssociationsSnapshot = { waveRoots: [waveRoot], bundles: [bundle], groupRoots: [], conflictGates: [blocking] };
  const adopted = await makeGroup(t, blocking.executionId, [savedTask("paused_recoverable", { taskId: bundle.taskId, waveRoot, bundle })]);
  adopted.cwd = cwd;
  const restoreWith = async (publishing?: (controller: BackgroundExecutionController) => Promise<void>) => {
    const log: string[] = [];
    const controller: BackgroundExecutionController = restoringController(cwd, log, {
      faults: { publishAssociations: () => publishing?.(controller) },
    });
    // Adoption itself is not under test: this one attaches the group and asks to publish, as the real one does.
    (controller as unknown as {
      resolveOrAdoptTask: (...args: [unknown, unknown, unknown, { publishAdoption: () => Promise<void> }]) => Promise<void>;
    }).resolveOrAdoptTask = async (...[, , , { publishAdoption }]) => {
      log.push("adopting");
      controllerInternals(controller).groups.set(adopted.executionId, structuredClone(adopted));
      await publishAdoption();
    };
    try {
      return { log, result: await controller.restore(incoming) };
    } finally {
      await controller.detach();
    }
  };

  const current = await restoreWith();
  assert.equal(current.result.recovery.complete, true);
  assert.deepEqual(current.log, ["adopting", "reconciling", "published gates=1", "pump"]);

  const superseded = await restoreWith((controller) => controller.detach());
  assert.deepEqual(superseded.log, ["adopting", "reconciling"]);
  assert.deepEqual(superseded.result.recovery.reasons.map(({ code }) => code), ["restore-superseded"],
    "a result settled before the owner left is not handed out");
  assert.deepEqual(superseded.result.associations, incoming);
});
