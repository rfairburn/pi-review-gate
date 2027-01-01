/**
 * Manual recovery commands: the one owner of a ForceMerge or MarkClean call from
 * its admission until its evidence is settled.
 *
 * - Force-merge requests: registration, cancellation while they wait, the
 *   crossing into the source workspace, and the landed or conflicted outcome.
 * - Mark-clean clearances: their order, validation, and commit.
 * - The gates either command installed or cleared while it was still running.
 *
 * The controller owns the group registry, the owner epoch, and the one set of
 * owner commits that detach and shutdown drain. It resolves a merge target and
 * refuses kinds and live writers before it hands the target over. This module
 * asks for the controller's authority through {@linkcode RecoveryOwner} and for
 * its records through {@linkcode RecoveryRecords}; nobody outside reads or
 * changes a request.
 */
import { createWorkspaceSnapshot } from "../capture";
import { GitCheckpointError, messageOf } from "../checkpoint/errors";
import type { ReviewGateConfig } from "../config";
import { activeExchangeBaseline, type ReviewGateState } from "../state";
import { transitionTask } from "./application-log";
import type { BackgroundFaultContext, BackgroundFaultHooks, BackgroundInspection } from "./background-controller";
import type { BackgroundExecutionGroup } from "./background-group-store";
import { conflictGatePrompt, type ConflictGate, type ConflictGateEntry, type ConflictGateStore } from "./conflict-gate-store";
import { materializeLandingConflicts } from "./conflict-materialization";
import {
  EFFECT_GUARD_FORCE_MERGE_REVOKED,
  EFFECT_GUARD_MARK_CLEAN_REVOKED,
  effectGuardCurrent,
  requireEffectGuard,
  type ControllerEffectGuard,
} from "./effect-guard";
import {
  captureSalvageSource,
  describeSalvageSource,
  identifyWorkBeyondCheckpoint,
  landedReviewStatusOf,
  recordSalvageProvenanceIncident,
  resolveUnverifiedForceMergeBundle,
  salvageProvenanceFor,
  type ForceMergeLandingSource,
} from "./force-merge-salvage";
import { inspectOperation, resolveLandingBase, type OperationInspection } from "./operation-actions";
import type { ParentCheckpointLedger } from "./parent-checkpoint-ledger";
import { sourceMutationCoordinator } from "./source-mutation-lease";
import {
  finalRuntime,
  finalRuntimeLines,
  isToolResultConfirmedCompletionWake,
  type SubtaskWakeActor,
} from "./subtask-notifications";
import type { LifecycleActivity, LifecycleBookkeeping, LifecycleIndicator, LifecyclePersistence } from "./task-lifecycle-services";
import { taskTiming, type BackgroundCommandRecord, type BackgroundTaskRecord } from "./task-state";
import type { WakeDelivery } from "./wake-delivery";
import { waveLineageOf } from "./wave-commits";
import { executeWaveLanding, planWaveLanding, type LandingPlan } from "./wave-landing";
import { readWaveCaptureRecord, type WaveCaptureResult } from "./wave-repository";
import { pinCommit } from "./wave-worktrees";

/**
 * #682: fixed force-merge refusal when only another owner's conflict gate
 * blocks the source workspace. It deliberately carries no foreign task id,
 * path, or reason.
 */
const FOREIGN_CONFLICT_GATE_REFUSAL = "Force-merge refused: the source workspace is blocked by an active conflict gate held outside this session; nothing was merged. Retry after that gate is cleared.";
/** #682 owner-transition (detach or restore) refusals: fixed text that names no other owner's state. */
export const OWNER_TRANSITION_FORCE_MERGE_REFUSAL = "Force-merge refused: the owning session is changing (detach or restore in progress); nothing was merged.";
const OWNER_TRANSITION_FORCE_MERGE_CANCELLED = "Force-merge cancelled: the owning session changed while the merge waited for source workspace access; no checkpoint landed and the main workspace is unchanged.";
const OWNER_TRANSITION_MARK_CLEAN_REFUSAL = "Mark-clean refused: the owning session changed (detach or restore) before validated conflict resolution could be committed; no conflict gate or task was changed. Inspect the current gates and retry.";
const FORCE_MERGE_SETTLING_MARK_CLEAN_REFUSAL = "Mark-clean refused: a force-merge is still recording its conflict outcome; no conflict gate or task was changed. Await its outcome and retry.";
const SHUTDOWN_MARK_CLEAN_REFUSAL = "Mark-clean refused: application shutdown is in progress; no conflict gate or task was changed.";
/** What a force-merge that never entered the source workspace leaves on its task. */
const CANCELLED_WHILE_WAITING_SUMMARY = "Force-merge was cancelled while waiting for source workspace access; no checkpoint landed and the main workspace is unchanged.";

export interface BackgroundForceMergeInput {
  executionId?: string;
  taskId?: string;
  mergeAnyhow: boolean;
  instructionId: string;
  /** #117: the invoking actor decides completion-wake delivery (see isToolResultConfirmedCompletionWake). */
  actor: SubtaskWakeActor;
}

/** Per-landed-task aggregate folded into a mark-clean result (#117). */
export interface BackgroundMarkCleanAggregate {
  executionId: string;
  taskId: string;
  /** Group aggregate lines built by the shared completion formatter. */
  aggregate: string;
  /** #228: the landed task's final runtime; absent when none was recorded. */
  runtime?: string;
}

export interface BackgroundMarkCleanResult {
  /** Call-local evidence only; never a claim about the restored snapshot. */
  durabilityWarning?: string;
  cleared: boolean;
  paths: string[];
  /**
   * #117: group aggregates folded into this result for landed tasks whose
   * completion wakes were suppressed because the model's direct tool result
   * already confirms them. Absent when no aggregate is folded in (user-actor
   * invocations keep their per-task completion wakes).
   */
  completionAggregates?: BackgroundMarkCleanAggregate[];
}

/** One attached task, and the group record it is attached to. */
export interface RecoveryTask {
  readonly group: BackgroundExecutionGroup;
  readonly task: BackgroundTaskRecord;
}

/** A task the controller resolved and may merge, and the owner epoch it was resolved under. */
export interface ForceMergeTarget extends RecoveryTask {
  readonly epoch: number;
}

/**
 * #682: the exact conflict gates one crossed command installed or cleared. The
 * arrays keep changing until that command settles. A restore reads them again
 * after the drain and reconciles them with its incoming snapshot.
 */
export interface GateChanges {
  readonly created: readonly ConflictGate[];
  readonly cleared: readonly ConflictGate[];
}

/** How far a force-merge got: it changed nothing, or it entered the source workspace. */
export type ForceMergeReach = "cancelled" | "crossed";

