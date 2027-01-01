/**
 * Owner lifecycle: the one owner of which session a controller currently works
 * for, and of what may still begin, continue, or settle for it.
 *
 * - The epoch, which a detach advances before it waits for anything.
 * - Transitions: overlapping detaches and restores, shutdown, and their order.
 * - Admissions: Start, recovery, and continuation calls still being validated.
 * - Owner commits: work past an irreversible step, drained before a detach
 *   clears its owner's records and before a shutdown cleans up.
 * - The restore handoff: source roots that stay blocked, and the changes drained
 *   operations made, until the newest restore settles.
 * - The activity revision that every one of these, and every task change, moves.
 *
 * It holds no group, task, or gate and performs no I/O. What a transition does to
 * the controller's records is asked for through {@linkcode OwnerAttachment} and
 * {@linkcode OwnerShutdownWork}, in an order only this module decides. Every
 * answer and every state change is synchronous, so a caller that checks an epoch
 * and then acts in the same turn can never straddle a transition.
 */
import { messageOf } from "../checkpoint/errors";
import type { ConflictGateStore } from "./conflict-gate-store";
import type { GateChanges } from "./recovery-commands";
import type { RestoreGatePlan } from "./restore-walk";
import type { DispatchOwner } from "./worker-dispatch";

/** What a detach does to the attached owner's records, in call order. */
export interface OwnerAttachment {
  /** Keep evidence of everything still owned, while the epoch is still the old one. */
  retain(): void;
  /**
   * In the turn the epoch advanced: cancel what may still be cancelled, and
   * {@linkcode OwnerLifecycle.commit} what may not.
   */
  fence(): void;
  /** Wait for pending saves, then run `finalize` in the turn that found none left. */
  quiesce(finalize: () => void): Promise<void>;
  /**
   * Drop every record of the owner. Nothing is pending. Returns the step that
   * releases what blocked others: it runs once a shutdown no longer applies.
   */
  clear(): () => void;
  /** The detach ended at this activity revision; any later change outdates the evidence. */
  sealed(revision: number): void;
}

export interface OwnerSignals {
  /** Activity may be readable again. */
  readiness(): void;
  /** Only a host that reads activity directly needs this one. */
  hostReadiness(): void;
}

export interface OwnerLifecyclePorts {
  readonly attachment: OwnerAttachment;
  readonly gates: Pick<ConflictGateStore, "reserve" | "replaceHeld" | "clearHeld">;
  readonly signals: OwnerSignals;
}

/** One call being validated. Until it settles, the owner's activity is not known. */
export interface OwnerAdmission {
  /** The epoch it was admitted under. */
  readonly epoch: number;
  /** `reconcile` runs once the admission is gone, before readers are signalled. */
  settle(reconcile?: () => void): void;
}

/** Admissions that may still turn into work, by the identity known so far. */
export interface UnsettledAdmissions {
  readonly taskIds: readonly string[];
  /** A Start is in flight; its tasks have no identity yet. */
  readonly unidentified: boolean;
}

/** What a restore knows about the handoff before it detaches the prior owner. */
export interface RestoreHandoff {
  /** Source roots the incoming gates need. */
  readonly roots: Iterable<string>;
  /** Live change records of operations that already crossed. */
  readonly changes: Iterable<GateChanges>;
  /** Execution id and resolved root of each attached group. */
  readonly groupRoots: Iterable<readonly [executionId: string, root: string]>;
}

/** Everything overlapping restores handed over so far, read once the drain is complete. */
export interface DrainedHandoff {
  readonly changes: ReadonlySet<GateChanges>;
  readonly groupRoots: ReadonlyMap<string, string>;
}

