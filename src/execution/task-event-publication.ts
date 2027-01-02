/**
 * Publication of worker results: the one owner of the transaction that commits
 * a task's new state, seals the event describing it, and announces that event.
 *
 * - Commit: when the group is saved and its associations published, and what a
 *   failed step means for the outcome being announced.
 * - Seal: an event describes the task at its transition, but carries the
 *   revision its own save made durable. Only this module sees both halves, so
 *   no caller can announce an event that was never captured or settled.
 * - Announce: which wake follows, and whether it still applies after the save.
 *
 * Every event lives inside one call; nothing is kept between calls. The runners
 * decide the outcome, its prose, and its transition before they publish it. The
 * journal owns revisions and write order, and wake delivery owns transport.
 * Recovery commands publish their own results, because they fold actor-dependent
 * aggregates and durability warnings into what they return.
 */
import type { BackgroundExecutionGroup } from "./background-group-store";
import type {
  LifecycleActivity,
  LifecycleBookkeeping,
  LifecycleIndicator,
  LifecycleNotify,
  PersistedGroupRevision,
  WakeKind,
} from "./task-lifecycle-services";
import type { BackgroundTaskRecord } from "./task-state";

/** The group and task as one event reports them. */
export interface EventSnapshot {
  readonly group: BackgroundExecutionGroup;
  readonly task: BackgroundTaskRecord;
}

export interface TaskEventPorts {
  /** Synchronous through the registration of its write; resolves with what that write made durable. */
  save(group: BackgroundExecutionGroup): Promise<PersistedGroupRevision>;
  publishAssociations(): Promise<void>;
  /** Without an event, delivery reads the live record. */
  wake(task: BackgroundTaskRecord, kind: WakeKind, content: string, event?: EventSnapshot): Promise<void>;
  notify: LifecycleNotify;
  activity: LifecycleActivity;
  bookkeeping: LifecycleBookkeeping;
  indicator: LifecycleIndicator;
}

/** How a finished task is announced: a failure when part of the request was not applied. */
export interface ResultWake {
  kind: "completion" | "failure";
  content: string;
}

export interface ProgressEvent {
  /** The notice of the transition this progress made, when it made one. */
  transition?: string;
  /** #596 part 2: an actionable notice about a task that keeps running. */
  attention?: string;
  /** What to call this progress when its save fails; omitted when that failure is not reported. */
  reportUnsavedAs?: string;
}

/**
 * One event between its capture and its announcement. It becomes an
 * {@linkcode EventSnapshot} only by settling the save it was captured for.
 */
class CapturedEvent {
  private readonly event: EventSnapshot;

  constructor(group: BackgroundExecutionGroup, task: BackgroundTaskRecord) {
    // #228: a transition adds to the timing in place, and the event's runtime is
    // read from it later, so a task continued before then must not change it.
    const tasks = group.tasks.map((candidate) => ({
      ...candidate,
      ...(candidate.timingAccumulator ? { timingAccumulator: { ...candidate.timingAccumulator } } : {}),
    }));
    this.event = {
      group: { ...group, tasks },
      task: tasks.find((candidate) => candidate.taskId === task.taskId)!,
    };
  }

  /** The save succeeded. Later saves may already have moved the live group on, so only its receipt counts. */
  durable(persisted: PersistedGroupRevision): EventSnapshot {
    const { group } = this.event;
    group.revision = persisted.revision;
    group.updatedAt = persisted.updatedAt;
    group.peakConcurrency = persisted.peakConcurrency;
    group.integritySha256 = persisted.integritySha256;
    return this.event;
  }

  /** The save failed and the outcome stands anyway: the event keeps the revision it was captured at. */
  unsaved(): EventSnapshot {
    return this.event;
  }
}

export class TaskEventPublication {
  constructor(private readonly ports: TaskEventPorts) {}

