/**
 * Wake/watch/launch-notice delivery mechanics (#222, #117, finding 14),
 * extracted from the background controller. This module owns the process-local
 * wake/delivery state — launch-notice gates, armed watch subscriptions, queued
 * checkpoint inspections, and the watch delivery timer — and sequences the
 * existing wake pipeline exactly: fault seam → watch housekeeping →
 * quiet/noisy lane decision → failure diagnostic or formatted event → the
 * Issue #222 launch-notice gate (awaited before any send) → explicit native
 * event sink, pi message, or notify fallback.
 *
 * It also keeps the process-local receipts of actionable outcomes sent to Pi
 * (#1214), which the review gate reads to hold automatic review until the
 * session has processed them.
 *
 * It owns no durable or admission state: the controller keeps command
 * admission (the identity/active-membership checks in watch()), every
 * authoritative group/task record, and pass live read projections in instead
 * of snapshots.
 */
import { randomUUID } from "node:crypto";
import { redactSensitiveText } from "../redaction";
import type { WorkerMessageChannel } from "./worker-message";
import { MIN_WAKE_INTERVAL_MS } from "../background-shell/jobs";
import { compileWatch, type WatchMatch, type WatchRules } from "./watch-pattern";
import type { WatchSource } from "./watch-events";
import { logApplicationEvent, type ApplicationEvent } from "../session-host/application-events";
import type { ApplicationReason, ApplicationSession } from "./application-log";
import {
  buildWakeFailureDiagnostic,
  capNotificationText,
  formatExecutionEvent,
  formatWakeFailureDiagnostic,
  formatWakeFailurePreamble,
  formatWatchEvent,
  isActionableWakeKind,
  isQuietSuppressedWake,
  notificationLane,
  deliveryForLane,
  subtaskNotificationMode,
  watchCheckpointDelivery,
  WAKE_FAILURE_NOTIFICATION_CAP,
  type SubtaskWakeDelivery,
  type SubtaskWakeKind,
  type WakeFailureDiagnostic,
} from "./subtask-notifications";
import type { ConflictGate as BackgroundConflictGate } from "./conflict-gate-store";
import type { BackgroundExecutionGroup } from "./background-group-store";
import { isActiveTaskState, type BackgroundTaskRecord, type BackgroundTaskState } from "./task-state";
import type { BackgroundInspection, BackgroundFaultHooks, BackgroundSchedulingSnapshot, BackgroundWatchSubscription } from "./background-controller";

/**
 * #682: one canonical managed event, already formatted exactly as the Pi
 * message would carry it, for an explicit native owner sink. `customType`,
 * `content`, `details`-equivalent identity fields, and `delivery` match the
 * Pi `sendMessage` payload and options field for field; nothing is
 * reformatted for the sink.
 */
export type ManagedNativeEvent =
  | {
    readonly customType: "pi-review-subtask-event";
    readonly kind: SubtaskWakeKind;
    readonly executionId: string | undefined;
    readonly taskId: string;
    readonly state: BackgroundTaskState;
    readonly content: string;
    readonly diagnostic: WakeFailureDiagnostic | undefined;
    readonly delivery: SubtaskWakeDelivery;
  }
  | {
    readonly customType: "pi-review-subtask-watch";
    readonly content: string;
    readonly executions: readonly WatchInspection[];
    readonly delivery: SubtaskWakeDelivery;
  };

/**
 * #682: explicit native owner delivery for canonical managed outcomes and
 * one-shot Watch checkpoints. Only a trusted native host that owns the
 * manager without a Pi session passes it; Pi hosts never do, so their
 * `sendMessage` path is unchanged. When present it is the sole transport for
 * these events (never Pi, never the generic notify fallback), consulted after
 * quiet suppression, Watch retirement, and the launch-notice gate.
 *
 * Like `pi.sendMessage`, it is invoked once and not awaited: a returned
 * promise is observed only for failure. Each event is a detached deep copy
 * of the canonical payload; the sink cannot mutate controller state through it. A throw or rejection is reported once
 * through `notify` as a delivery diagnostic and is never retried, and it never
 * changes the outcome of the work the event describes.
 */
export type ManagedNativeEventSink = (event: ManagedNativeEvent) => void | Promise<void>;

/**
 * Live environment projections for wake delivery. Config, pi transport, the
 * fault hook and every projection are read at each use — never captured — so
 * notification mode/config changes apply per send, exactly as before.
 */