/** One restore, from its call until it returns. */
export interface OwnerRestore {
  /** Lets this restore's own final pump through the restore fence, and no other's. */
  readonly token: symbol;
  /** It is the newest restore, it has detached its predecessor, and nothing detached since. */
  owns(): boolean;
  /**
   * Detach the prior owner. Its roots are blocked first. `select` runs after the
   * drain, just before the prior owner's records are cleared, unless a later
   * detach superseded this one.
   */
  detachPrior(handoff: RestoreHandoff, select: (drained: DrainedHandoff) => RestoreGatePlan): Promise<void>;
  finish(): void;
}

/** Runs a shutdown step whose failure is reported at the end instead of ending the shutdown. */
export type ShutdownAttempt = (step: () => Promise<unknown>) => Promise<void>;

/** What a shutdown does to the owner's records, in call order. */
export interface OwnerShutdownWork {
  /** The owner still admits work. */
  announce(): void;
  /** Nothing is admitted any more: stop every task and wait for every worker and merge. */
  stop(attempt: ShutdownAttempt): Promise<void>;
  /** Owner commits settled: make the remaining records durable and clean up. */
  settle(attempt: ShutdownAttempt): Promise<void>;
}

export class OwnerLifecycle {
  private epochNumber = 0;
  /** Detaches in flight; they can overlap. */
  private detaches = 0;
  private stopping = false;
  /**
   * #682: the newest restore, while it holds the handoff. Superseded restores are
   * only counted in `restores`: they keep activity unknown, but must neither keep
   * the current owner's recovery refused nor its roots blocked.
   */
  private handoffOwner?: symbol;
  private restores = 0;
  private starts = 0;
  private recoveries = 0;
  /** Reserved before recovery's first await, including bundle adoption. */
  private readonly continuations = new Set<string>();
  private readonly commits = new Set<Promise<void>>();
  private activityRevision = 0;
  /** #1415: failures of the newest shutdown, including saves a best-effort caller catches. */
  private shutdownFailures?: unknown[];
  /**
   * #682: shared by overlapping restores until the current handoff settles. A
   * superseding restore still reconciles changes an earlier one already drained,
   * and no root is released before the newest restore installed its gates.
   */
  private readonly handoffChanges = new Set<GateChanges>();
  private readonly handoffGroupRoots = new Map<string, string>();
  private readonly handoffReservations = new Map<string, () => void>();

  constructor(private readonly ports: OwnerLifecyclePorts) {}

  // ── epoch ──

  epoch(): number {
    return this.epochNumber;
  }

  /** A shutdown outranks a detach. A restore does not close its owner. */
  lifetime(): "open" | "detaching" | "shutdown" {
    return this.stopping ? "shutdown" : this.detaches > 0 ? "detaching" : "open";
  }

  shuttingDown(): boolean {
    return this.stopping;
  }

  detachesInFlight(): number {
    return this.detaches;
  }

  /** A detach, or the newest restore before it installed its gates, is in flight. */
  inTransition(): boolean {
    return this.detaches > 0 || this.handoffOwner !== undefined;
  }

  /** `epoch` is the attached owner's and no transition is in flight. A shutdown is not a transition. */
  current(epoch: number): boolean {
    return !this.inTransition() && this.epochNumber === epoch;
  }

  /** `epoch` was not detached. A restore or a shutdown may be in flight. */
  attached(epoch: number): boolean {
    return this.detaches === 0 && this.epochNumber === epoch;
  }

  /** `epoch` may still attach work. A restore in flight does not prevent it. */
  accepts(epoch: number): boolean {
    return !this.stopping && this.attached(epoch);
  }

  dispatchOwner(restore?: symbol): DispatchOwner {
    return { epoch: this.epochNumber, restore };
  }

  /** `owner` is still attached, and no restore other than its own holds the handoff. */
  attachedOwner({ epoch, restore }: DispatchOwner): boolean {
    return this.attached(epoch) && (this.handoffOwner === undefined || this.handoffOwner === restore);
  }

  /** Whether queued work may start for `owner`. Work already bound to a worker is not asked about here. */
  ownsDispatch(owner: DispatchOwner): boolean {
    return !this.stopping && this.attachedOwner(owner);
  }

