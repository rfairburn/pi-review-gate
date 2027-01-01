/**
 * One restore's walk over the references its incoming snapshot claims: what the
 * walk has established so far, and what may follow from it.
 *
 * The controller performs every effect — reads, recovery, saves, gate installs,
 * notices, publication, dispatch — and reports the outcome here as an event. The
 * walk owns the evidence those outcomes add up to, the conflict-gate selection,
 * both accounting channels (cleanup ownership and current activity), which
 * bundles still need adoption, and the final decisions. It performs no I/O and
 * never learns the owner token or epoch, only whether its restore is still the
 * current owner; once it is not, {@linkcode RestoreWalkStateMachine.proceed}
 * ends the walk for good.
 *
 * All of it is transient (#781). It is never persisted and is no second cleanup
 * ledger: the durable record is only rewritten by the controller's normal
 * association publication, and ./restore-reconciliation remains the one rule
 * that classifies a reference from this evidence.
 */
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExecutionAssociationsSnapshot, PersistedConflictGate } from "../session-state";
import type { ReattachmentBundle } from "./operation-record";
import {
  collapsedConflictGateRoots,
  executionBundleIdentity,
  executionGateIdentity,
  persistedConflictGates,
  supersededExecutionRestore,
  type CollectedBundleCheck,
  type ExecutionRestoreEvidence,
  type ExecutionRestoreGroupOutcome,
  type ExecutionRestoreLiveState,
  type ExecutionRestoreResult,
} from "./restore-reconciliation";
import type { BackgroundTaskRecord, BackgroundTaskState } from "./task-state";

/**
 * In walk order; `superseded` can follow any of them. An event in another phase
 * is a sequencing error and throws.
 */
type RestoreWalkPhase =
  | "created"
  /** Incoming roots are known; the prior owner is being detached. */
  | "handoff"
  /** The prior owner's crossed operations drained and the gates are selected. */
  | "drained"
  | "groups"
  | "bundles"
  /** Every reference was visited; the selected gates are being installed. */
  | "gates"
  | "reconciling"
  | "reconciled"
  | "finished"
  | "superseded";

/** What the prior owner's drained operations left, read before its state is cleared. */
export interface RestoreDrainedOwner {
  /** Exact gates each crossed operation installed or cleared. */
  readonly changes: Iterable<{
    readonly created: readonly PersistedConflictGate[];
    readonly cleared: readonly PersistedConflictGate[];
  }>;
  /**
   * Execution id -> group root, recorded when each overlapping restore began: an
   * earlier restore may already have cleared the live groups.
   */
  readonly groupRoots: ReadonlyMap<string, string>;
  readonly installedGates: readonly { readonly key: string; readonly gate: PersistedConflictGate }[];
}

export interface RestoreGatePlan {
  /** Resolved source roots that must stay blocked until their gate is installed. */
  readonly blockedRoots: readonly string[];
  /**
   * Gate identity -> a gate that is still required but shares its source root
   * with the selected one. The store holds one gate per root, so the owner must
   * hold these itself.
   */
  readonly heldGates: ReadonlyMap<string, PersistedConflictGate>;
}

/** The part of the classifier's live state that only the walk knows. */
export type RestoreWalkClaims = Required<Pick<ExecutionRestoreLiveState, "gatedTaskIds" | "normalizedTaskClaimants">>;

/** Why this restore newly paused a task, and what its notice may look up. */
export interface RestoredTaskPause {
  readonly kind: "stopped" | "lost";
  /**
   * `inspect`: ask the saved operation what it still accepts. `unknown`: do not
   * look, because that would run Git beside a child that may still be live.
   */
  readonly route: "conflict" | "unknown" | "inspect";
  readonly unverified?: string;
}

export interface RestoreWalkDecision {
  /** Cleanup ownership is fully accounted for. Otherwise it stays unknown, never zero. */
  readonly ownershipKnown: boolean;
  /** An adoption was saved but its associations were not published yet, and may be now. */
  readonly publishAdoption: boolean;
  /** A notice sink's rejection that the restore reports after everything else is done. */
  readonly rejection?: { readonly error: unknown };
}

export class RestoreWalkStateMachine {
  private phase: RestoreWalkPhase = "created";

  private persistedGates: readonly PersistedConflictGate[] = [];
  private restoredRoots: ReadonlySet<string> = new Set();
  /** Resolved source root -> the one gate this restore installs there. */
  private readonly selectedGates = new Map<string, PersistedConflictGate>();
  private gatedTaskIds: ReadonlySet<string> = new Set();