export interface WakeDeliveryEnv {
  config(): import("../config").ReviewGateConfig;
  pi(): unknown;
  notify?(message: string): void | Promise<void>;
  /** #682: the explicit native owner sink, read at each send (see ManagedNativeEventSink). */
  nativeEventSink?(): ManagedNativeEventSink | undefined;
  /** #1309: application-log correlation ids of the owning conversation. */
  applicationSession?(): ApplicationSession | undefined;
  faults?(): Pick<BackgroundFaultHooks, "wake"> | undefined;
  /** The group record that owns a task (by reference; the controller's map). */
  groupOf(taskId: string): BackgroundExecutionGroup | undefined;
  schedulingSnapshot(group: BackgroundExecutionGroup, releasingTask?: BackgroundTaskRecord): BackgroundSchedulingSnapshot;
  inspect(executionId: string): BackgroundInspection;
  /** #25 multi-target: only a task's own gate. */
  gateForTask(executionId: string, taskId: string): BackgroundConflictGate | undefined;
}

/**
 * #1309: one Pi callback, or one watched execution of a checkpoint, in the
 * application log. Pre-transport decisions are shared. The host lane that owns
 * a native sink reports that transport's attempts and results itself.
 */
interface CallbackTrace {
  readonly session: ApplicationSession | undefined;
  readonly correlationId: string;
  readonly kind: SubtaskWakeKind | "watch";
  readonly executionId: string | undefined;
  readonly taskId?: string;
  readonly state?: BackgroundTaskState;
  readonly raisedAt: number;
  /** Set immediately before the one transport call. */
  sentAt?: number;
  /** No transport exists; a fallback notice failure is not a second miss. */
  unavailable?: boolean;
}

/**
 * #1214: one actionable outcome handed to Pi and not yet proved processed.
 * Pi's `sendMessage` returns void and the payload carries no receipt id, so the
 * message's own identity fields and exact content are what an injected custom
 * message is matched on.
 */
interface ReviewWakeReceipt extends CallbackTrace {
  readonly revision: number | undefined;
  readonly taskId: string;
  readonly state: BackgroundTaskState;
  readonly content: string;
  injected: boolean;
}

// Leave room for the execution header and native framing under 64 KiB.
const WORKER_BATCH_MAX_BYTES = 56 * 1024;

/**
 * #867: one watch covers either a whole execution or one task of it. The two
 * scopes of one execution, and each task's scope, are independent.
 */
interface WatchScope {
  readonly executionId: string;
  readonly taskId?: string;
}

/** Map key of one scope. A group watch keeps its plain execution id. */
function watchKey({ executionId, taskId }: WatchScope): string {
  return taskId === undefined ? executionId : `${executionId}\0${taskId}`;
}

/** Group-wide totals a task watch's snapshot leaves out. */
type GroupTotals = "peakConcurrency" | "historicalCount" | "archivedCount" | "scheduling";

/** A checkpoint snapshot. `watchTask` is set only for a task watch, whose
 * snapshot carries that task alone plus a count of its active siblings. */
export type WatchInspection = Omit<BackgroundInspection, GroupTotals> & Partial<Pick<BackgroundInspection, GroupTotals>> & {
  watchMatch?: WatchMatch;
  watchTask?: { taskId: string; otherActiveTasks: number };
};

function scopeOf(inspection: WatchInspection): WatchScope {
  return { executionId: inspection.executionId, taskId: inspection.watchTask?.taskId };
}

/** Reduce a group snapshot to one active task, or `undefined` once it is not
 * active. Sibling records and a sibling's conflict gate never leave here. */
function projectWatchedTask(inspection: BackgroundInspection, taskId: string): WatchInspection | undefined {
  const active = inspection.tasks.filter((task) => isActiveTaskState(task.state));
  const task = active.find((candidate) => candidate.taskId === taskId);
  if (!task) return undefined;
  const { conflictGate, peakConcurrency: _peak, historicalCount: _historical, archivedCount: _archived, scheduling: _scheduling, ...group } = inspection;
  return {
    ...group,
    activeCount: 1,
    ...(conflictGate?.taskId === taskId ? { conflictGate } : {}),
    tasks: [task],
    watchTask: { taskId, otherActiveTasks: active.length - 1 },
  };
}

/**
 * Wake, watch, and launch-notice delivery. The controller delegates its
 * public watch()/wake() names here after its own admission/fence checks;
 * every timer and pending inspection lives in this module.
 */
export class WakeDelivery {
  /**
   * Issue #222: pending launch-notice gates by execution id. Set only by a
   * non-model-initiated start/add (human command or scheduler), or human steer,
   * that carries a notice; process-local and never persisted, cleared when the
   * group retires or the controller detaches. A restored group never
   * resurrects its gate — restarts deliver the ordinary notifications without
   * one.
   */
  readonly launchNoticeGates = new Map<string, Promise<void>>();
  /** Armed watches by {@link watchKey}. */
  readonly watches = new Map<string, {
    timer?: ReturnType<typeof setTimeout>;
    subscription: BackgroundWatchSubscription;
    correlationId: string;
    match?: ReturnType<typeof compileWatch>;
  }>();
  private readonly nextPatternWake = new Map<string, number>();
  /** Follow one arming through batching without adding metadata to the inspection sent to Pi. */
  private readonly watchIds = new WeakMap<WatchInspection, string>();
  pendingWatchInspections: WatchInspection[] = [];
  watchDeliveryTimer?: ReturnType<typeof setTimeout>;
  /** #1214: outstanding Pi completion/failure sends, in send order. */
  private reviewWakes: ReviewWakeReceipt[] = [];

