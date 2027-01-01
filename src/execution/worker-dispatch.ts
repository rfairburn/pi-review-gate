/**
 * Worker dispatch: the one owner of a worker slot from the moment it is claimed
 * until its run settles.
 *
 * - Capacity: the worker-resource pool, the session worker limit, and every
 *   claim on either.
 * - Reservations (#673): the slots one call takes for the models it names.
 * - The pump: a single-flight pass that matches queued tasks to free slots.
 * - Live runs: registration, adapter control, cancellation, and settlement.
 *
 * The controller owns the group registry, every durable task transition, and the
 * owner epoch. Dispatch never decides or saves any of those: it asks through
 * {@linkcode DispatchWork} and {@linkcode DispatchOwnership} and reports what
 * happened to a slot.
 */
import {
  resolvedWorkerResources,
  subtaskModelSelectionEnabled,
  type ExecutorPoolEntry,
  type ReviewGateConfig,
} from "../config";
import type { BackgroundExecutionGroup } from "./background-group-store";
import {
  ExecutorPoolScheduler,
  type ExecutorFailoverPool,
  type ExecutorPoolAssignment,
  type ExecutorPoolLease,
} from "./executor-pool";
import {
  SUBTASK_MODEL_SELECTION_OFF,
  SubtaskModelRefusal,
  subtaskModelChoices,
  subtaskModelRefusal,
  workerModelName,
  type SubtaskModelChoice,
} from "./model-selection";
import type { BackgroundTaskKind, BackgroundTaskRecord } from "./task-state";
import type { ExecutorInteractionAcknowledgement, ExecutorLiveControl } from "./types";

/** One task that may need a worker, with the group it is attached to. */
export interface DispatchRequest {
  readonly group: BackgroundExecutionGroup;
  readonly task: BackgroundTaskRecord;
}

/** The owner one pump pass works for: an attachment epoch, plus the restore that requested it. */
export interface DispatchOwner {
  readonly epoch: number;
  readonly restore?: symbol;
}

/** The controller's owner lifetime, as far as dispatch needs it. */
export interface DispatchOwnership {
  /** A shutdown outranks a detach. */
  lifetime(): "open" | "detaching" | "shutdown";
  current(restore?: symbol): DispatchOwner;
  /**
   * Whether the pump may start queued work for `owner`. False during shutdown,
   * detach, or a restore's owner handoff, except for the exact restore it names.
   * Already-bound reservations use the separate launchReserved checks.
   */
  owns(owner: DispatchOwner): boolean;
}

/**
 * A launch that will not behave like the task's earlier run. It must be durable
 * before the worker starts; showing it is best effort.
 */
export interface LaunchNotice {
  save(): Promise<unknown>;
  show(): unknown;
  notShown(error: unknown): void;
  /** Called after the slot was given back, and only while the task could still start. */
  notSaved(error: unknown): Promise<void>;
}

/** Everything one worker needs to start. */
export interface WorkerLaunch extends DispatchRequest {
  /** Already charged to the pool. The worker may release it early to fail over. */
  readonly lease: ExecutorPoolLease;
  readonly abort: AbortController;
  /** ISO start of this run; separates its incidents from an earlier run's. */
  readonly startedAt: string;
  /** Digest of the settings this launch was approved with. */
  readonly settingsDigest: string;
  /** Running workers in this session, this one included. */
  readonly runningWorkers: number;
  /** True until this run settles or is aborted. */
  isRunning(): boolean;
}

/** The durable decisions and effects dispatch asks the controller for. */
export interface DispatchWork {
  /** Attached queued tasks in dispatch order, including any that already have a worker. */
  queued(): readonly DispatchRequest[];
  /** Still attached and queued. */
  awaitsWorker(request: DispatchRequest): boolean;
  route(group: BackgroundExecutionGroup): readonly ExecutorPoolEntry[];
  /** No route can serve the task. Undefined leaves it queued; otherwise the refusal to wait for. */
  refuseRoute(request: DispatchRequest, owner: DispatchOwner): Promise<void> | undefined;
  /** The worker the task should return to. A promise only when that needs a read. */
  preferredEntry(task: BackgroundTaskRecord): string | undefined | Promise<string | undefined>;
  settingsDigest(): string;
  /** Records and returns what changed since the task's earlier run, if anything did. */
  launchNotice(
    request: DispatchRequest,
    entry: ExecutorPoolEntry,
    preferredEntryId: string | undefined,
    settingsDigest: string,
  ): LaunchNotice | undefined;
  /**
   * Start the worker. Its synchronous part runs before the run is registered.
   * The promise settles with the run; a worker failure is already handled in it.
   */
  execute(launch: WorkerLaunch): Promise<void>;
  runRegistered(): void;
  /** The run is unregistered, but its session slot is still counted. */
  runRemoved(task: BackgroundTaskRecord): void;
  slotFreed(): void;
}