/** The controller's owner lifetime, as far as a recovery command needs it. */
export interface RecoveryOwner {
  epoch(): number;
  /** `epoch` is still the attached owner's, and no owner transition is in flight. */
  current(epoch: number): boolean;
  /** A detach, or the current restore, is in flight. */
  inTransition(): boolean;
  shuttingDown(): boolean;
  /** This exact group object is still attached; a later owner's same-id group is not. */
  attached(group: BackgroundExecutionGroup): boolean;
  /**
   * Register work that detach and shutdown must drain. Call it in the same
   * synchronous turn as the epoch check that allowed the work.
   */
  commit<T>(operation: Promise<T>): Promise<T>;
  /** A request was registered, or was removed after it settled. */
  mergeChanged(task: BackgroundTaskRecord, at: "admitted" | "settled"): void;
}

/** The controller's task records, as far as a recovery command needs them. */
export interface RecoveryRecords extends LifecyclePersistence {
  find(executionId: string, taskId: string): RecoveryTask | undefined;
  /**
   * Recover the task's durable association, tolerating a checkpoint that does
   * not verify. `beforeUpdate` runs immediately before the first task update.
   */
  recoverAssociation(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, beforeUpdate: () => void): Promise<void>;
  inspect(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): BackgroundInspection;
  /**
   * #117: the group aggregate a suppressed completion wake would have conveyed,
   * built by the formatter the wake path uses.
   */
  completionAggregate(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): string;
}

/** Settings and review state that can be replaced while a command runs: read at each use. */
export interface RecoveryLiveState {
  config(): ReviewGateConfig;
  parentState(): ReviewGateState;
  faults(): BackgroundFaultHooks | undefined;
}

export interface RecoveryCommandsDeps {
  readonly gates: ConflictGateStore;
  readonly ledger: ParentCheckpointLedger;
  readonly wakes: Pick<WakeDelivery, "wake" | "suppressWake">;
  readonly owner: RecoveryOwner;
  readonly records: RecoveryRecords;
  readonly activity: LifecycleActivity;
  readonly bookkeeping: LifecycleBookkeeping;
  readonly indicator: LifecycleIndicator;
  readonly live: RecoveryLiveState;
}

interface GateChangeLog extends GateChanges {
  readonly created: ConflictGate[];
  readonly cleared: ConflictGate[];
}

type ForceMergePhase =
  /** Registered; nothing durable records it yet. */
  | { readonly kind: "admitted" }
  /** Its command is on the task. It may still be cancelled and has changed no workspace. */
  | { readonly kind: "recorded"; readonly command: BackgroundCommandRecord }
  /** It holds the source lease and settles under the owner that admitted it. */
  | { readonly kind: "crossed"; readonly command: BackgroundCommandRecord };

/** One force-merge call: not a runtime task, but cancellable until it crosses. */
class ForceMergeRequest {
  /** Resolves once the merge settled and its durable outcome was saved. */
  readonly done: Promise<ForceMergeReach>;
  readonly changes: GateChangeLog = { created: [], cleared: [] };
  private readonly abort = new AbortController();
  private phase: ForceMergePhase = { kind: "admitted" };
  private cancellationFinalized = false;
  private resolveDone!: (reach: ForceMergeReach) => void;

  constructor(
    readonly group: BackgroundExecutionGroup,
    readonly task: BackgroundTaskRecord,
    /** Crossing requires this epoch to still be current. */
    readonly epoch: number,
  ) {
    this.done = new Promise((resolveDone) => { this.resolveDone = resolveDone; });
  }

  get crossed(): boolean {
    return this.phase.kind === "crossed";
  }

  /** Cancelled before it ever entered the source workspace. */
  get cancelledWaiting(): boolean {
    return !this.crossed && this.abort.signal.aborted;
  }

  /** An owner transition already recorded this cancellation on the original attachment. */
  get cancellationRecorded(): boolean {
    return this.cancellationFinalized;
  }

  /** Ends the source-lease wait. */
  get signal(): AbortSignal {
    return this.abort.signal;
  }

  /** The first reason wins. A crossed request settles regardless. */
  cancel(reason: Error): void {
    if (!this.crossed) this.abort.abort(reason);
  }

  throwIfCancelled(): void {
    if (this.cancelledWaiting) throw this.abort.signal.reason;
  }

  record(command: BackgroundCommandRecord): void {
    if (this.phase.kind !== "admitted") throw new Error(`Force-merge ${command.instructionId} was already recorded.`);
    this.task.commands.push(command);
    this.phase = { kind: "recorded", command };
  }

  /** The irreversible step. Past it the merge may change the source workspace. */
  cross(): void {
    if (this.phase.kind !== "recorded" || this.abort.signal.aborted) throw new Error("Only a recorded, uncancelled force-merge can enter the source workspace.");
    this.phase = { kind: "crossed", command: this.phase.command };
  }

  /**
   * Hand a cancelled request's still-queued command to the owner transition that
   * finalizes it. The request itself then records nothing further.
   */
  takeCancelledCommand(): BackgroundCommandRecord | undefined {
    if (!this.cancelledWaiting || this.phase.kind === "admitted" || this.phase.command.status !== "queued") return undefined;
    this.cancellationFinalized = true;
    return this.phase.command;
  }

  settle(): void {
    this.resolveDone(this.crossed ? "crossed" : "cancelled");
  }
}

/** The parent review as it was before a merge, for the checkpoint after it. */
interface ParentBefore {
  readonly reviewWindowId: number | undefined;
  readonly baseline: ReturnType<typeof activeExchangeBaseline>;
  readonly changes: Parameters<ParentCheckpointLedger["landingParentGuard"]>[1];
}

/** A merge that crossed into the source workspace, with everything its outcome records. */
interface EnteredMerge {
  readonly request: ForceMergeRequest;
  readonly command: BackgroundCommandRecord;
  readonly actor: SubtaskWakeActor;
  readonly source: ForceMergeLandingSource;
  readonly commitSha: string;
  readonly checkpoint: OperationInspection["record"]["checkpoint"];
  readonly parent: ParentBefore;
  readonly capture: WaveCaptureResult;
  readonly plan: LandingPlan;
}

export class RecoveryCommands {
  private readonly merges = new Map<string, ForceMergeRequest>();
  /** Serializes mark-clean calls (see markClean). */
  private clearanceTail: Promise<void> = Promise.resolve();
  /** Gate changes of the mark-clean commits currently in flight. */
  private readonly clearances = new Set<GateChanges>();

  constructor(private readonly deps: RecoveryCommandsDeps) {}

  // ── questions ──

  /** This task has a force-merge that has not settled, or that its owner has not forgotten. */
  isMerging(taskId: string): boolean {
    return this.merges.has(taskId);
  }

  mergingTaskIds(): readonly string[] {
    return [...this.merges.keys()];
  }

  /**
   * #682: gate changes of every command that crossed its irreversible boundary
   * and has not settled. These are the live records, not copies.
   */
  crossedGateChanges(): readonly GateChanges[] {
    return [
      ...[...this.merges.values()].filter((request) => request.crossed).map((request) => request.changes),
      ...this.clearances,
    ];
  }

  // ── lifecycle ──

  /**
   * Cancel this task's force-merge if it has not entered the source workspace.
   * Undefined when there is nothing to cancel. Otherwise the cancellation is
   * delivered in this same synchronous turn, and the promise reports once the
   * merge settled whether it was cancelled or had already crossed.
   */
  cancelWaiting(taskId: string, reason: Error): Promise<ForceMergeReach> | undefined {
    const request = this.merges.get(taskId);
    if (!request || request.crossed) return undefined;
    request.cancel(reason);
    return request.done;
  }