  constructor(private readonly env: WakeDeliveryEnv) {}

  private readonly workerBatches = new Map<BackgroundExecutionGroup, { lines: string[]; bytes: number }>();

  workerChannel(
    group: BackgroundExecutionGroup, task: BackgroundTaskRecord, adapter: string,
    active: () => boolean, ownsGroup: () => boolean, deliveryCurrent = true,
    reportedUnavailable = new Set<string>(),
  ): WorkerMessageChannel | undefined {
    const firstUnavailable = () => {
      if (!active() || reportedUnavailable.has(adapter)) return false;
      reportedUnavailable.add(adapter);
      return true;
    };
    const sink = this.env.nativeEventSink?.();
    const pi = this.env.pi();
    if (!deliveryCurrent || (!sink && (!isRecord(pi) || typeof pi.sendMessage !== "function"))) {
      if (!firstUnavailable()) return undefined;
      // No return route. The launch result also warns the caller when the
      // native host lacks a sender, since it may have no local notifier.
      void Promise.resolve().then(() => {
        if (ownsGroup()) return this.env.notify?.(`SubtasksSend unavailable for ${task.taskId}: parent has no active message transport.`);
      }).catch(() => undefined);
      return undefined;
    }
    const enqueue = (line: string) => {
      if (!active()) return;
      const pending = this.workerBatches.get(group);
      const bytes = Buffer.byteLength(line, "utf8");
      if (pending && pending.bytes + 1 + bytes <= WORKER_BATCH_MAX_BYTES) {
        pending.lines.push(line);
        pending.bytes += 1 + bytes; // newline separator
        return;
      }
      const batch = { lines: [line], bytes };
      this.workerBatches.set(group, batch);
      // A worker can finish before the batch flushes. An already submitted
      // message still belongs to this owner, never to a replacement session.
      setTimeout(() => {
        if (this.workerBatches.get(group) === batch) this.workerBatches.delete(group);
        void this.deliverWorkerBatch(group, task, batch.lines, ownsGroup).catch(() => undefined);
      }, 25);
    };
    const unavailable = (reason: string) => {
      if (firstUnavailable()) enqueue(`${task.taskId}: SubtasksSend unavailable (${reason}).`);
    };
    if (adapter === "run-as-binary") {
      unavailable(adapter);
      return undefined;
    }
    return {
      send: message => enqueue(`${task.taskId}: ${JSON.stringify(redactSensitiveText(message))}`),
      unavailable,
    };
  }

  private async deliverWorkerBatch(
    group: BackgroundExecutionGroup, task: BackgroundTaskRecord, lines: string[],
    ownsGroup: () => boolean,
  ): Promise<void> {
    let pending: Promise<void> | undefined;
    do {
      pending = this.launchNoticeGateOf(group);
      await pending;
    } while (pending !== this.launchNoticeGateOf(group));
    if (!ownsGroup()) return;
    const content = [`Worker messages (advisory) · ${group.executionId}`, ...lines].join("\n");
    const delivery = deliveryForLane("now");
    const sink = this.env.nativeEventSink?.();
    if (sink) {
      this.deliverNative(sink, {
        customType: "pi-review-subtask-event", kind: "attention", executionId: group.executionId,
        taskId: task.taskId, state: task.state, content, diagnostic: undefined, delivery,
      }, "worker message");
      return;
    }
    const pi = this.env.pi();
    if (!isRecord(pi) || typeof pi.sendMessage !== "function") {
      await this.env.notify?.(`Worker message delivery unavailable for ${group.executionId}.`);
      return;
    }
    try {
      // A batch can contain several senders. It is not the first sender's
      // lifecycle event, even if that task settled before this flush.
      await pi.sendMessage({ customType: "pi-review-worker-messages", content, display: true,
        details: { executionId: group.executionId } }, delivery);
    } catch (error) {
      await this.env.notify?.(`review gate: worker message could not be delivered: ${messageOf(error)}`);
    }
  }

  /**
   * #1214: task ids whose completion or failure was sent to Pi but not yet
   * proved processed, deduplicated in send order. A wake still waiting ahead
   * of its send (fault seam, launch notice) has no receipt yet, and outcomes
   * confirmed by a tool result or delivered through the native sink or the
   * notify fallback never get one.
   */
  pendingReviewWakes(): readonly string[] {
    return [...new Set(this.reviewWakes.map((receipt) => receipt.taskId))];
  }