export interface WorkerDispatchPorts {
  /** Live configuration, read at each use. */
  config(): ReviewGateConfig;
  readonly ownership: DispatchOwnership;
  readonly work: DispatchWork;
}

/** What a lifecycle runner reports about the run registered for its task. */
export interface WorkerRunReports {
  /** A materialized conflict gate already notified the owner during this run. */
  readonly conflictNotified: boolean;
  /** The adapter's live control, or undefined once its turn closed. */
  setControl(control: ExecutorLiveControl | undefined): void;
  /**
   * #815/#1202: an owned Git child never confirmed its exit, which no executor
   * operation record may show. An interrupt must not call this writer quiesced.
   */
  reportUnconfirmedClose(message: string, options?: { keepEarlier?: boolean }): void;
  markConflictNotified(): void;
}

/** One registered worker run. */
export interface WorkerRun extends WorkerRunReports {
  readonly startedAt: string;
  readonly control: ExecutorLiveControl | undefined;
  readonly unconfirmedClose: string | undefined;
  /** Resolves after the run gave back its slot. Not proof that its writer is quiesced. */
  readonly settled: Promise<void>;
  /**
   * Ask the adapter to interrupt its turn when it can, then abort the run.
   * Returns the adapter's pending answer, if it was asked.
   */
  stop(reason: Error): Promise<ExecutorInteractionAcknowledgement> | undefined;
}

/** The slots one call takes for the models it names. The caller always ends it with `release`. */
export interface WorkerReservation {
  /**
   * Claim a slot for every named model, or throw a refusal. Synchronous, so the
   * answer cannot change between the check and the claim. A refusal can leave
   * earlier claims held until `release`.
   */
  take(kind: BackgroundTaskKind, route: readonly ExecutorPoolEntry[], models: readonly (string | undefined)[]): void;
  /** Tie each claim to its task, by index, in the same turn the tasks are attached. */
  bind(tasks: readonly BackgroundTaskRecord[]): Array<{ task: BackgroundTaskRecord; entry: ExecutorPoolEntry }>;
  /** Give back every claim that never reached a launch. */
  release(): void;
}

/** Session and pool capacity at one moment. */
export interface WorkerCapacitySnapshot {
  configuredWorkerLimit: number;
  configuredPoolCapacity: number;
  activeWorkers: number;
  activePoolLeases: number;
  availableWorkerSlots: number;
  availablePoolSlots: number;
  estimatedImmediatelyAvailableSlots: number;
}

class RegisteredRun implements WorkerRun {
  private liveControl?: ExecutorLiveControl;
  private closeReport?: string;
  private conflictTold = false;

  constructor(
    private readonly abort: AbortController,
    readonly startedAt: string,
    readonly settled: Promise<void>,
  ) {}

  get control(): ExecutorLiveControl | undefined {
    return this.liveControl;
  }

  get unconfirmedClose(): string | undefined {
    return this.closeReport;
  }

  get conflictNotified(): boolean {
    return this.conflictTold;
  }

  setControl(control: ExecutorLiveControl | undefined): void {
    this.liveControl = control;
  }

  reportUnconfirmedClose(message: string, options?: { keepEarlier?: boolean }): void {
    if (options?.keepEarlier && this.closeReport !== undefined) return;
    this.closeReport = message;
  }

  markConflictNotified(): void {
    this.conflictTold = true;
  }

  stop(reason: Error): Promise<ExecutorInteractionAcknowledgement> | undefined {
    const transport = this.liveControl?.capabilities.interrupt ? this.liveControl.interrupt() : undefined;
    this.cancel(reason);
    return transport;
  }

  cancel(reason: Error): void {
    this.abort.abort(reason);
  }
}