  /** Shutdown: cancel every waiting merge. One refusal never skips the others. */
  cancelAll(reason: Error, onError: (error: unknown) => void): void {
    for (const request of [...this.merges.values()]) {
      try {
        request.cancel(reason);
      } catch (error) {
        onError(error);
      }
    }
  }

  /** Every force-merge registered now has settled and saved its outcome. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.merges.values()].map((request) => request.done));
  }

  /**
   * Owner transition, in the turn that advances the epoch: cancel every merge
   * still waiting (it has changed nothing and must never enter the workspace
   * under a later owner), and register every crossed merge as an owner commit
   * to drain.
   */
  fenceOwner(): void {
    for (const request of this.merges.values()) {
      if (request.crossed) {
        void this.deps.owner.commit(request.done);
        continue;
      }
      request.cancel(new Error(OWNER_TRANSITION_FORCE_MERGE_CANCELLED));
      this.finalizeCancellation(request);
    }
  }

  /**
   * The detached owner's state was cleared. A merge still settling removes only
   * itself, and a clearance still queued or validating refuses on its epoch, so
   * the next owner never waits behind either.
   */
  forgetOwner(): void {
    this.merges.clear();
    this.clearanceTail = Promise.resolve();
  }

  /**
   * Finalize a cancelled merge's durable record on its ORIGINAL attachment while
   * that attachment still exists: detach has not cleared it yet, and awaits this
   * save. This never waits for the request, which may still be in read-only
   * inspection. Once the attachment is gone the request records nothing, so its
   * command is never left queued and never reaches the next owner.
   */
  private finalizeCancellation(request: ForceMergeRequest): void {
    const { group, task } = request;
    const command = this.deps.owner.attached(group) ? request.takeCancelledCommand() : undefined;
    if (!command) return;
    command.status = "failed";
    command.error = OWNER_TRANSITION_FORCE_MERGE_CANCELLED;
    task.summary = CANCELLED_WHILE_WAITING_SUMMARY;
    task.error = undefined;
    this.deps.activity.add(task, "force_merge", task.summary);
    // Registered synchronously, so detach's save-tail quiescence awaits it.
    void this.deps.records.save(group).catch(() => undefined);
  }

  // ── force-merge ──

  /**
   * Admit one force-merge of a target the controller resolved in this same
   * synchronous turn. The guard is checked before the association backfill's
   * first task update, before the command is recorded, before each source
   * preparation, before the source lease is requested, and at the crossing.
   */
  async forceMerge(
    target: ForceMergeTarget,
    input: Pick<BackgroundForceMergeInput, "instructionId" | "actor">,
    guard?: ControllerEffectGuard,
  ): Promise<BackgroundInspection> {
    const { owner, records } = this.deps;
    const { group, task, epoch } = target;
    if (task.commands.some((command) => command.instructionId === input.instructionId)) return records.inspect(group, task);
    if (this.merges.has(task.taskId)) {
      throw new Error(`Task ${task.taskId} already has a force-merge in progress; await its outcome before retrying.`);
    }
    // Register before any await so shutdown or a later interrupt can always
    // cancel the request while it waits for source workspace access, instead
    // of blocking indefinitely behind another mutation or conflict gate.
    const request = new ForceMergeRequest(group, task, epoch);
    // #682: a request arriving during an owner transition (detach, or a
    // restore still attaching groups and installing gates) stays visible to
    // the activity/ownership census as admitted work, but is cancelled
    // before anything else happens: it records no command, never requests
    // the source lease, and so can never mutate the workspace or replace a
    // gate the transition is about to install.
    if (owner.inTransition()) request.cancel(new Error(OWNER_TRANSITION_FORCE_MERGE_REFUSAL));
    this.merges.set(task.taskId, request);
    owner.mergeChanged(task, "admitted");
    try {
      return await this.runForceMerge(request, input, guard);
    } finally {
      // Exact identity: after an owner transition the map may already hold a
      // later owner's merge for the same task id.
      if (this.merges.get(task.taskId) === request) this.merges.delete(task.taskId);
      owner.mergeChanged(task, "settled");
      request.settle();
    }
  }

  /** #682: a step after an await continues only for the admitting owner and its exact attachment. */
  private requireOriginalOwner({ group, epoch }: ForceMergeRequest): void {
    if (!this.deps.owner.current(epoch) || !this.deps.owner.attached(group)) {
      throw new Error(OWNER_TRANSITION_FORCE_MERGE_CANCELLED);
    }
  }

  /**
   * #682: source preparation is not read-only — it can create a commit and
   * pin a candidate ref in the retained wave repository. It starts only for
   * the original owner and is registered (in the same synchronous turn) as
   * an owner commit, so an owner transition drains it under this owner
   * instead of letting the ref appear after the next owner attached. The
   * source lease wait is deliberately NOT tracked: it stays cancellable.
   */
  private prepareSource<T>(request: ForceMergeRequest, guard: ControllerEffectGuard | undefined, prepare: () => Promise<T>): Promise<T> {
    this.requireOriginalOwner(request);
    // #682: a revoked caller never starts preparation; once started it is a
    // tracked commit and runs to completion.
    requireEffectGuard(guard, EFFECT_GUARD_FORCE_MERGE_REVOKED);
    return this.deps.owner.commit(Promise.resolve().then(async () => {
      const prepared = await prepare();
      await this.deps.live.faults()?.forceMergeSourcePrepared?.(faultContext(request));
      return prepared;
    }));
  }

  /** Save a refusal of a recorded request that never requested the source lease. The caller throws it. */
  private saveRefusal(request: ForceMergeRequest, command: BackgroundCommandRecord, message: string): Promise<unknown> {
    command.status = "failed";
    command.error = message;
    return this.deps.records.save(request.group);
  }