  /**
   * #1214: record that Pi injected a tracked outcome into the transcript
   * (`message_start`). This proves injection, not processing. One injected
   * message advances exactly one receipt.
   */
  observeReviewWake(message: unknown): void {
    if (!isRecord(message) || message.role !== "custom" || message.customType !== "pi-review-subtask-event") return;
    const details = message.details;
    if (!isRecord(details)) return;
    const receipt = this.reviewWakes.find((candidate) => !candidate.injected
      && candidate.taskId === details.taskId
      && candidate.executionId === details.executionId
      && candidate.state === details.state
      && candidate.content === message.content);
    if (!receipt) return;
    receipt.injected = true;
    // The only proof of delivery: Pi put this exact message in the transcript.
    this.logCallback(receipt, "callback.receipt", "delivered", { waitMs: Date.now() - receipt.sentAt! });
  }

  /**
   * #1214: a normally finished assistant response (`message_end`) processed
   * every outcome injected before it. An aborted or failed response proves
   * nothing, and a response never clears an outcome that is still queued.
   */
  observeReviewResponse(message: unknown): void {
    if (!isRecord(message)) return;
    // Escape/dequeue can discard a steer without ever injecting it. A completed
    // inspection in the transcript is another way to supply the same result.
    // A prior read, failed tool, or unrelated prompt does not settle the debt.
    if (message.role === "toolResult" && message.toolName === "SubtasksInspect" && message.isError === false) {
      const details = message.details;
      if (!isRecord(details) || details.action !== "inspect" || !Array.isArray(details.tasks)
        || typeof details.revision !== "number" || !Number.isSafeInteger(details.revision)) return;
      for (const receipt of this.reviewWakes) {
        if (!receipt.injected && receipt.executionId !== undefined && receipt.executionId === details.executionId
          && receipt.revision !== undefined && details.revision >= receipt.revision
          && details.tasks.some(task => isRecord(task) && task.taskId === receipt.taskId)) {
          receipt.injected = true;
          this.logCallback(receipt, "callback.recovery", "recovered", { reason: "snapshot" });
        }
      }
      return;
    }
    if (message.role !== "assistant") return;
    const stopReason = message.stopReason;
    if (stopReason !== "stop" && stopReason !== "toolUse" && stopReason !== "length") return;
    this.reviewWakes = this.reviewWakes.filter((receipt) => !receipt.injected);
  }

  /** #1214: drop every receipt when the owning Pi session changes. */
  clearReviewWakes(reason: ApplicationReason = "session-changed"): void {
    for (const receipt of this.reviewWakes) {
      if (!receipt.injected) this.logCallback(receipt, "callback.receipt", "unknown", { reason, level: "warn" });
    }
    this.reviewWakes = [];
  }

  setLaunchNoticeGate(executionId: string, gate: Promise<void>): void {
    const prior = this.launchNoticeGates.get(executionId);
    // Concurrent add/steer requests share this one ordering lane; none may
    // replace another pending notice and release its dependent outcomes early.
    const pending = prior ? Promise.all([prior, gate]).then(() => undefined) : gate;
    this.launchNoticeGates.set(executionId, pending);
  }

  clearLaunchNoticeGate(executionId: string): void {
    this.launchNoticeGates.delete(executionId);
  }

  clearLaunchNoticeGates(): void {
    this.launchNoticeGates.clear();
  }

  /**
   * Issue #222 / Issue #26: the pending launch-notice gate of one execution,
   * undefined when the execution was launched by the model (no notice) or its
   * notice already resolved. Always resolves; the bounded window guarantees a
   * wedged or failed delivery can never strand result notifications.
   */
  private launchNoticeGateOf(group: BackgroundExecutionGroup | undefined): Promise<void> | undefined {
    if (!group) return undefined;
    return this.launchNoticeGates.get(group.executionId);
  }

  /** Arm a one-shot watch checkpoint subscription for an inspected execution,
   * or for one of its tasks. It replaces only the same scope's prior watch.
   * The controller has already resolved the admission identity/active checks. */
  armWatch(executionId: string, afterMs: number | undefined, rules?: WatchRules, taskId?: string): BackgroundWatchSubscription {
    if (afterMs === undefined && !rules) throw new Error("Watch requires after or wake_on.match");
    const match = rules && compileWatch(rules);
    const scope: WatchScope = { executionId, taskId };
    const replaced = this.cancelWatch(executionId, "replaced", taskId);
    const armedAt = new Date().toISOString();
    const subscription: BackgroundWatchSubscription = {
      executionId,
      ...(taskId === undefined ? {} : { taskId }),
      armedAt,
      ...(afterMs === undefined ? {} : { afterMs, dueAt: new Date(Date.parse(armedAt) + afterMs).toISOString() }),
      replaced,
    };
    const timer = afterMs === undefined ? undefined : setTimeout(() => this.queueWatchDelivery(scope, subscription), afterMs);
    timer?.unref?.();
    const correlationId = randomUUID();
    this.watches.set(watchKey(scope), { timer, subscription, correlationId, match });
    this.logWatch(scope, correlationId, "callback.attempt", "deferred", "watch");
    return subscription;
  }