  private readonly groupOutcomes = new Map<string, ExecutionRestoreGroupOutcome>();
  private readonly groupSaveFailures = new Map<string, string>();
  private readonly bundleAdoptionFailures = new Map<string, string>();
  private readonly clearedGateIdentities = new Set<string>();
  private readonly taskRecoveryFailures = new Map<string, string>();
  /**
   * References this walk cleared from settled tasks after proving them
   * collected. Reconciliation reads its claimants after that, so without these a
   * wave this restore itself proved collected would read as an unclaimed orphan.
   */
  private readonly normalizedClaimants: { readonly taskId: string; readonly waveKey: string }[] = [];
  /** Operations that need no adoption: restored, collected, or already adopted. */
  private readonly accountedOperations = new Set<string>();

  /** The task being walked: its saved state, and whether its refused check left a Git child. */
  private task?: { readonly savedState: BackgroundTaskState; gitMayBeLive: boolean };

  private ownershipAccounted = true;
  /**
   * Tracked apart from ownership: a task record that was read has a known state
   * even when its cleanup association could not be recovered. Nothing was
   * admitted or resumed yet, so a walk that attaches no live group is a known zero.
   */
  private activityAccounted = true;
  private adoptionUnpublished = false;
  private rejection?: { readonly error: unknown };
  private result?: ExecutionRestoreResult;

  constructor(private readonly incoming: ExecutionAssociationsSnapshot) {}

  /**
   * Whether the walk may go on. The controller asks after every await and before
   * every effect a successor must not see. A restore that lost its ownership
   * never regains it.
   */
  proceed(ownerIsCurrent: boolean): boolean {
    if (!ownerIsCurrent) this.phase = "superseded";
    return this.phase !== "superseded";
  }

  /**
   * #682: returns the source roots to block before the prior owner's gates are
   * released, so no waiter enters one before its incoming gate is installed.
   */
  begin(): readonly string[] {
    this.advance("created", "handoff");
    this.persistedGates = persistedConflictGates(this.incoming);
    const gatedRoots = new Set(this.persistedGates.map((gate) => resolve(gate.sourceRoot)));
    this.restoredRoots = new Set((this.incoming.groupRoots ?? []).map((root) => resolve(root)));
    return [...gatedRoots];
  }

  /**
   * #682/#781: select the gates this restore installs, from the snapshot's gates
   * and the changes operations made after it was taken. A drained conflict is not
   * dropped and a drained clearance is not resurrected.
   */
  drained({ changes, groupRoots, installedGates }: RestoreDrainedOwner): RestoreGatePlan {
    this.advance("handoff", "drained");
    const settled = [...changes];
    const clearedGates = new Set(settled.flatMap(({ cleared }) => cleared));
    // A gate this session durably cleared is positive evidence, unlike an
    // unexplained absence. Identity, never source root: a same-root sibling the
    // snapshot also carries was not cleared and stays required.
    const persistedIdentities = new Set(this.persistedGates.map(executionGateIdentity));
    for (const gate of clearedGates) {
      const identity = executionGateIdentity(gate);
      if (persistedIdentities.has(identity)) this.clearedGateIdentities.add(identity);
    }
    // The last required gate of a root is selected, so a cleared gate yields its
    // root to a required sibling instead of leaving the root unblocked.
    const required = this.requiredGates();
    for (const gate of required) this.selectedGates.set(resolve(gate.sourceRoot), gate);

    const installed = new Map(installedGates.map(({ key, gate }) => [key, gate] as const));
    for (const gate of settled.flatMap(({ created }) => created)) {
      // Only a gate of a group this restore reattaches is carried. The snapshot
      // wins when it supplies its own gate for the root, and a gate that was
      // later cleared or superseded by a different live one is never carried.
      const groupRoot = groupRoots.get(gate.executionId);
      if (groupRoot === undefined || !this.restoredRoots.has(groupRoot) || clearedGates.has(gate)) continue;
      const key = resolve(gate.sourceRoot);
      if (this.selectedGates.has(key)) continue;
      const live = installed.get(key);
      if (live !== undefined && !isDeepStrictEqual(live, gate)) continue;
      this.selectedGates.set(key, gate);
    }

    const heldGates = new Map<string, PersistedConflictGate>();
    for (const gate of required) {
      const identity = executionGateIdentity(gate);
      const selected = this.selectedGates.get(resolve(gate.sourceRoot));
      if (selected === undefined || executionGateIdentity(selected) !== identity) heldGates.set(identity, gate);
    }
    return { blockedRoots: [...this.selectedGates.keys()], heldGates };
  }