  private async runForceMerge(
    request: ForceMergeRequest,
    input: Pick<BackgroundForceMergeInput, "instructionId" | "actor">,
    guard: ControllerEffectGuard | undefined,
  ): Promise<BackgroundInspection> {
    const { gates, ledger, live, owner, records } = this.deps;
    const { group, task } = request;
    // #126: an explicit force-merge is salvage-capable. Association recovery
    // tolerates a missing or unverified checkpoint; only a verified checkpoint
    // is published as the task's continuation bundle, so salvage never launders
    // into ordinary continuation eligibility.
    if (!task.waveRoot) {
      throw new Error(`Task ${task.taskId} has no durable wave ownership anchor; there is no recoverable work to force-merge.`);
    }
    // #682: a request cancelled at admission (owner transition) or no longer
    // bound to its original attachment must not backfill the task's
    // association: the check runs immediately before the first task update.
    await records.recoverAssociation(group, task, () => {
      request.throwIfCancelled();
      this.requireOriginalOwner(request);
      requireEffectGuard(guard, EFFECT_GUARD_FORCE_MERGE_REVOKED);
    });
    const bundle = task.bundle ?? (await resolveUnverifiedForceMergeBundle(task));
    if (!bundle) throw new Error(`Task ${task.taskId} has no durable wave/operation anchor; there is no recoverable work to force-merge.`);
    // #126 correction: an explicit force-merge always merges all identified
    // work in one call, so the request carries no mode; the caller's
    // `mergeAnyhow` is accepted for compatibility but recorded nowhere and
    // controls nothing.
    const command: BackgroundCommandRecord = {
      instructionId: input.instructionId,
      action: "force_merge",
      actor: input.actor,
      status: "queued",
      createdAt: new Date().toISOString(),
    };
    // An owner transition may have cancelled this request during the awaits
    // above; it then records nothing (no durable command can be left queued
    // behind an attachment that is being cleared).
    request.throwIfCancelled();
    // #682: a caller revoked across the awaits above records nothing either.
    requireEffectGuard(guard, EFFECT_GUARD_FORCE_MERGE_REVOKED);
    request.record(command);
    await records.save(group);
    this.requireOriginalOwner(request);

    // Never queue indefinitely behind an active conflict gate: refuse promptly
    // with an actionable durable outcome instead of waiting for a mark-clean
    // that may never arrive. #682 owner isolation: the coordinator is
    // process-wide, so only this controller's own gate reason may appear; a
    // gate held by any other owner yields a fixed redacted refusal that names
    // no foreign task, path, or reason (in the thrown error, the durable
    // command record, or an interrupt_with_merge result alike).
    const blocked = gates.blockedState(group.cwd);
    if (blocked.blocked) {
      const refusal = blocked.ownReason !== undefined
        ? `Force-merge refused: the source workspace is blocked by an active conflict gate (${blocked.ownReason}). Resolve the conflicts and call SubtasksMarkClean before retrying force-merge.`
        : FOREIGN_CONFLICT_GATE_REFUSAL;
      await this.saveRefusal(request, command, refusal);
      throw new Error(refusal);
    }

    const inspection = await inspectOperation(bundle);
    this.requireOriginalOwner(request);
    if (inspection.checkpointVerification.cleanupUnconfirmed) {
      // Not a failed check: salvaging instead would start more Git beside that child.
      const refusal = inspection.checkpointVerification.error!;
      await this.saveRefusal(request, command, refusal);
      throw new GitCheckpointError(refusal, "cleanup_unconfirmed");
    }
    // Real source authority is preserved regardless of salvage: a live or
    // uncertain writer must be interrupted and acknowledged first, and an
    // incomplete landing rollback blocks further mutation.
    if (inspection.live) {
      const refusal = `Force-merge requires no live or uncertain writer on task ${task.taskId}; interrupt it and await acknowledgement before force-merging.`;
      await this.saveRefusal(request, command, refusal);
      throw new Error(refusal);
    }
    if (inspection.manifest.sourceWorkspace.disposition === "recovery_required") {
      const refusal = `Force-merge requires an unresolved landing recovery to be resolved first: inspect and complete the landing recovery for task ${task.taskId}.`;
      await this.saveRefusal(request, command, refusal);
      throw new Error(refusal);
    }
    const source = await this.selectSource(request, command, inspection, guard);
    const commitSha = source.kind === "salvage" ? source.candidate.commitSha : source.commitSha;
    const originalCapture = await readWaveCaptureRecord(bundle.waveRoot);
    this.requireOriginalOwner(request);
    const lineage = waveLineageOf(originalCapture);
    const generation = inspection.record.generation;
    const capture = generation > 0 ? {
      ...originalCapture, waveId: `${lineage.rootWaveId}-g${generation}`,
      rootWaveId: lineage.rootWaveId, continuationGeneration: generation,
    } : originalCapture;
    const reviewWindowId = live.parentState().reviewWindow?.id;
    const baseline = activeExchangeBaseline(live.parentState());
    const snapshotBaseline = baseline?.kind === "snapshot" ? baseline.snapshot : undefined;
    const parent: ParentBefore = {
      reviewWindowId,
      baseline,
      changes: baseline?.kind === "checkpoint" ? await ledger.preTaskParentChanges(group.cwd)
        : snapshotBaseline ? await createWorkspaceSnapshot(group.cwd, {
          maxFileBytes: live.config().maxFileBytes,
          maxSnapshotBytes: live.config().maxSnapshotBytes,
          reuseUnchangedFrom: snapshotBaseline,
        }) : undefined,
    };
    let release: (() => void) | undefined;
    try {
      await live.faults()?.forceMergeBeforeLease?.(faultContext(request));
      // #682: a revoked caller never requests the lease. Cancelled like a
      // waiting merge, so the catch below records the no-landing outcome.
      if (!effectGuardCurrent(guard)) request.cancel(new Error(EFFECT_GUARD_FORCE_MERGE_REVOKED));
      request.throwIfCancelled();
      // #682: a guarded caller's cancellation ends this wait promptly (nothing
      // has entered the workspace yet; the catch below records the no-landing
      // outcome). The listener is removed before the crossing, so an admitted
      // merge settles unchanged. No guard signal (Pi): exactly as before.
      const cancelCallerWait = (): void => request.cancel(new Error(EFFECT_GUARD_FORCE_MERGE_REVOKED));
      guard?.signal?.addEventListener("abort", cancelCallerWait, { once: true });
      try {
        release = await sourceMutationCoordinator.acquire(group.cwd, request.signal);
      } finally {
        guard?.signal?.removeEventListener("abort", cancelCallerWait);
      }
      // Irreversible boundary: past this point the merge may mutate the source
      // workspace. Cross only while this request's owner is still attached;
      // these checks and the crossing share one synchronous turn, so a detach
      // either cancelled the request above (nothing landed) or will drain it.
      request.throwIfCancelled();
      if (!owner.current(request.epoch)) request.cancel(new Error(OWNER_TRANSITION_FORCE_MERGE_CANCELLED));
      // #682: the guarded caller's last check; past the crossing the merge
      // settles even if the caller falls.
      else if (!effectGuardCurrent(guard)) request.cancel(new Error(EFFECT_GUARD_FORCE_MERGE_REVOKED));
      request.throwIfCancelled();
      request.cross();
      command.status = "delivered";
      command.deliveredAt = new Date().toISOString();
      transitionTask(group, task, "waiting_to_land", "recovery");
      this.deps.activity.add(task, "force_merge", requestedActivity(source, commitSha));
      await records.save(group);

      const landedBase = await resolveLandingBase(originalCapture, inspection.record, inspection.manifest, task.manualLandingBase);
      const landingCapture = { ...capture, baseCommit: landedBase ?? originalCapture.baseCommit };
      await pinCommit(capture, commitSha, { type: "integration" });
      const plan = await planWaveLanding(landingCapture, commitSha, group.cwd);
      const entered: EnteredMerge = {
        request, command, actor: input.actor, source, commitSha,
        checkpoint: inspection.record.checkpoint, parent, capture: landingCapture, plan,
      };
      return await (plan.conflicts.length > 0 ? this.materializeConflicts(entered) : this.land(entered));
    } catch (error) {
      // #682: a request whose attachment is gone (owner transition) touches
      // nothing — no activity, no task state, no save — so the next owner's
      // widget and records never see it. Its durable outcome was finalized
      // on the original attachment by the transition (or nothing was recorded).
      if (!owner.attached(group)) throw error;
      if (request.cancelledWaiting && request.cancellationRecorded) throw error;
      if (command.status !== "failed") {
        command.status = "failed";
        command.error = messageOf(error);
      }
      if (request.cancelledWaiting) {
        // The request was cancelled before it ever entered the source
        // workspace: nothing landed, so keep the pre-merge state and record a
        // clear no-landing outcome instead of implying a merge or checkpoint.
        task.summary = CANCELLED_WHILE_WAITING_SUMMARY;
        this.deps.activity.add(task, "force_merge", task.summary);
        task.error = undefined;
      } else {
        if (task.state !== "conflicted" && task.state !== "landed") transitionTask(group, task, "paused_recoverable", "error");
        task.error = messageOf(error);
      }
      await records.save(group);
      throw error;
    } finally {
      release?.();
      this.deps.indicator.update();
    }
  }