  /** Whether a new event of this task could still match an armed watch. */
  watchesEvents(executionId: string, taskId: string): boolean {
    return !!this.watches.get(executionId)?.match || !!this.watches.get(watchKey({ executionId, taskId }))?.match;
  }

  /** Offer one worker event to its group's watch and to its own task's watch. */
  observeWatch(executionId: string, taskId: string, source: WatchSource, payload: unknown): void {
    this.observeScope({ executionId }, taskId, source, payload);
    this.observeScope({ executionId, taskId }, taskId, source, payload);
  }

  private observeScope(scope: WatchScope, taskId: string, source: WatchSource, payload: unknown): void {
    const current = this.watches.get(watchKey(scope));
    if (!current?.match) return;
    const { subscription } = current;
    if (subscription.dueAt && Date.now() >= Date.parse(subscription.dueAt)) {
      clearTimeout(current.timer);
      this.queueWatchDelivery(scope, subscription);
      return;
    }
    let hit: WatchMatch | undefined;
    try {
      hit = current.match(taskId, source, payload);
    } catch {
      // A malformed adapter value must not interrupt worker event handling.
      return;
    }
    if (!hit) return;
    // The first match wins even during cooldown. Keep only the redacted hit;
    // replacement and lifecycle cancellation still own the deferred timer.
    current.match = undefined;
    clearTimeout(current.timer);
    const delay = (this.nextPatternWake.get(watchKey(scope)) ?? 0) - Date.now();
    if (delay <= 0) return this.queueWatchDelivery(scope, subscription, hit);
    current.timer = setTimeout(() => this.queueWatchDelivery(scope, subscription, hit), delay);
    current.timer.unref?.();
  }

  /** Cancel one scope's armed or queued watch: the group's, or `taskId`'s. */
  cancelWatch(executionId: string, reason: ApplicationReason, taskId?: string): boolean {
    const scope: WatchScope = { executionId, taskId };
    const key = watchKey(scope);
    const current = this.watches.get(key);
    const pending = this.pendingWatchInspections.find(inspection => watchKey(scopeOf(inspection)) === key);
    const correlationId = current?.correlationId ?? (pending && this.watchIds.get(pending));
    if (correlationId) this.logWatch(scope, correlationId, "callback.missed", "cancelled", reason);
    if (current) clearTimeout(current.timer);
    this.watches.delete(key);
    this.pendingWatchInspections = this.pendingWatchInspections.filter((inspection) => watchKey(scopeOf(inspection)) !== key);
    return current !== undefined;
  }

  /**
   * #867: a task watch ends with the run it was armed for. Interruption and
   * other stops can settle a task without an actionable wake, and a wake runs
   * only after the save, so the controller calls this for every saved
   * transition. Otherwise an old watch could fire on a later continuation.
   * Group watches keep their wake-driven retirement.
   */
  retireSettledTaskWatches(group: BackgroundExecutionGroup): void {
    if (this.watches.size === 0 && this.pendingWatchInspections.length === 0) return;
    for (const task of group.tasks) {
      if (!isActiveTaskState(task.state)) this.cancelWatch(group.executionId, "superseded", task.taskId);
    }
  }

  /** Whether a due task checkpoint still describes an active task. */
  private stillActive(inspection: WatchInspection): boolean {
    const taskId = inspection.watchTask?.taskId;
    if (taskId === undefined) return true;
    const task = this.env.groupOf(taskId)?.tasks.find((candidate) => candidate.taskId === taskId);
    if (task && isActiveTaskState(task.state)) return true;
    this.logWatch(scopeOf(inspection), this.watchIds.get(inspection)!, "callback.missed", "skipped", "superseded");
    return false;
  }

  clearWatches(reason: ApplicationReason = "session-changed"): void {
    this.nextPatternWake.clear();
    const scopes = [...[...this.watches.values()].map(({ subscription }): WatchScope => subscription), ...this.pendingWatchInspections.map(scopeOf)];
    for (const { executionId, taskId } of scopes) this.cancelWatch(executionId, reason, taskId);
    if (this.watchDeliveryTimer) clearTimeout(this.watchDeliveryTimer);
    this.watchDeliveryTimer = undefined;
  }