  // ── activity ──

  revision(): number {
    return this.activityRevision;
  }

  /** Something an activity read depends on changed: every read in progress is outdated. */
  changed(): void {
    this.activityRevision += 1;
  }

  /** No restore, superseded ones included, no detach, and no shutdown is in flight. */
  stable(): boolean {
    return this.restores === 0 && this.detaches === 0 && !this.stopping;
  }

  /** A Start, recovery, or continuation is still being validated. */
  admitting(): boolean {
    return this.starts > 0 || this.recoveries > 0 || this.continuations.size > 0;
  }

  /** Whether what is read from now on still holds: nothing changed, moved, or was admitted. */
  freshness(): () => boolean {
    const revision = this.activityRevision;
    const epoch = this.epochNumber;
    return () => this.activityRevision === revision && this.epochNumber === epoch
      && this.stable() && !this.admitting();
  }

  // ── admissions ──

  requireAccepting(): void {
    if (this.lifetime() !== "open") throw new Error("Application shutdown or controller detach is in progress.");
  }

  requireNoContinuation(taskId: string): void {
    if (this.continuations.has(taskId)) throw new Error(`Task ${taskId} has a continuation admission in progress.`);
  }

  unsettledAdmissions(): UnsettledAdmissions {
    return { taskIds: [...this.continuations], unidentified: this.starts > 0 };
  }

  /** The call itself decides when a closed owner refuses it; it counts as activity until then. */
  admitStart(): OwnerAdmission {
    this.starts += 1;
    return this.admission(() => { this.starts -= 1; });
  }

  admitRecovery(): OwnerAdmission {
    this.recoveries += 1;
    return this.admission(() => { this.recoveries -= 1; });
  }

  /** Reserves the task against an overlapping continuation or force-merge. */
  admitContinuation(taskId: string): OwnerAdmission {
    this.requireAccepting();
    this.requireNoContinuation(taskId);
    this.continuations.add(taskId);
    return this.admission(() => { this.continuations.delete(taskId); });
  }

  private admission(release: () => void): OwnerAdmission {
    this.changed();
    // #682: a host read already past its entry check would fail with nothing
    // newer to supersede it, so the host reads again.
    this.ports.signals.hostReadiness();
    let settled = false;
    return {
      epoch: this.epochNumber,
      settle: (reconcile) => {
        if (settled) return;
        settled = true;
        release();
        this.changed();
        reconcile?.();
        this.ports.signals.readiness();
      },
    };
  }

  // ── owner commits ──