  /**
   * #126: ordinary lifecycle gates no longer wall off explicit salvage. A
   * verified checkpoint still lands through the unchanged ordinary path; a
   * verified checkpoint under failed_critical is an explicit override of the
   * lifecycle refusal; anything else salvages an identified snapshot of the
   * worker's actual work (retained worktree first, surviving refs otherwise).
   *
   * Both preparations run before the source-mutation lease and can pin a
   * candidate in the private repository, so each is a drained owner commit. A
   * same-owner refusal marks the command failed durably.
   */
  private async selectSource(
    request: ForceMergeRequest,
    command: BackgroundCommandRecord,
    inspection: OperationInspection,
    guard: ControllerEffectGuard | undefined,
  ): Promise<ForceMergeLandingSource> {
    const { group, task } = request;
    const prepare = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await this.prepareSource(request, guard, work);
      } catch (error) {
        this.requireOriginalOwner(request);
        await this.saveRefusal(request, command, messageOf(error));
        throw error;
      }
    };
    const { record } = inspection;
    const checkpoint = record.checkpoint;
    if (inspection.checkpointVerification.status !== "verified" || !checkpoint?.commitSha) {
      const siblings = group.tasks.filter((candidate) => candidate.taskId !== task.taskId && candidate.waveRoot === task.waveRoot);
      const salvaged = await prepare(() => captureSalvageSource(task, record, siblings));
      this.requireOriginalOwner(request);
      return salvaged;
    }
    // #126 correction: a verified checkpoint must not silently hide newer
    // retained work. The retained worktree is inspected for identified
    // content the checkpoint's tree does not carry; when it provably
    // subsumes the checkpoint it supersedes it, and anything that cannot be
    // ordered is surfaced rather than guessed. Surviving refs are excluded
    // as superseded review history (see identifyWorkBeyondCheckpoint).
    const supersession = await prepare(() => identifyWorkBeyondCheckpoint(task, record, checkpoint));
    this.requireOriginalOwner(request);
    if (supersession.kind === "ambiguous") {
      task.summary = supersession.message;
      await this.saveRefusal(request, command, supersession.message);
      throw new Error(supersession.message);
    }
    const { commitSha, ref } = checkpoint;
    if (supersession.kind === "salvage") {
      return { kind: "salvage", candidate: supersession.candidate, supersededCheckpoint: { commitSha, ref } };
    }
    return record.state === "failed_critical"
      ? { kind: "forced_checkpoint", commitSha, ref, reason: "verified checkpoint despite failed_critical operation state" }
      : { kind: "checkpoint", commitSha, ref };
  }

  /** The parent's own changes, re-read at the last boundary before this merge changes the workspace. */
  private async landingGuard({ request, parent }: EnteredMerge): Promise<ParentBefore["changes"]> {
    return await this.deps.ledger.landingParentGuard(request.group.cwd, parent.changes)
      ?? (parent.changes instanceof Map ? undefined : parent.changes);
  }

  /** Advance the parent checkpoint past the paths this merge applied. */
  private checkpointApplied({ request, source, parent }: EnteredMerge, before: ParentBefore["changes"], paths: string[]): Promise<void> {
    const { group, task } = request;
    return this.deps.ledger.checkpointParent(parent.reviewWindowId, parent.baseline, before, group.cwd, paths,
      { executionId: group.executionId, taskId: task.taskId },
      landedReviewStatusOf(task.result?.taskResults[0], source));
  }

  /**
   * #126 correction: an explicit force-merge merges ALL identified work
   * in one call for every source kind — clean paths apply and ordinary
   * text conflicts materialize standard diff3 markers here. There is no
   * clean-only refusal to retry.
   */
  private async materializeConflicts(entered: EnteredMerge): Promise<BackgroundInspection> {
    const { gates, live, records, wakes } = this.deps;
    const { request, command, source, commitSha, checkpoint, capture, plan } = entered;
    const { group, task } = request;
    const warnings: string[] = [];
    const tolerate = (step: string, run: () => Promise<unknown>, onFailure?: (step: string, error: unknown) => void): Promise<void> =>
      this.deps.bookkeeping.tolerate(task, step, run, "conflicted", onFailure);
    const warn = (step: string, error: unknown): void => {
      warnings.push(durabilityFailure(`Force-merge materialized conflicts; gate remains active (${step})`, error));
    };
    await live.faults()?.materializeLandingConflicts?.(faultContext(request));
    // #126 approved representation modes (explicit force-merge only):
    // binary conflicts keep their target in place with the worker version
    // saved alongside, and other unrepresentable conflicts are preserved —
    // available worker bytes alongside, deletions recorded — while the
    // remaining identified work still merges in this same call.
    const guard = await this.landingGuard(entered);
    const materialized = await materializeLandingConflicts(capture, plan, `forced subtask ${task.taskId}`, {
      binarySidecars: true,
      preserveUnrepresentable: true,
    });
    // #682: markers are on disk from here on. The gate is installed and the
    // conflicted outcome recorded before any bookkeeping that can fail;
    // the parent checkpoint below is tolerated post-conflict bookkeeping,
    // so its failure can never leave real markers in an ungated workspace.
    // #126 approved: conflicts that cannot carry markers are preserved
    // instead of represented, so the preserved target and any worker
    // version saved alongside (or a recorded deletion) must both be named.
    // The gate reason is rendered by SubtasksInspect and the failure wake,
    // so it is the visible durable place for the pairing.
    const sidecarNote = materialized.sidecars.length > 0
      ? ` Unrepresentable conflict(s) preserved without markers: ${materialized.sidecars.map((sidecar) => sidecar.sidecarPath
          ? `${sidecar.path} -> worker version saved alongside at ${sidecar.sidecarPath}`
          : `${sidecar.path}: worker-side deletion recorded; the target is preserved and no worker version exists`).join("; ")} Resolve each path in the main workspace, remove any saved worker version you do not keep, then call SubtasksMarkClean; preservation is not resolution.`
      : "";
    const gateSidecars = materialized.sidecars.map((sidecar) => sidecar.sidecarPath
      ? { path: sidecar.path, sidecarPath: sidecar.sidecarPath }
      : { path: sidecar.path });
    const conflictGate: ConflictGate = {
      executionId: group.executionId,
      taskId: task.taskId,
      sourceRoot: group.cwd,
      paths: materialized.paths,
      activatedAt: new Date().toISOString(),
      manifestPath: materialized.manifestPath,
      reason: `Forced task ${task.taskId} materialized conflicts that require immediate resolution.${sidecarNote}`,
      ...(gateSidecars.length > 0 ? { sidecars: gateSidecars } : {}),
    };
    gates.install(conflictGate);
    task.conflictCandidate = { manifestPath: materialized.manifestPath, commitSha };
    // The installed object itself: a mark-clean recognizes this gate by identity.
    request.changes.created.push(conflictGate);
    transitionTask(group, task, "conflicted", "conflict");
    const salvageConflictNote = source.kind === "salvage" && source.supersededCheckpoint
      ? `this snapshot supersedes the verified checkpoint ${source.supersededCheckpoint.ref} but carries no review behind it`
      : "salvaged content has no ordinary checkpoint or review behind it";
    task.summary = (source.kind === "salvage"
      ? `Salvage force-merge from ${describeSalvageSource(source)} materialized conflicts in ${materialized.paths.join(", ")}. Resolve them and manually inspect the complete workspace; ${salvageConflictNote}.`
      : `Force-merge materialized conflicts in ${materialized.paths.join(", ")}. Resolve them and manually inspect the complete workspace; force-merge does not verify the requested result.`) + sidecarNote;
    command.status = "acknowledged";
    command.acknowledgedAt = new Date().toISOString();
    // #126: a conflicted salvage still transferred its non-conflicting
    // paths, so the forced-salvage provenance is recorded durably here as
    // well; it must survive the later markClean landing and never read
    // like an ordinary verified-checkpoint merge.
    const salvage = command.salvage = salvageProvenanceFor(source, commitSha, checkpoint);
    await tolerate("parent checkpoint", () => this.checkpointApplied(entered, guard, materialized.appliedPaths));
    await tolerate("durable save", () => records.save(group), warn);
    if (salvage) {
      await tolerate("salvage provenance", () => recordSalvageProvenanceIncident(task, salvage, {
        appliedPaths: materialized.appliedPaths,
        conflictPaths: materialized.paths,
      }));
    }
    await tolerate("association publish", () => records.publishAssociations(), warn);
    await wakes.wake(task, "failure", conflictGatePrompt([conflictGate])!);
    return {
      ...records.inspect(group, task),
      ...(warnings.length ? { durabilityWarning: warnings.join("\n") } : {}),
    };
  }

  private async land(entered: EnteredMerge): Promise<BackgroundInspection> {
    const { records, wakes } = this.deps;
    const { request, command, actor, source, commitSha, checkpoint, capture, plan } = entered;
    const { group, task } = request;
    const warnings: string[] = [];
    const tolerate = (step: string, run: () => Promise<unknown>, onFailure?: (step: string, error: unknown) => void): Promise<void> =>
      this.deps.bookkeeping.tolerate(task, step, run, "landed", onFailure);
    const warn = (step: string, error: unknown): void => {
      warnings.push(durabilityFailure(`Force-merge landed mechanically (${step})`, error));
    };
    transitionTask(group, task, "landing", "recovery");
    const guard = await this.landingGuard(entered);
    const landing = await executeWaveLanding(plan, capture);
    if (landing.status !== "landed") throw new Error(`Force-merge landing ended in ${landing.status}.`);
    const paths = [...landing.appliedPaths, ...landing.alreadyAppliedPaths];
    // #126: durable forced-salvage provenance is recorded with the landed
    // state; it never implies review success or a normal checkpoint.
    const salvage = command.salvage = salvageProvenanceFor(source, commitSha, checkpoint);
    task.summary = landedSummary(source, paths.length > 0);
    command.status = "acknowledged";
    command.acknowledgedAt = new Date().toISOString();
    // The landing mutated main (finding 2): run the parent checkpoint as
    // tolerated bookkeeping (preserving the success-path ordering where the
    // checkpoint completes before the landed state becomes visible), then
    // transition to landed unconditionally; save/publish/wake stay tolerated
    // so the landed outcome survives any of them failing.
    await tolerate("parent checkpoint", () => this.checkpointApplied(entered, guard, paths));
    if (salvage) await tolerate("salvage provenance", () => recordSalvageProvenanceIncident(task, salvage));
    task.manualLandingBase = commitSha;
    transitionTask(group, task, "landed", "recovery");
    await tolerate("durable save", () => records.save(group), warn);
    await tolerate("association publish", () => records.publishAssociations(), warn);
    // #117: a model tool call's direct result already confirms this
    // synchronous landing, so the follow-up completion wake is suppressed
    // and its group aggregate is folded into the returned inspection instead.
    let completionAggregate: string | undefined;
    if (isToolResultConfirmedCompletionWake("completion", actor)) {
      // #117 review fix: suppression removes only the notification. The
      // actionable-completion watch housekeeping still runs so a stale
      // checkpoint can never fire after this direct-result-confirmed landing.
      wakes.suppressWake(task, "completion", { group, task }, "replaced");
      completionAggregate = records.completionAggregate(group, task);
    } else {
      await tolerate("completion wake", () => wakes.wake(task, "completion", landedWake(task.taskId, source)));
    }
    // Always persist the landed state and any bookkeeping diagnostics recorded
    // after the initial save (e.g., when the first save failed).
    await tolerate("durable save", () => records.save(group), warn);
    return {
      ...records.inspect(group, task),
      ...(completionAggregate ? { completionAggregate } : {}),
      ...(warnings.length ? { durabilityWarning: warnings.join("\n") } : {}),
    };
  }

  // ── mark-clean ──

  /**
   * #117: `actor` decides whether the per-task completion wakes for landed
   * tasks are delivered (user commands) or folded into this result (model tool
   * calls). Omitted callers predate the model/user split and keep the
   * notifying default.
   */
  async markClean(input?: { actor?: SubtaskWakeActor; effectGuard?: ControllerEffectGuard }): Promise<BackgroundMarkCleanResult> {
    const actor: SubtaskWakeActor = input?.actor ?? "user";
    const guard = input?.effectGuard;
    requireEffectGuard(guard, EFFECT_GUARD_MARK_CLEAN_REVOKED);
    this.refuseClearanceDuringLifecycle();
    // Owner epoch this call is admitted under, captured BEFORE it may wait
    // behind an earlier clearance: waiting never transfers authority to
    // whichever owner happens to be attached when the wait ends.
    const epoch = this.deps.owner.epoch();
    // #682: clearances are serialized. Each call snapshots and validates only
    // after every earlier call fully committed or refused, so two calls can
    // never both clear one exact gate, and a later call validates any
    // successor gate installed meanwhile itself.
    const previous = this.clearanceTail;
    let finished!: () => void;
    this.clearanceTail = new Promise<void>((resolveTail) => { finished = resolveTail; });
    try {
      await previous;
      return await this.validateClearance(actor, epoch, guard);
    } finally {
      finished();
    }
  }

  /** Fixed refusals while shutdown or an owner transition (detach, restore) is in flight. */
  private refuseClearanceDuringLifecycle(): void {
    if (this.deps.owner.shuttingDown()) throw new Error(SHUTDOWN_MARK_CLEAN_REFUSAL);
    if (this.deps.owner.inTransition()) throw new Error(OWNER_TRANSITION_MARK_CLEAN_REFUSAL);
  }

  private async validateClearance(actor: SubtaskWakeActor, epoch: number, guard: ControllerEffectGuard | undefined): Promise<BackgroundMarkCleanResult> {
    const { gates, owner } = this.deps;
    // Exact gate entries this call validates, read only while its admitting
    // owner is still attached. Only those entries — and only while that owner
    // is still attached — may be cleared. #682: a guarded caller may also have
    // been revoked while it waited behind an earlier clearance.
    const requireAdmitted = (): void => {
      if (owner.shuttingDown()) throw new Error(SHUTDOWN_MARK_CLEAN_REFUSAL);
      if (!owner.current(epoch)) throw new Error(OWNER_TRANSITION_MARK_CLEAN_REFUSAL);
      requireEffectGuard(guard, EFFECT_GUARD_MARK_CLEAN_REVOKED);
    };
    requireAdmitted();
    const entries = gates.entries();
    if (entries.length === 0) return { cleared: false, paths: [] };
    // #781: the store holds one gate per source root. If this owner also holds a
    // distinct same-root sibling that could never be installed, clearing the
    // installed gate would silently release the sibling's block, and the
    // sibling's own conflict was never validated here. Refuse the whole call:
    // nothing is validated, cleared, or saved.
    const heldSibling = entries.map((entry) => gates.heldForRoot(entry.gate.sourceRoot))
      .find((gate): gate is ConflictGate => gate !== undefined);
    if (heldSibling !== undefined) {
      throw new Error(`MarkClean refused: ${heldSibling.sourceRoot} also carries a persisted conflict gate (task ${heldSibling.taskId}) this session could not install, so clearing the installed gate would release an unvalidated block. Resolve that record's conflict, then restart so both gates are enforced; no gate was cleared.`);
    }
    // #25 multi-target: validate every outstanding gate before releasing any —
    // one unresolved target must never clear another target's block. The
    // single-gate message and behavior are unchanged; with several gates each
    // dirty root is named so the remaining work stays actionable. #154: the
    // unresolved-marker/sidecar scan itself lives in ./conflict-gate-store.
    const dirty = await gates.unresolvedReasons(entries);
    await this.deps.live.faults()?.markCleanValidated?.({ kind: "mark_clean" });
    // #682 owner lifecycle: validation awaited the filesystem. If the owner
    // changed meanwhile (detach, restore), the store, groups, and durable
    // associations now belong to the next owner — possibly with a same-root
    // successor gate whose markers were never validated. Refuse without
    // touching any of it; nothing this call validated was committed. Likewise
    // for a guarded caller revoked during validation. No await follows before
    // the commit below.
    requireAdmitted();
    if (dirty.length > 0) {
      throw new Error(`Conflict markers remain in: ${dirty.join("; ")}`);
    }
    // A same-owner successor installed (or a concurrent markClean clearing)
    // after the snapshot is not this call's validated gate: skip it.
    const validated = entries.filter((entry) => gates.isCurrent(entry));
    if (validated.length === 0) return { cleared: false, paths: [] };
    // #682: a force-merge installs its gate as soon as markers exist, then
    // still records its conflicted outcome (checkpoint, save, publication,
    // wake). Its gate cannot be cleared until that creating operation has
    // settled; refuse promptly instead of waiting here.
    if (validated.some(({ gate }) => this.merges.get(gate.taskId)?.changes.created.includes(gate) === true)) {
      throw new Error(FORCE_MERGE_SETTLING_MARK_CLEAN_REFUSAL);
    }
    // Irreversible boundary: committing validated clearance mutates task
    // state, durable records, the parent baseline, and the gates. Registered
    // in this same synchronous turn as the shutdown/epoch checks above, so
    // shutdown and any owner transition drain the commit under this owner
    // before cleanup, final persistence, or reuse.
    const changes: GateChangeLog = { created: [], cleared: [] };
    this.clearances.add(changes);
    const commit = this.commitClearance(validated, actor, changes);
    void commit.then(() => this.clearances.delete(changes), () => this.clearances.delete(changes));
    return owner.commit(commit);
  }

  /** Commit clearance of exactly the validated, still-current gate entries (see markClean). */
  private async commitClearance(entries: ConflictGateEntry[], actor: SubtaskWakeActor, changes: GateChangeLog): Promise<BackgroundMarkCleanResult> {
    const { activity, gates, ledger, live, records, wakes } = this.deps;
    const clearedPaths: string[] = [];
    const cleared: ConflictGateEntry[] = [];
    for (const entry of entries) {
      const { gate, release } = entry;
      // Re-check per entry: an earlier iteration awaited, and a concurrent
      // same-owner markClean may have cleared this exact gate meanwhile.
      if (!gates.isCurrent(entry)) continue;
      const found = records.find(gate.executionId, gate.taskId);
      if (found) {
        const { group, task } = found;
        if (task.conflictCandidate && task.conflictCandidate.manifestPath === gate.manifestPath) {
          task.manualLandingBase = task.conflictCandidate.commitSha;
          delete task.conflictCandidate;
        }
        transitionTask(group, task, "landed", "conflict");
        task.summary = "Conflict resolution was validated and marked landed.";
        task.updatedAt = new Date().toISOString();
        try {
          await records.save(group);
        } catch (error) {
          // A later gate's prerequisite is not a follow-up to its clearance.
          // Preserve the refusal without hiding earlier irreversible releases.
          if (!cleared.length) throw error;
          const released = cleared.map(({ gate }) => gate.taskId).join(", ");
          throw new Error(`Conflict gates already cleared for ${released}. Durability warning: clearance incomplete; ${gate.taskId} was not released. ${messageOf(error)}`, { cause: error });
        }
      }
      // #25: same-directory identity guard as checkpointParent — a conflict
      // gate on a foreign target must not merge that repository's files into
      // the parent review baseline.
      // #175: with the landed-change review policy on (and automatic primary
      // review on), the resolved landed diff also remains in the primary
      // review window here (no selective checkpoint after clearance): the
      // resolution is unreviewed evidence, while the gate plus the #175
      // review-readiness blocker kept the unresolved markers out of review
      // until clearance. Only the post-resolution landed state is exposed.
      if (!ledger.reviewLandedChangesEnabled()) {
        const baseline = activeExchangeBaseline(live.parentState());
        await ledger.checkpointParent(live.parentState().reviewWindow?.id, baseline,
          baseline?.kind === "snapshot" ? baseline.snapshot : undefined,
          gate.sourceRoot, gate.paths, { executionId: gate.executionId, taskId: gate.taskId }, { reviewed: true }, true);
      }
      // Forget and release only this exact validated entry; a successor gate
      // on the same root keeps both its bookkeeping and its block. Only an
      // entry this call actually removed is reported as cleared or announced.
      if (!gates.deleteIfCurrent(entry)) continue;
      release();
      changes.cleared.push(gate);
      cleared.push(entry);
      clearedPaths.push(...gate.paths);
    }
    if (cleared.length === 0) return { cleared: false, paths: [] };
    // #682: every validated gate of this session is released by now, so any
    // holder still overlapping a cleared root belongs to another owner. Record
    // only that such a gate was active at clearance (existence only — never the
    // other holder's task, path, or reason, and no claim about queued work).
    const foreignHeldRoots = new Set(cleared
      .filter(({ gate }) => gates.blockedState(gate.sourceRoot).foreign)
      .map(({ key }) => key));
    const warnings: string[] = [];
    try {
      await records.publishAssociations();
    } catch (error) {
      warnings.push(durabilityFailure("Conflict gate clearance committed; associations not durably recorded", error));
    }
    const completionAggregates: BackgroundMarkCleanAggregate[] = [];
    for (const { key, gate } of cleared) {
      const found = records.find(gate.executionId, gate.taskId);
      if (!found) continue;
      const { group, task } = found;
      activity.add(task, "landed", foreignHeldRoots.has(key)
        ? "Conflict resolution validated; this session's conflict gate was cleared. Another overlapping conflict gate was still active at clearance."
        : "Conflict resolution validated; queued landing attempts released.");
      try {
        await records.save(group);
      } catch (error) {
        warnings.push(durabilityFailure(`Conflict gate cleared for ${task.taskId}; completion activity not durably recorded`, error));
      }
      // #117: a model tool call's direct result already confirms each
      // validated landing, so its completion wake is suppressed and the group
      // aggregate is folded into this result instead.
      if (isToolResultConfirmedCompletionWake("completion", actor)) {
        // #117 review fix: same watch housekeeping as the delivered wake
        // path — folding the aggregate into this result never leaves a stale
        // checkpoint armed or queued for this group.
        wakes.suppressWake(task, "completion", { group, task }, "replaced");
        const runtime = finalRuntime(task.state, taskTiming(task).totalMs);
        completionAggregates.push({
          executionId: group.executionId,
          taskId: task.taskId,
          ...(runtime ? { runtime } : {}),
          aggregate: [
            ...finalRuntimeLines(task.state, taskTiming(task).totalMs),
            records.completionAggregate(group, task),
          ].join("\n"),
        });
      } else {
        await wakes.wake(task, "completion", `Task ${task.taskId} conflict resolution was validated and landed.`);
      }
    }
    this.deps.indicator.update();
    return {
      cleared: true, paths: clearedPaths,
      ...(completionAggregates.length ? { completionAggregates } : {}),
      ...(warnings.length ? { durabilityWarning: warnings.join("\n") } : {}),
    };
  }
}