  private queueWatchDelivery(scope: WatchScope, expected: BackgroundWatchSubscription, hit?: WatchMatch): void {
    const key = watchKey(scope);
    const current = this.watches.get(key);
    if (!current || current.subscription !== expected) return;
    this.watches.delete(key);
    let inspection: WatchInspection | undefined;
    try {
      const group = this.env.inspect(scope.executionId);
      inspection = scope.taskId === undefined ? group : projectWatchedTask(group, scope.taskId);
    } catch {
      this.logWatch(scope, current.correlationId, "callback.missed", "failed", "missing");
      return;
    }
    if (!inspection || inspection.activeCount === 0) {
      this.logWatch(scope, current.correlationId, "callback.missed", "skipped", "superseded");
      return;
    }
    if (hit) {
      // Do not pair the redacted hit with an unredacted activity preview.
      inspection = { ...inspection, watchMatch: hit, tasks: inspection.tasks.map(task => ({ ...task, activity: [] })) };
    }
    this.watchIds.set(inspection, current.correlationId);
    this.pendingWatchInspections.push(inspection);
    if (this.watchDeliveryTimer) return;
    this.watchDeliveryTimer = setTimeout(() => {
      this.watchDeliveryTimer = undefined;
      // A task can settle inside this window before its save or wake runs.
      const pending = this.pendingWatchInspections.splice(0).filter((inspection) => this.stillActive(inspection));
      if (pending.length > 0) void this.deliverWatchInspections(pending);
    }, 25);
    this.watchDeliveryTimer.unref?.();
  }

  private async deliverWatchInspections(inspections: WatchInspection[]): Promise<void> {
    const now = Date.now();
    for (const [id, until] of this.nextPatternWake) if (until <= now) this.nextPatternWake.delete(id);
    for (const item of inspections) {
      if (item.watchMatch) this.nextPatternWake.set(watchKey(scopeOf(item)), now + MIN_WAKE_INTERVAL_MS);
    }
    const content = formatWatchEvent(inspections, this.env.config());
    const sink = this.env.nativeEventSink?.();
    if (sink) {
      this.deliverNative(sink, {
        customType: "pi-review-subtask-watch",
        content,
        executions: inspections,
        delivery: watchCheckpointDelivery(),
      }, "subtask watch notification");
      return;
    }
    const pi = this.env.pi();
    const traces = inspections.map(inspection => this.watchTrace(scopeOf(inspection), this.watchIds.get(inspection)!));
    if (!isRecord(pi) || typeof pi.sendMessage !== "function") {
      for (const trace of traces) this.logCallback(trace, "callback.missed", "unavailable", { reason: "sender-unavailable", level: "warn" });
      await this.env.notify?.(content);
      return;
    }
    this.logAttempts(traces);
    try {
      pi.sendMessage({
        customType: "pi-review-subtask-watch",
        content,
        display: true,
        details: { executions: inspections },
      }, watchCheckpointDelivery());
      this.logSettled(traces, "sent");
    } catch (error) {
      this.logSettled(traces, "failed", "delivery-failed");
      await this.env.notify?.(`review gate: subtask watch notification could not be delivered: ${messageOf(error)}`);
    }
  }

  /**
   * #117 review fix: wake-side watch housekeeping, separated from notification
   * delivery. When a task stops, its actionable wake retires the owning group's
   * one-shot watch and the task's own (#867), never a sibling task's — both the
   * armed checkpoint timer and any queued checkpoint inspection — so a stale
   * checkpoint can never fire after the event it was watching for. A "failure"
   * about a task that is still active, such as a steer that could not be
   * applied, is not that event and leaves every watch armed.
   * Tool-result-suppressed completions (model force-merge /
   * mark-clean) run this same housekeeping; only the notification itself is
   * folded into the caller's direct result instead of being delivered.
   */
  retireWakeWatch(
    task: BackgroundTaskRecord,
    kind: SubtaskWakeKind,
    eventSnapshot?: { group: BackgroundExecutionGroup; task: BackgroundTaskRecord },
  ): void {
    if (!isActionableWakeKind(kind) || isActiveTaskState((eventSnapshot?.task ?? task).state)) return;
    const owner = eventSnapshot?.group ?? this.env.groupOf(task.taskId);
    if (!owner) return;
    this.cancelWatch(owner.executionId, "superseded");
    this.cancelWatch(owner.executionId, "superseded", task.taskId);
  }

  /** The caller reports this outcome another way: housekeeping, no delivery. */
  suppressWake(
    task: BackgroundTaskRecord,
    kind: SubtaskWakeKind,
    eventSnapshot: { group: BackgroundExecutionGroup; task: BackgroundTaskRecord },
    reason: ApplicationReason,
  ): void {
    this.retireWakeWatch(task, kind, eventSnapshot);
    this.logCallback(this.trace(kind, eventSnapshot.group.executionId, randomUUID(), eventSnapshot.task), "callback.attempt", "skipped", { reason });
  }

  /** True while the live owner still holds this exact task, running, at the
   *  generation the attention notice was raised for. */
  private attentionStillCurrent(
    raised: BackgroundTaskRecord,
    raisedOwner: BackgroundExecutionGroup | undefined,
  ): boolean {
    const live = this.env.groupOf(raised.taskId);
    if (!live || (raisedOwner && live.executionId !== raisedOwner.executionId)) return false;
    const liveTask = live.tasks.find((candidate) => candidate.taskId === raised.taskId);
    return liveTask !== undefined && liveTask.state === "running" && liveTask.generation === raised.generation;
  }

