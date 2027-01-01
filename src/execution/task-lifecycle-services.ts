/**
 * Narrow per-kind lifecycle capability types for the extracted task runners
 * (research / in-place / wave), #237. Types only — the background controller
 * wires runners to live services, including ./worker-dispatch for runs and
 * leases and the conflict gate store shared with recovery commands.
 * Capability objects hold no state and are never cached by the runners: the
 * narrow interfaces exist so each runner receives exactly the authority it uses
 * (no universal host bag), while all mutable truth stays with its owner.
 */
import type { ExecutorPoolEntry, ReviewGateConfig } from "../config";
import type { ExecutorFailoverPool, ExecutorPoolAssignment, ExecutorPoolLease } from "./executor-pool";
import type { BackgroundExecutionGroup } from "./background-group-store";
import type { BackgroundCommandRecord, BackgroundTaskRecord } from "./task-state";
import type { ConflictGate } from "./conflict-gate-store";
import type { ExecutorLiveControl, SubtaskDispatchRecord } from "./types";
import type { SubtaskWakeKind } from "./subtask-notifications";
import type { WorkerRunReports } from "./worker-dispatch";

/** The save() result shape the runners observe for persisted-snapshot sync. */
export interface PersistedGroupRevision {
  revision: number;
  updatedAt: string;
  peakConcurrency: number;
  integritySha256: string;
}

/**
 * Result-notification kinds (completion states, failures, transitions, and the
 * #596 part 2 actionable "attention" notice). One alias of the policy module's
 * kind so a lifecycle can never name a kind the delivery policy does not own.
 */
export type WakeKind = SubtaskWakeKind;

/** Persistence-aware event snapshot handed to state wakes. */
export interface EventSnapshot {
  group: BackgroundExecutionGroup;
  task: BackgroundTaskRecord;
}

/** Durable save and association publication (the controller's tail orderings). */
export interface LifecyclePersistence {
  save(group: BackgroundExecutionGroup): Promise<PersistedGroupRevision>;
  publishAssociations(): Promise<void>;
}

/** Best-effort parent notification (input.notify — optional behavior kept). */
export type LifecycleNotify = (message: string) => void | Promise<void>;

/** Task-activity recording (the controller's recent-task activity feed). */
export interface LifecycleActivity {
  add(task: BackgroundTaskRecord, phase: string, message: string): void;
}

/** Indicator/widget update. */
export interface LifecycleIndicator {
  update(): void;
}

/** #93 actual dispatch capture recording (controller-owned provenance). */
export interface LifecycleDispatch {
  record(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, record: SubtaskDispatchRecord): void;
}

/** Result/state wake delivery (wake-delivery module sequencing). */
export interface LifecycleWake {
  wake(task: BackgroundTaskRecord, kind: WakeKind, content: string, eventSnapshot?: EventSnapshot): Promise<void>;
}

/** Live worker-launch configuration, read at each use (never captured). */
export interface LifecycleConfig {
  /** The controller's live base configuration. */
  base(): ReviewGateConfig;
  /** Live per-group derivation (scheduled review overrides / pins). */
  forGroup(group: BackgroundExecutionGroup): ReviewGateConfig;
  /** Live scoped-model projection for this controller. */
  scopedModels(): string[];
  /**
   * #682: trusted host-admitted Pi executable for one group's canonical Pi
   * worker and Pi model subtask reviewer launches. Read once when a fresh or
   * continuation lifecycle starts; that lifecycle reuses the value for all of
   * its turns and reviews (it is not re-read per child spawn). Runtime only
   * (never persisted). Omitted or undefined keeps the default `pi` resolution.
   */
  admittedPiCommand?(group: BackgroundExecutionGroup): string | undefined;
}

/** Live executor scheduling: failover leases and live route derivation. */
export interface LifecycleExecutor {
  /** Live dispatch route for one group (scheduled pin resolution). */
  routeOf(group: BackgroundExecutionGroup): ExecutorPoolEntry[];
  /** The current worker pool; a wave keeps the one it started with (replaced on restore). */
  pool(): ExecutorFailoverPool;
  /** Pool failover acquisition for worker-lifecycle runners. */
  acquireAfterRoute(current: ExecutorPoolAssignment, routeOf: () => ExecutorPoolEntry[], signal: AbortSignal): Promise<ExecutorPoolLease | undefined>;
}

/**
 * Steering/command-transition operations. The controller stays the one home
 * of the steering tails and command-record transitions (queued → delivered →
 * acknowledged/failed); runners only invoke these at their existing steps.
 */
export interface LifecycleSteering {
  prestart(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): Promise<void>;
  continuation(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, instructions: string): Promise<string>;
  claimDeferred(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): Promise<Array<{ instruction: string; instructionId: string }>>;
  failUndelivered(task: BackgroundTaskRecord, reason: string): BackgroundCommandRecord[];
  failUndeliveredContinuation(task: BackgroundTaskRecord, reason: string): BackgroundCommandRecord[];
  acknowledgeInterrupt(task: BackgroundTaskRecord): Promise<void>;
  flushQueued(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, runtime: WorkerRunReports, control: ExecutorLiveControl): Promise<void>;
}

/**
 * The run registered for a task right now (./worker-dispatch), for reports only.
 * Undefined before its launch is registered and after it settled or detached.
 */
export interface LifecycleLiveControl {
  runtime(taskId: string): WorkerRunReports | undefined;
}

/**
 * Post-landing tolerated bookkeeping (finding 2): a failed step after a
 * successful landing can never regress the landed outcome; the failure is
 * recorded as activity/diagnostic instead. `onFailure` runs first, for a caller
 * that also reports the failed step in its own result.
 */
export interface LifecycleBookkeeping {
  tolerate(
    task: BackgroundTaskRecord, step: string, run: () => Promise<unknown>,
    outcome?: "landed" | "conflicted", onFailure?: (step: string, error: unknown) => void,
  ): Promise<void>;
}

/** #25/#154 Wave landings install gates through the controller and read the live store. */
export interface LifecycleGates {
  install(gate: ConflictGate): void;
  gateForTask(executionId: string, taskId: string): ConflictGate | undefined;
  criticalPrompt(gate?: ConflictGate): string | undefined;
}