  /**
   * Save a running task's progress, then announce what it changed. Returns once
   * the save is registered and its events are captured; delivery follows the
   * save and is not awaited.
   */
  progress(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    { transition, attention, reportUnsavedAs }: ProgressEvent,
  ): void {
    const { ports } = this;
    const saved = ports.save(group);
    void saved.catch((error) => reportUnsavedAs === undefined
      ? undefined
      : ports.notify(`review gate: failed to persist ${reportUnsavedAs}: ${messageOf(error)}`));
    if (transition) {
      const captured = new CapturedEvent(group, task);
      void saved.then((persisted) => ports.wake(task, "state", transition, captured.durable(persisted))).catch(() => undefined);
    }
    // #596 part 2: an adapter attention notice (a settlement that cannot complete
    // for a verified reason) is actionable in quiet AND noisy modes, changes no
    // task state, and retires no watch. Deliver it after its progress is saved,
    // unless the task stopped running meanwhile.
    if (attention !== undefined && task.state === "running") {
      const captured = new CapturedEvent(group, task);
      void saved.then((persisted) => {
        if (task.state !== "running") return;
        return ports.wake(task, "attention", attention, captured.durable(persisted));
      }).catch(() => undefined);
    }
    ports.indicator.update();
  }

  /**
   * Announce a settled report only after it is durable and associated. Any
   * failure rejects, and the caller's launch settles it. Call it in the same
   * turn as the transition.
   *
   * `describe` chooses what the wake reports: the task at its transition, or the
   * live record at delivery.
   */
  async reported(
    group: BackgroundExecutionGroup,
    task: BackgroundTaskRecord,
    wake: ResultWake,
    describe: "transition" | "live",
  ): Promise<void> {
    const { ports } = this;
    const captured = describe === "transition" ? new CapturedEvent(group, task) : undefined;
    const persisted = await ports.save(group);
    await ports.publishAssociations();
    await ports.wake(task, wake.kind, wake.content, captured?.durable(persisted));
    ports.indicator.update();
  }

  /**
   * Announce a landing. The source workspace already changed (finding 2), so a
   * failed step is recorded and the next one still runs: none can prevent or
   * reclassify the landing. Call it in the same turn as the transition.
   */
  async landed(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, wake: ResultWake): Promise<void> {
    const { ports } = this;
    const captured = new CapturedEvent(group, task);
    ports.indicator.update();
    let persisted: PersistedGroupRevision | undefined;
    await ports.bookkeeping.tolerate(task, "durable save", async () => {
      persisted = await ports.save(group);
    });
    await ports.bookkeeping.tolerate(task, "association publish", () => ports.publishAssociations());
    const event = persisted ? captured.durable(persisted) : captured.unsaved();
    await ports.bookkeeping.tolerate(task, "completion wake", () => ports.wake(task, wake.kind, wake.content, event));
  }

  /**
   * Record a landed task's final fields, and any bookkeeping failure noted since
   * its landing was announced. Announces nothing; its failures are tolerated too.
   */
  async reconfirmLanded(group: BackgroundExecutionGroup, task: BackgroundTaskRecord): Promise<void> {
    const { ports } = this;
    await ports.bookkeeping.tolerate(task, "durable save", async () => {
      await ports.save(group);
    });
    await ports.bookkeeping.tolerate(task, "association publish", () => ports.publishAssociations());
  }

  /**
   * Record a stopped task before waking with its recovery notice, if it has one.
   * A bookkeeping error must not replace a pending notice with a generic launch
   * failure or send both, so it is added to the notice; without one it rejects.
   */
  async stopped(group: BackgroundExecutionGroup, task: BackgroundTaskRecord, notice?: string): Promise<void> {
    const { ports } = this;
    const state = task.state;
    try {
      await ports.save(group);
      await ports.publishAssociations();
    } catch (error) {
      if (!notice) throw error;
      const warning = `Failed to persist ${state} outcome: ${messageOf(error)}`;
      ports.activity.add(task, "bookkeeping", warning);
      notice += `\n${warning}`;
      // Keep the same final save attempt as launch rejection, without changing
      // the outcome or losing the recovery instructions if the retry fails.
      try {
        await ports.save(group);
      } catch (retryError) {
        ports.activity.add(task, "bookkeeping", `Durable save retry failed: ${messageOf(retryError)}`);
      }
    }
    // MarkClean may have landed a conflicted task while this was saving.
    if (notice && task.state === state) await ports.wake(task, "failure", notice);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