function faultContext({ group, task }: ForceMergeRequest): BackgroundFaultContext {
  return { executionId: group.executionId, taskId: task.taskId, taskState: task.state };
}

/** Activity recorded at the crossing: what is being landed, and from where. */
function requestedActivity(source: ForceMergeLandingSource, commitSha: string): string {
  if (source.kind === "checkpoint") {
    return `Force-merge requested from ${commitSha}. This is a mechanical landing attempt; manual inspection of the main workspace is required afterward in every outcome.`;
  }
  if (source.kind === "forced_checkpoint") {
    return `Forced force-merge requested from its verified checkpoint (candidate ${commitSha}) despite the operation lifecycle state (${source.reason}); no review success is asserted. Manual inspection of the main workspace is required in every outcome.`;
  }
  return source.supersededCheckpoint
    ? `Salvage force-merge requested from ${describeSalvageSource(source)} (candidate ${commitSha}); it supersedes the verified checkpoint ${source.supersededCheckpoint.ref} (${source.supersededCheckpoint.commitSha.slice(0, 12)}), which does not carry all identified retained work. No review success is asserted; manual inspection of the main workspace is required in every outcome.`
    : `Salvage force-merge requested from ${describeSalvageSource(source)} (candidate ${commitSha}); no ordinary verified checkpoint is being landed. Manual inspection of the main workspace is required in every outcome.`;
}