  async wake(
    task: BackgroundTaskRecord,
    kind: SubtaskWakeKind,
    content: string,
    eventSnapshot?: { group: BackgroundExecutionGroup; task: BackgroundTaskRecord },
    recoveryStep?: string,
  ): Promise<void> {
    const trace = this.trace(
      kind,
      (eventSnapshot?.group ?? this.env.groupOf(task.taskId))?.executionId,
      randomUUID(),
      eventSnapshot?.task ?? task,
    );
    try {
      await this.deliverWake(task, kind, content, eventSnapshot, trace, recoveryStep);
    } catch (error) {
      // Failed before any transport was called; a transport logs its own result.
      if (trace.sentAt === undefined && !trace.unavailable) {
        this.logCallback(trace, "callback.missed", "failed", { reason: "error", level: "warn" });
      }
      throw error;
    }
  }

  private async deliverWake(
    task: BackgroundTaskRecord,
    kind: SubtaskWakeKind,
    content: string,
    eventSnapshot: { group: BackgroundExecutionGroup; task: BackgroundTaskRecord } | undefined,
    trace: CallbackTrace,
    recoveryStep: string | undefined,
  ): Promise<void> {
    const env = this.env;
    const conflictFailure = kind === "failure" && task.state === "conflicted";
    await env.faults?.()?.wake?.({ taskId: task.taskId, taskState: task.state, kind });
    // Finding 14: wake eligibility, lanes, and delivery shapes are policy owned
    // by ./subtask-notifications; this method only sequences the fault seam,
    // watch housekeeping (retireWakeWatch), persistence-aware snapshots, and
    // delivery.
    this.retireWakeWatch(task, kind, eventSnapshot);
    const mode = subtaskNotificationMode(env.config());
    if (isQuietSuppressedWake(kind, mode)) {
      this.logCallback(trace, "callback.attempt", "skipped", { reason: "disabled", level: "debug" });
      return;
    }
    const lane = notificationLane(kind);
    const owner = env.groupOf(task.taskId);
    const eventOwner = eventSnapshot?.group ?? owner;
    const eventTask = eventSnapshot?.task ?? task;
    const scheduling = eventOwner
      ? env.schedulingSnapshot(eventOwner, kind === "completion" ? eventTask : undefined)
      : undefined;
    // Failures never reuse the generic event body: it embeds raw wake content,
    // task titles, landed paths, and the incomplete-task list. Failures get a
    // dedicated preamble built only from the curated diagnostic, so every
    // model-controlled character passes through field-level bounding first.
    const diagnostic = kind === "failure" && owner
      ? buildWakeFailureDiagnostic({
        group: owner,
        task: eventTask,
        content,
        // #25 multi-target: only this exact task's own gate.
        conflictGate: env.gateForTask(owner.executionId, eventTask.taskId),
        recoveryStep,
      })
      : undefined;
    const deliveredContent = diagnostic
      ? capNotificationText(
        `${formatWakeFailurePreamble(diagnostic)}\n\nFailure recovery diagnostic (curated and bounded; use SubtasksInspect for the full current snapshot):\n${formatWakeFailureDiagnostic(diagnostic)}`,
        WAKE_FAILURE_NOTIFICATION_CAP,
      )
      : eventOwner
        ? formatExecutionEvent(eventOwner, eventTask, kind, content, scheduling)
        : content;
    const delivery = deliveryForLane(lane);
    // Issue #222: every result notification for a non-model-initiated launch
    // waits behind that launch's notice first (auto-resolving bounded gate),
    // so a fast completion can never precede the notice that names the task.
    let pending: Promise<void> | undefined;
    do {
      pending = this.launchNoticeGateOf(eventOwner ?? owner);
      await pending;
      // A new human action may install its gate while this wake awaits an
      // earlier notice. Recheck the same canonical lane before sending.
    } while (pending !== this.launchNoticeGateOf(eventOwner ?? owner));
    // #596 part 2: an attention notice talks about a task that is still
    // running. It may have waited behind a launch or steer notice above, so
    // recheck the LIVE record before either transport: a task that stopped,
    // moved to another owner, or restarted as a new generation meanwhile is
    // never reported as running and blocked.
    // MarkClean can land the task while its conflict wake is queued behind
    // a launch notice. Neither transport should request obsolete recovery.
    if ((conflictFailure && task.state === "landed") ||
        (kind === "attention" && !this.attentionStillCurrent(eventTask, eventOwner))) {
      this.logCallback(trace, "callback.missed", "skipped", { reason: "superseded" });
      return;
    }
    const sink = env.nativeEventSink?.();
    if (sink) {
      this.deliverNative(sink, {
        customType: "pi-review-subtask-event",
        kind,
        executionId: eventOwner?.executionId,
        taskId: eventTask.taskId,
        state: eventTask.state,
        content: deliveredContent,
        diagnostic,
        delivery,
      }, "task notification");
      return;
    }
    const pi = env.pi();
    if (!isRecord(pi) || typeof pi.sendMessage !== "function") {
      trace.unavailable = true;
      this.logCallback(trace, "callback.missed", "unavailable", { reason: "sender-unavailable", level: "warn" });
      await env.notify?.(deliveredContent);
      return;
    }
    this.logAttempts([trace]);
    // #1214: record the receipt before sending, because a host may inject the
    // message, and even finish the response, inside the synchronous call.
    const receipt: ReviewWakeReceipt | undefined = isActionableWakeKind(kind)
      ? { ...trace, executionId: eventOwner?.executionId, revision: eventOwner?.revision, taskId: eventTask.taskId, state: eventTask.state, content: deliveredContent, injected: false }
      : undefined;
    if (receipt) this.reviewWakes.push(receipt);
    try {
      pi.sendMessage({
        customType: "pi-review-subtask-event",
        content: deliveredContent,
        display: true,
        details: { executionId: eventOwner?.executionId, taskId: eventTask.taskId, state: eventTask.state, diagnostic },
      }, delivery);
      // Transport acceptance is separate from transcript injection, even
      // when Pi emits the receipt synchronously inside sendMessage.
      this.logSettled([trace], "sent");
    } catch (error) {
      this.logSettled([trace], receipt?.injected ? "partial" : "failed", "delivery-failed");
      // A send refused before injection queued nothing. One that injected and
      // then threw did reach the transcript, so its receipt still stands.
      if (receipt && !receipt.injected) {
        this.reviewWakes = this.reviewWakes.filter((candidate) => candidate !== receipt);
      }
      await env.notify?.(`review gate: task notification could not be delivered: ${messageOf(error)}`);
    }
  }