  /**
   * Register work that crossed an irreversible step. Call it in the turn of the
   * epoch check that allowed the work: a detach then either refuses it or drains
   * it, never neither.
   */
  commit<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(() => undefined, () => undefined);
    this.commits.add(settled);
    void settled.then(() => this.commits.delete(settled));
    return operation;
  }

  /** Commits registered while draining are drained too. */
  private async drainCommits(): Promise<void> {
    while (this.commits.size > 0) await Promise.allSettled([...this.commits]);
  }

  // ── detach ──

  /**
   * Detach without a successor. It settles the handoff of a restore it
   * supersedes, so that restore's roots are released even while it is still
   * waiting for something.
   */
  detach(): Promise<void> {
    const superseded = this.handoffOwner;
    return this.runDetach(() => {
      if (superseded !== undefined) this.settleHandoff(superseded);
      // #781: the next owner derives its held gates from its own record.
      this.ports.gates.clearHeld();
    });
  }

  /** `beforeClear` runs only while this is still the latest detach. */
  private async runDetach(beforeClear: () => void): Promise<void> {
    const { attachment, signals } = this.ports;
    this.changed();
    attachment.retain();
    this.detaches += 1;
    const epoch = ++this.epochNumber;
    attachment.fence();
    try {
      // #682: crossed operations finish against their own owner's records, so
      // the next owner never has a gate replaced or forgotten by them. Await
      // only when there is one: an extra turn here would be a gap in which
      // another operation could attach work.
      if (this.commits.size > 0) await this.drainCommits();
      await attachment.quiesce(() => {
        if (this.epochNumber === epoch) beforeClear();
        const release = attachment.clear();
        this.changed();
        this.stopping = false;
        release();
      });
    } finally {
      this.detaches -= 1;
      // #682: a host read during the detach could only be incomplete, and
      // nothing else signals once it ended.
      signals.hostReadiness();
    }
    attachment.sealed(this.activityRevision);
  }

  // ── restore ──

  /** Supersedes any earlier restore. */
  beginRestore(): OwnerRestore {
    const token = Symbol("owner-restore");
    let attachedEpoch: number | undefined;
    let finished = false;
    this.restores += 1;
    this.changed();
    this.handoffOwner = token;
    return {
      token,
      owns: () => attachedEpoch !== undefined && this.accepts(attachedEpoch) && this.handoffOwner === token,
      detachPrior: (handoff, select) => {
        if (attachedEpoch !== undefined || finished) throw new Error("A restore detaches its prior owner exactly once.");
        for (const root of handoff.roots) this.reserve(root);
        for (const changes of handoff.changes) this.handoffChanges.add(changes);
        for (const [executionId, root] of handoff.groupRoots) this.handoffGroupRoots.set(executionId, root);
        const detached = this.runDetach(() => {
          const plan = select({ changes: this.handoffChanges, groupRoots: this.handoffGroupRoots });
          for (const root of plan.blockedRoots) this.reserve(root);
          // #781: replaced, not merged: this owner's clearance must never be
          // refused because of an earlier owner's task.
          this.ports.gates.replaceHeld(plan.heldGates);
        });
        attachedEpoch = this.epochNumber;
        return detached;
      },
      finish: () => {
        if (finished) return;
        finished = true;
        this.restores -= 1;
        this.settleHandoff(token);
        // The revision stays: a completed detach sealed it for later readers.
        this.ports.signals.readiness();
      },
    };
  }

  /** One hold per root, shared by overlapping restores. */
  private reserve(root: string): void {
    if (this.handoffReservations.has(root)) return;
    this.handoffReservations.set(root, this.ports.gates.reserve(root, "Conflict gate restore in progress."));
  }

  /** Only the restore that still holds the handoff settles it. */
  private settleHandoff(token: symbol): void {
    if (this.handoffOwner !== token) return;
    this.handoffOwner = undefined;
    for (const release of this.handoffReservations.values()) release();
    this.handoffReservations.clear();
    this.handoffChanges.clear();
    this.handoffGroupRoots.clear();
  }

  // ── shutdown ──

  /** Finishes every step it can, then throws what failed. The next detach reopens the owner. */
  async shutdown(work: OwnerShutdownWork): Promise<void> {
    const failures: unknown[] = [];
    this.shutdownFailures = failures;
    const attempt: ShutdownAttempt = async (step) => {
      try {
        await step();
      } catch (error) {
        this.recordShutdownFailure(error);
      }
    };
    try {
      work.announce();
      this.stopping = true;
      await work.stop(attempt);
      // #682: a clearance already committing settles before cleanup, so a
      // cleared gate is never persisted for a group that cleanup then removes.
      await attempt(() => this.drainCommits());
      await work.settle(attempt);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          `Application shutdown completed with ${failures.length} failures: ${failures.map(messageOf).join("; ")}`,
        );
      }
    } finally {
      if (this.shutdownFailures === failures) this.shutdownFailures = undefined;
    }
  }

  /** Each error once. Ignored when no shutdown is in flight. */
  recordShutdownFailure(error: unknown): void {
    if (this.shutdownFailures && !this.shutdownFailures.includes(error)) this.shutdownFailures.push(error);
  }
}