/** Task summary of a landed merge. None of them claims that the requested result is present or correct. */
function landedSummary(source: ForceMergeLandingSource, landedPaths: boolean): string {
  if (source.kind === "salvage") {
    if (!landedPaths) return "Salvage force-merge identified no remaining changes to land; manual inspection is still required to determine whether the requested changes are present.";
    return source.supersededCheckpoint
      ? `Salvage force-merge landed ${describeSalvageSource(source)} into the main workspace, superseding verified checkpoint ${source.supersededCheckpoint.ref}; no review success was asserted, so manual inspection is required to confirm what actually arrived.`
      : `Salvage force-merge landed ${describeSalvageSource(source)} into the main workspace without an ordinary checkpoint or review; manual inspection is required to confirm what actually arrived.`;
  }
  if (!landedPaths) return "Force-merge checkpoint contains no changes that remain to be landed; manual workspace inspection is still required to determine whether the requested changes are present.";
  return source.kind === "checkpoint"
    ? "Stopped task force-merged mechanically into the main workspace; manual workspace inspection is still required to confirm the requested changes are present and correct."
    : `Verified checkpoint force-merged into the main workspace from ${describeSalvageSource(source)} despite the operation lifecycle state (${source.reason}); no review success was asserted, so manual inspection is still required to confirm what actually arrived.`;
}

/** Completion wake of a landed merge that no tool result confirms. */
function landedWake(taskId: string, source: ForceMergeLandingSource): string {
  if (source.kind === "checkpoint") {
    return `Task ${taskId} force-merged and landed mechanically. This does not verify that the requested changes are present or correct; inspect the main workspace manually before claiming success.`;
  }
  if (source.kind === "forced_checkpoint") {
    return `Task ${taskId} landed its verified checkpoint despite the operation lifecycle state (${source.reason}); no review success was asserted. Inspect the main workspace manually before claiming success.`;
  }
  return source.supersededCheckpoint
    ? `Task ${taskId} was salvaged and landed from ${describeSalvageSource(source)}, superseding its verified checkpoint ${source.supersededCheckpoint.ref}; no review success was asserted. Inspect the main workspace manually before claiming success.`
    : `Task ${taskId} was salvaged and landed from ${describeSalvageSource(source)} without an ordinary checkpoint or review. Inspect the main workspace manually before claiming success.`;
}

/** Call-local evidence that a committed effect was not durably recorded. */
export function durabilityFailure(effect: string, error: unknown): string {
  return `${effect}. Durability warning: follow-up persistence failed. Do not resend; inspect state before recovery. ${messageOf(error)}`;
}