export class WorkerDispatch {
  private pool: ExecutorPoolScheduler;
  /** Runs holding a session slot. A run counts from launch, before it is registered. */
  private active = 0;
  /**
   * Leases held for a task that has not launched yet, by a call that chose a
   * model or by the pump. Each also counts against the session worker limit, so
   * neither can take the other's slot across an await.
   */
  private readonly claims = new Set<ExecutorPoolLease>();
  /** The claims of attached tasks that chose a model; the pump leaves those tasks alone. */
  private readonly bound = new Map<string, ExecutorPoolLease>();
  private readonly runs = new Map<string, RegisteredRun>();
  private pumping = false;
  private pumpRequested = false;
  /** Exact restore whose final pump may be requested behind an active pass. */
  private pumpRequestedRestore?: symbol;

  constructor(private readonly ports: WorkerDispatchPorts) {
    this.pool = new ExecutorPoolScheduler(resolvedWorkerResources(ports.config()));
  }

  // ── Capacity ──

  /** Apply changed worker resources to current and waiting work. */
  reconfigure(): void {
    this.pool.reconfigure(resolvedWorkerResources(this.ports.config()));
    void this.pump();
  }

  /** A restore starts from an unused pool. Runs of an earlier owner keep charging their own. */
  replacePool(): void {
    this.pool = new ExecutorPoolScheduler(resolvedWorkerResources(this.ports.config()));
  }

  /** The pool as it is now. A wave keeps using this one even if a restore replaces it. */
  failoverPool(): ExecutorFailoverPool {
    return this.pool;
  }

  acquireFailover(
    current: ExecutorPoolAssignment,
    routeOf: () => readonly ExecutorPoolEntry[],
    signal: AbortSignal,
  ): Promise<ExecutorPoolLease | undefined> {
    return this.pool.acquireAfterRoute(current, routeOf, signal);
  }

  /** Capacity now, or as if `releasing` had already given back its run's slot. */
  capacity(releasing?: Pick<BackgroundTaskRecord, "taskId" | "executorEntryId">): WorkerCapacitySnapshot {
    const configuredWorkerLimit = this.workerLimit();
    const releasingEntryId = releasing && this.runs.has(releasing.taskId) ? releasing.executorEntryId : undefined;
    const activeWorkers = Math.max(0, this.occupied() - (releasingEntryId ? 1 : 0));
    const pool = this.pool.capacitySnapshot(releasingEntryId);
    const availableWorkerSlots = Math.max(0, configuredWorkerLimit - activeWorkers);
    return {
      configuredWorkerLimit,
      configuredPoolCapacity: pool.totalCapacity,
      activeWorkers,
      activePoolLeases: pool.activeLeases,
      availableWorkerSlots,
      availablePoolSlots: pool.availableSlots,
      estimatedImmediatelyAvailableSlots: Math.min(availableWorkerSlots, pool.availableSlots),
    };
  }

  /** The models a task on this route may name, with their current use. */
  modelChoices(route: readonly ExecutorPoolEntry[]): SubtaskModelChoice[] {
    return subtaskModelChoices(route, (entryId) => this.pool.activeCount(entryId));
  }

  /** Whether a task already has its worker: a registered run or a bound reservation. */
  isAssigned(taskId: string): boolean {
    return this.runs.has(taskId) || this.bound.has(taskId);
  }

  /** Queued tasks that still need a worker. */
  waiting(): DispatchRequest[] {
    return this.ports.work.queued().filter(({ task }) => !this.isAssigned(task.taskId));
  }

  private workerLimit(): number {
    return this.ports.config().execution?.maxWorkers ?? 4;
  }

  /** Session worker slots in use: running workers plus held claims. */
  private occupied(): number {
    return this.active + this.claims.size;
  }

  // ── Reservations (#673) ──

  reservation(): WorkerReservation {
    // Sparse, by task index: a task that names no model has no lease.
    const leases: ExecutorPoolLease[] = [];
    return {
      take: (kind, route, models) => this.claimChosen(kind, route, models, leases),
      bind: (tasks) => {
        const assigned: Array<{ task: BackgroundTaskRecord; entry: ExecutorPoolEntry }> = [];
        leases.forEach((lease, index) => {
          const task = tasks[index]!;
          this.bound.set(task.taskId, lease);
          assigned.push({ task, entry: lease.entry });
        });
        return assigned;
      },
      release: () => {
        let released = false;
        leases.forEach((lease) => {
          // A launched lease is no longer a claim; its run owns it.
          if (!this.claims.delete(lease)) return;
          lease.release();
          released = true;
        });
        if (released) void this.pump();
      },
    };
  }