  /**
   * The prior owner is gone and groups may be attached. Returns the tasks a
   * conflict gate of this restore blocks. They keep their wave and bundle
   * references, exactly as artifact cleanup defers them.
   */
  detached(): ReadonlySet<string> {
    this.advance("drained", "groups");
    this.gatedTaskIds = new Set([...this.selectedGates.values(), ...this.requiredGates()].map((gate) => gate.taskId));
    // An absent roster is not an authoritative empty one: such a snapshot cannot
    // prove this session owned nothing. Activity is unaffected.
    this.ownershipAccounted = Array.isArray(this.incoming.groupRoots)
      && Array.isArray(this.incoming.bundles)
      && Array.isArray(this.incoming.waveRoots);
    return this.gatedTaskIds;
  }

  /** A task record was read and nothing was done with it yet. */
  taskRead(task: BackgroundTaskRecord): void {
    this.require("groups");
    this.task = { savedState: task.state, gitMayBeLive: false };
  }

  /**
   * The task's wave/operation association could not be re-authenticated. Its
   * record still names those paths, so only this keeps them from reading as
   * safely re-attached.
   */
  taskRefused(task: BackgroundTaskRecord, reason: string, gitMayBeLive: boolean): void {
    this.require("groups");
    this.ownershipAccounted = false;
    this.taskRecoveryFailures.set(task.taskId, reason);
    if (this.task) this.task.gitMayBeLive = gitMayBeLive;
  }

  /**
   * #1337: the one notice owed when this walk newly paused the task, or undefined
   * when it did not.
   */
  taskPause(task: BackgroundTaskRecord): RestoredTaskPause | undefined {
    this.require("groups");
    const walked = this.task;
    if (walked === undefined || task.state !== "paused_recoverable" || walked.savedState === "paused_recoverable") return undefined;
    return {
      kind: walked.savedState === "stopped_for_application_exit" || walked.savedState === "queued" ? "stopped" : "lost",
      route: this.gatedTaskIds.has(task.taskId) ? "conflict" : walked.gitMayBeLive ? "unknown" : "inspect",
      ...(task.restoreRecoveryUnverified === true
        ? { unverified: this.taskRecoveryFailures.get(task.taskId) ?? "recovery verification failed" } : {}),
    };
  }

  /** Dead references were cleared from a group's settled tasks. */
  groupNormalized(cleared: {
    readonly operationIds: readonly string[];
    readonly claimants: readonly { readonly taskId: string; readonly waveKey: string }[];
  }): void {
    this.require("groups");
    for (const operationId of cleared.operationIds) this.accountedOperations.add(operationId);
    this.normalizedClaimants.push(...cleared.claimants);
  }

  /**
   * The group is attached but its rewrite failed. No reference comparison can see
   * that, and it does not make the group's known activity uncertain.
   */
  groupNotSaved(root: string, reason: string): void {
    this.require("groups");
    this.ownershipAccounted = false;
    this.groupSaveFailures.set(resolve(root), reason);
  }

  /**
   * No group was attached from `root`. Returns whether the session must be told:
   * a root verified gone is work cleanup already collected, not a failed read.
   */
  groupNotAttached(root: string, observed: {
    readonly positivelyAbsent: boolean;
    readonly reason: string;
    /** A group at this root is still in memory, so its record can no longer be vouched for. */
    readonly stillLive: boolean;
  }): boolean {
    this.require("groups");
    if (!observed.positivelyAbsent) this.ownershipAccounted = false;
    this.groupOutcomes.set(resolve(root), observed.positivelyAbsent
      ? { state: "absent" }
      : { state: "unavailable", detail: observed.reason });
    if (observed.stillLive) this.activityAccounted = false;
    return !observed.positivelyAbsent;
  }

  /** A notice sink rejected. That changes no accounting; the restore still rejects at its end. */
  noticeRejected(error: unknown): void {
    this.require("groups");
    this.rejection = { error };
  }

  /** Every group root was visited. `operationIds` are those the attached tasks still name. */
  groupsWalked(operationIds: Iterable<string>): RestoreWalkClaims {
    this.advance("groups", "bundles");
    for (const operationId of operationIds) this.accountedOperations.add(operationId);
    return { gatedTaskIds: this.gatedTaskIds, normalizedTaskClaimants: this.normalizedClaimants };
  }