  private trace(kind: CallbackTrace["kind"], executionId: string | undefined, correlationId: string, task?: BackgroundTaskRecord): CallbackTrace {
    return {
      session: this.env.applicationSession?.(), correlationId, kind, executionId,
      taskId: task?.taskId, state: task?.state, raisedAt: Date.now(),
    };
  }

  private logCallback(
    trace: CallbackTrace,
    event: ApplicationEvent["event"],
    outcome: ApplicationEvent["outcome"],
    extra: Pick<ApplicationEvent, "reason" | "level" | "waitMs" | "durationMs"> = {},
  ): void {
    logApplicationEvent({
      ...trace.session, event, outcome, kind: trace.kind, correlationId: trace.correlationId,
      executionId: trace.executionId, taskId: trace.taskId, current: trace.state, ...extra,
    });
  }

  private watchTrace({ executionId, taskId }: WatchScope, correlationId: string): CallbackTrace {
    return { ...this.trace("watch", executionId, correlationId), taskId };
  }

  private logWatch(scope: WatchScope, correlationId: string, event: ApplicationEvent["event"], outcome: ApplicationEvent["outcome"], reason: ApplicationReason): void {
    this.logCallback(this.watchTrace(scope, correlationId), event, outcome, { reason });
  }

  private logAttempts(traces: readonly CallbackTrace[]): void {
    for (const trace of traces) {
      trace.sentAt = Date.now();
      this.logCallback(trace, "callback.attempt", "started", { waitMs: trace.sentAt - trace.raisedAt });
    }
  }

  private logSettled(traces: readonly CallbackTrace[], outcome: "sent" | "failed" | "partial", reason?: ApplicationReason): void {
    for (const trace of traces) {
      this.logCallback(trace, "callback.delivery", outcome, {
        reason, durationMs: Date.now() - trace.sentAt!, level: outcome === "sent" ? "info" : "warn",
      });
    }
  }

  /**
   * One sink attempt, mirroring the Pi transport boundary: invoked once
   * (synchronously, up to its first await), never awaited by the caller, never
   * retried. The sink receives a detached deep copy, so mutating the payload
   * can never rewrite controller task, activity, or diagnostic state. Cloning,
   * a synchronous throw, a rejection, or a throw while observing the returned
   * promise all stay inside this one failure boundary and become one delivery
   * diagnostic (as on the Pi path); none can reach the caller, so a landed
   * outcome stays landed and no unhandled rejection escapes.
   */
  private deliverNative(sink: ManagedNativeEventSink, event: ManagedNativeEvent, label: string): void {
    const report = (error: unknown): void => {
      try {
        void Promise.resolve(this.env.notify?.(`review gate: ${label} could not be delivered: ${messageOf(error)}`)).catch(() => undefined);
      } catch {
        // The diagnostic itself is best effort.
      }
    };
    void (async () => {
      try {
        await sink(Object.freeze(structuredClone(event)));
      } catch (error) {
        report(error);
      }
    })();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}