  private claimChosen(
    kind: BackgroundTaskKind,
    route: readonly ExecutorPoolEntry[],
    models: readonly (string | undefined)[],
    leases: ExecutorPoolLease[],
  ): void {
    const chosen = models.filter((model) => model !== undefined);
    if (chosen.length === 0) return;
    if (!subtaskModelSelectionEnabled(this.ports.config())) {
      throw new SubtaskModelRefusal(`${SUBTASK_MODEL_SELECTION_OFF} Nothing was started or queued.`);
    }
    const choices = this.modelChoices(route);
    const workers = { active: this.occupied(), limit: this.workerLimit() };
    for (const model of chosen) {
      if (!choices.some((choice) => choice.model === model)) {
        throw subtaskModelRefusal({ type: "unknown", model }, kind, choices, workers);
      }
    }
    if (workers.active + chosen.length > workers.limit) {
      throw subtaskModelRefusal({ type: "session-full", requested: chosen.length }, kind, choices, workers);
    }
    for (const [index, model] of models.entries()) {
      if (model === undefined) continue;
      const entry = route.find((candidate) => workerModelName(candidate.selection) === model)!;
      const lease = this.pool.tryAcquireRouteEntry(entry.entryId, route);
      if (!lease) {
        const requested = chosen.filter((candidate) => candidate === model).length;
        throw subtaskModelRefusal({ type: "model-full", model, requested }, kind, choices, workers);
      }
      this.claims.add(lease);
      leases[index] = lease;
    }
  }

  /**
   * Launch already-bound tasks while their group is still attached and they
   * remain queued. Unlike the pump, this can run while detach drains saves,
   * but not after the group is cleared or shutdown begins. Overlapping calls
   * on one group share this: whichever finishes its save first launches them all.
   */
  launchReserved(group: BackgroundExecutionGroup): void {
    const { ownership, work } = this.ports;
    let released = false;
    for (const task of group.tasks) {
      const lease = this.bound.get(task.taskId);
      if (lease === undefined) continue;
      this.bound.delete(task.taskId);
      if (!this.claims.delete(lease)) continue;
      const request = { group, task };
      if (ownership.lifetime() === "shutdown" || !work.awaitsWorker(request)) {
        lease.release();
        released = true;
        continue;
      }
      this.launch(request, lease, work.settingsDigest());
    }
    if (released) void this.pump();
  }

  // ── Pump ──

  /**
   * Launch queued tasks until nothing more fits. Only one pass runs at a time; a
   * request made meanwhile runs one more afterwards. The pass is deliberately
   * one function: it stays synchronous until a task really needs a wait, so an
   * admission can launch its tasks, and end the pass, before it returns.
   */
  async pump(restore?: symbol): Promise<void> {
    const { ownership, work } = this.ports;
    if (ownership.lifetime() !== "open") return;
    if (this.pumping) {
      this.pumpRequested = true;
      if (restore !== undefined) this.pumpRequestedRestore = restore;
      return;
    }
    this.pumping = true;
    // #1442: tasks this pass left queued because their notice was not saved.
    // A later pass considers them again; nothing schedules one for them.
    const passedOver = new Set<BackgroundTaskRecord>();
    const owner = ownership.current(restore);
    const stopping = () => !ownership.owns(owner);
    const needsWorker = (request: DispatchRequest) =>
      work.awaitsWorker(request) && !this.isAssigned(request.task.taskId);
    try {
      const maxWorkers = this.workerLimit();
      while (this.occupied() < maxWorkers) {
        let launched = false;
        for (const request of this.waiting()) {
          const { group, task } = request;
          // An earlier task in this list may have awaited.
          if (passedOver.has(task) || !needsWorker(request)) continue;
          if (stopping()) return;
          const continuation = task.pendingContinuation;
          // Every await below can stop this task, replace its pending work, or
          // detach its group, so each is followed by this check.
          const startable = () => !stopping() && needsWorker(request) && task.pendingContinuation === continuation;
          let route = work.route(group);
          if (route.length === 0) {
            const refusal = work.refuseRoute(request, owner);
            if (refusal) {
              await refusal;
              if (stopping()) return;
            }
            continue;
          }
          const preferred = work.preferredEntry(task);
          const preferredEntryId = preferred instanceof Promise ? await preferred : preferred;
          if (!startable()) {
            if (stopping()) return;
            continue;
          }
          // The lookup may have outlasted a settings change.
          if (continuation) route = work.route(group);
          if (this.occupied() >= this.workerLimit()) break;
          const lease = preferredEntryId && route.some((entry) => entry.entryId === preferredEntryId)
            ? this.pool.tryAcquireRouteEntry(preferredEntryId, route)
            : this.pool.tryAcquireRoute(route);
          if (!lease) continue;
          this.claims.add(lease);
          let claimed = true;
          const release = () => {
            if (!claimed) return;
            claimed = false;
            this.claims.delete(lease);
            lease.release();
          };
          try {
            if (!startable()) {
              if (stopping()) return;
              continue;
            }
            const settingsDigest = work.settingsDigest();
            const notice = work.launchNotice(request, lease.entry, preferredEntryId, settingsDigest);
            if (notice) {
              try {
                await notice.save();
              } catch (error) {
                // Release before reporting so other eligible work can use the
                // slot while this task is passed over for this pass.
                release();
                if (stopping()) return;
                passedOver.add(task);
                if (startable()) {
                  await notice.notSaved(error);
                  if (stopping()) return;
                }
                continue;
              }
              // A successful save can cross a detach or shutdown too. Do not
              // show a stale notice or carry the lease into another owner.
              if (!startable()) {
                if (stopping()) return;
                continue;
              }
              // Hold a display failure until after the same check.
              let displayFailure: { error: unknown } | undefined;
              try {
                await notice.show();
              } catch (error) {
                displayFailure = { error };
              }
              if (!startable()) {
                if (stopping()) return;
                continue;
              }
              if (displayFailure) notice.notShown(displayFailure.error);
            }
            // No await between the last check and here: the claim becomes the
            // run's slot in one synchronous step.
            this.claims.delete(lease);
            this.launch(request, lease, settingsDigest);
            claimed = false;
            launched = true;
            break;
          } finally {
            release();
          }
        }
        if (!launched) break;
      }
    } finally {
      this.pumping = false;
      // A request that survives a completed detach belongs to the current
      // owner: detach clears earlier ones. The new pass reads its own owner.
      if (this.pumpRequested && ownership.lifetime() === "open") {
        const requestedRestore = this.pumpRequestedRestore ?? restore;
        this.pumpRequested = false;
        this.pumpRequestedRestore = undefined;
        void this.pump(requestedRestore);
      }
    }
  }