  /** Whether no visited group already accounts for this bundle. */
  bundleOutstanding(bundle: ReattachmentBundle): boolean {
    this.require("bundles");
    return !this.accountedOperations.has(bundle.operationId);
  }

  /**
   * Whether to adopt the bundle. One already proven collected is accounted for
   * instead, so a recovery that can no longer exist never announces a failure.
   */
  bundleInspected(bundle: ReattachmentBundle, check: CollectedBundleCheck): boolean {
    this.require("bundles");
    if (check.collected) this.accountedOperations.add(bundle.operationId);
    return !check.collected;
  }

  /**
   * An adoption is saved and asks to publish. Publishing now could persist a
   * snapshot without the gates this restore is about to install, or without a
   * reference the classification is about to keep, so it waits for the decision.
   */
  deferAdoptionPublication(): void {
    this.require("bundles");
    this.adoptionUnpublished = true;
  }

  bundleAdopted(bundle: ReattachmentBundle): void {
    this.require("bundles");
    this.accountedOperations.add(bundle.operationId);
  }

  /**
   * Adoption failed, possibly after attaching the group and task, so a live match
   * alone would read as restored. It attached no live work: activity is unchanged.
   */
  bundleNotAdopted(bundle: ReattachmentBundle, reason: string): void {
    this.require("bundles");
    this.ownershipAccounted = false;
    this.bundleAdoptionFailures.set(executionBundleIdentity(bundle), reason);
  }

  /** Every bundle was visited. Returns the gates to install, one per source root. */
  bundlesWalked(): readonly PersistedConflictGate[] {
    this.advance("bundles", "gates");
    return [...this.selectedGates.values()];
  }

  /**
   * Returns whether current-runtime activity is known. Work admitted while the
   * walk ran was not observed by it, so neither channel can be vouched for.
   */
  gatesInstalled(admissionsOpen: boolean): boolean {
    this.advance("gates", "reconciling");
    if (admissionsOpen) {
      this.ownershipAccounted = false;
      this.activityAccounted = false;
    }
    return this.activityAccounted;
  }

  /** What the shared classification needs from this walk. */
  evidence(): ExecutionRestoreEvidence {
    this.require("reconciling");
    return {
      groupOutcomes: this.groupOutcomes,
      groupSaveFailures: this.groupSaveFailures,
      bundleAdoptionFailures: this.bundleAdoptionFailures,
      clearedGateIdentities: this.clearedGateIdentities,
      collapsedGateRoots: collapsedConflictGateRoots(this.incoming),
      taskRecoveryFailures: this.taskRecoveryFailures,
    };
  }

  reconciled(result: ExecutionRestoreResult): void {
    this.advance("reconciling", "reconciled");
    this.result = result;
  }

  /**
   * The walk can account for every reference it reached and still leave one
   * unresolved, so ownership settles and a deferred adoption is published only
   * when the shared classification declares the record complete.
   */
  finish(facts: {
    /** False when the incoming snapshot is a fallback for a failed load. */
    readonly authoritative: boolean;
    readonly sourceRetired: boolean;
    readonly admissionsOpen: boolean;
  }): RestoreWalkDecision {
    this.advance("reconciled", "finished");
    const complete = this.result?.recovery.complete === true;
    return {
      ownershipKnown: this.ownershipAccounted && complete
        && facts.authoritative && !facts.sourceRetired && !facts.admissionsOpen,
      publishAdoption: this.adoptionUnpublished && complete,
      ...(this.rejection ? { rejection: this.rejection } : {}),
    };
  }

  /**
   * The result the restore's caller may act on. One proven under an owner that
   * has since been replaced is never handed out: the incoming record is returned
   * unchanged instead.
   */
  outcome(ownerIsCurrent: boolean): ExecutionRestoreResult {
    return this.proceed(ownerIsCurrent) && this.phase === "finished" && this.result !== undefined
      ? this.result
      : supersededExecutionRestore(this.incoming);
  }

  private requiredGates(): PersistedConflictGate[] {
    return this.persistedGates.filter((gate) => !this.clearedGateIdentities.has(executionGateIdentity(gate)));
  }

  private advance(from: RestoreWalkPhase, to: RestoreWalkPhase): void {
    this.require(from);
    this.phase = to;
  }

  private require(phase: RestoreWalkPhase): void {
    if (this.phase !== phase) throw new Error(`Restore walk is in phase ${this.phase}, not ${phase}.`);
  }
}