  // ── Live runs ──

  private launch(request: DispatchRequest, lease: ExecutorPoolLease, settingsDigest: string): void {
    const { work } = this.ports;
    const { taskId } = request.task;
    const abort = new AbortController();
    const startedAt = new Date().toISOString();
    let finished = false;
    this.active += 1;
    const settled = work.execute({
      ...request, lease, abort, startedAt, settingsDigest,
      runningWorkers: this.active,
      isRunning: () => !finished && !abort.signal.aborted,
    }).finally(() => {
      finished = true;
      // The worker owns normal lease release. This is idempotent and covers
      // failures before ownership was handed down.
      lease.release();
      // retire() already returned this slot if the run was forgotten. A new
      // owner may even have registered another run for the same task ID.
      const holdsSlot = this.runs.get(taskId) === run;
      if (holdsSlot) this.runs.delete(taskId);
      work.runRemoved(request.task);
      if (holdsSlot) this.active = Math.max(0, this.active - 1);
      work.slotFreed();
      void this.pump();
    });
    const run = new RegisteredRun(abort, startedAt, settled);
    this.runs.set(taskId, run);
    work.runRegistered();
  }

  /** The run registered for a task, whichever launch registered it. */
  run(taskId: string): WorkerRun | undefined {
    return this.runs.get(taskId);
  }

  isRunning(taskId: string): boolean {
    return this.runs.has(taskId);
  }

  runningTaskIds(): string[] {
    return [...this.runs.keys()];
  }

  /**
   * Abort every run, then wait for all of them. Adapters are not asked first,
   * and one refused abort neither spares nor abandons the other runs.
   */
  stopAll(reason: string, refused: (error: unknown) => void): Promise<unknown> {
    for (const run of [...this.runs.values()]) {
      try {
        run.cancel(new Error(reason));
      } catch (error) {
        refused(error);
      }
    }
    return Promise.allSettled([...this.runs.values()].map((run) => run.settled));
  }

  /**
   * A detached owner keeps no run, claim, or requested pass. Runs still going are
   * forgotten, not stopped, and an active pass ends at its next ownership check.
   */
  retire(): void {
    this.runs.clear();
    this.active = 0;
    for (const lease of this.claims) lease.release();
    this.claims.clear();
    this.bound.clear();
    this.pumpRequested = false;
    this.pumpRequestedRestore = undefined;
  }
}
