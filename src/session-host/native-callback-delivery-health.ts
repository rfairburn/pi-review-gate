/**
 * Lost-sender disclosure for native subtask callbacks (#822).
 *
 * A native managed owner delivers task outcomes and Watch checkpoints through
 * ONE primary callback channel (the Claude inbox sender, or the Codex callback
 * sender). That channel can stop working mid-session while the tasks keep
 * running. Before this module nothing said so: a failed send reached no
 * listener, and the model and the human found out only by inspecting tasks.
 *
 * This tracker turns those losses into disclosure. It adds no delivery path:
 * nothing here sends, queues, resends, or summarizes a missed event, and no
 * fallback channel exists. It only tracks one hold's degraded episodes and says
 * so, to three readers:
 *
 * - the private diagnostics log: every undelivered or uncertain event, and each
 *   episode's start and end, with a fixed reason code;
 * - the human: one sidebar notice when an episode starts, an updated count for
 *   each event it misses, and one notice when the channel works again;
 * - the model: a short notice appended to every managed tool result while the
 *   episode lasts, then once more, after it ends, to say how many events were
 *   missed and that they are not resent.
 *
 * Rules:
 * - Only a channel that was observed working (a current sender, or a send that
 *   reached the endpoint) can degrade. A hold that never had one made no
 *   promise: its Start/Add results already said delivery is unavailable, so its
 *   failures are logged but not announced.
 * - An episode starts when that channel is observed missing, or when an event
 *   is positively not delivered. It ends when the channel is observed current
 *   again or a later send reaches the endpoint.
 * - An unknown outcome is never counted as a miss and never starts an episode:
 *   it may have been delivered. It is logged only.
 * - Events of a run that is no longer current are logged only: they belong to a
 *   torn-down owner, not to a degraded channel.
 *
 * Pure: no IO, timers, or globals. The caller supplies the clock and the sink.
 */
import type { NativeCallbackSenderLoss } from "./instances";

/** Which managed event a delivery attempt carried. */
export type NativeCallbackDeliveryEvent = "task" | "watch";

/** One health transition or delivery failure, for the caller's log and notices. */
export type NativeCallbackDeliveryHealthReport =
  | {
    /** The channel was observed missing, or an event was not delivered, after it had worked. */
    readonly kind: "degraded";
    readonly reason: string;
    /** When this tracker observed the loss (epoch ms). */
    readonly since: number;
    /** When the manager recorded the binding ending, if it did (epoch ms). */
    readonly lostAt?: number;
  }
  | {
    /**
     * One event was positively not delivered. `episode` is true when it counts
     * toward a degraded episode (and so is announced); false when it is only
     * logged (a channel that never worked, or a run that is no longer current).
     */
    readonly kind: "undelivered";
    readonly reason: string;
    readonly event: NativeCallbackDeliveryEvent;
    readonly episode: boolean;
    /** The episode's miss count including this one (0 when `episode` is false). */
    readonly undelivered: number;
    readonly since?: number;
  }
  | {
    /** One send's outcome is unknown: it may have been delivered. Logged only. */
    readonly kind: "uncertain";
    readonly reason: string;
    readonly event: NativeCallbackDeliveryEvent;
  }
  | {
    /** The channel works again. */
    readonly kind: "restored";
    readonly since: number;
    readonly until: number;
    readonly undelivered: number;
  };

export interface NativeCallbackDeliveryHealth {
  /**
   * Record whether the run's sender is current right now. Only a caller that has
   * already proved the run current and its row still on the hold's slot calls
   * this; `loss` is read only when a new episode starts.
   */
  observe(current: boolean, loss: () => NativeCallbackSenderLoss): void;
  /** One event of the CURRENT run was positively not delivered. */
  noteUndelivered(loss: NativeCallbackSenderLoss, event: NativeCallbackDeliveryEvent): void;
  /** One event belonged to a run that is no longer current; logged only. */
  noteStale(loss: NativeCallbackSenderLoss, event: NativeCallbackDeliveryEvent): void;
  /** One send's outcome is unknown; logged only. */
  noteUncertain(loss: NativeCallbackSenderLoss, event: NativeCallbackDeliveryEvent): void;
  /** One send reached the endpoint (`sent_unconfirmed`, `sent-unconfirmed`, or `turn-started`). */
  noteSent(): void;
  /**
   * The model-facing notice for the next managed tool result, or undefined: the
   * degraded notice on every call while an episode lasts, then the restored
   * notice once (only when the model was told about the episode or it missed
   * events).
   */
  modelNotice(): string | undefined;
}

export interface NativeCallbackDeliveryHealthOptions {
  /** Receives every report; a throw is contained. */
  readonly report: (report: NativeCallbackDeliveryHealthReport) => void;
  readonly now?: () => number;
}

/** A reason code made safe for prose and logs: lowercase kebab, bounded. */
export function nativeCallbackReasonCode(value: unknown): string {
  if (typeof value !== "string") return "unclassified";
  const code = value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 64);
  return code === "" ? "unclassified" : code;
}

function isoOf(epochMs: number): string {
  try {
    return new Date(epochMs).toISOString();
  } catch {
    return "an unknown time";
  }
}

/** The model notice while a degraded episode lasts. */
export function nativeCallbackDegradedModelNotice(since: number, reason: string, undelivered: number): string {
  const missed = undelivered === 0
    ? "no task or Watch event has been missed yet"
    : `${undelivered} task or Watch event(s) were not delivered and will not be resent`;
  return `Subtask callback delivery to this conversation is degraded: it stopped working at ${isoOf(since)} (reason: ${reason}), and ${missed}. Until it recovers, task completion, failure, conflict, recovery, and Watch checkpoints will not trigger turns here; the tasks themselves continue normally. Check progress with SubtasksInspect instead of waiting for a notification.`;
}

/** The one-shot model notice after an episode ends. */
export function nativeCallbackRestoredModelNotice(since: number, until: number, undelivered: number): string {
  const missed = undelivered === 0
    ? "no task or Watch event was missed"
    : `${undelivered} task or Watch event(s) were not delivered and are not resent: check SubtasksInspect for the current state of any task you were waiting on`;
  return `Subtask callback delivery to this conversation works again. While it was down (${isoOf(since)} to ${isoOf(until)}), ${missed}.`;
}

/** The human sidebar notice for one report, or undefined when it is log-only. */
export function nativeCallbackHumanNotice(report: NativeCallbackDeliveryHealthReport): string | undefined {
  switch (report.kind) {
    case "degraded":
      return `Subtask callbacks stopped reaching this conversation (${report.reason}). Tasks keep running; the model is told on its next managed tool call. Check task state with SubtasksInspect.`;
    case "undelivered":
      return report.episode
        ? `${report.undelivered} subtask event(s) not delivered to this conversation (${report.reason}). Tasks keep running; check SubtasksInspect.`
        : undefined;
    case "restored":
      return report.undelivered === 0
        ? "Subtask callbacks reach this conversation again; no events were missed."
        : `Subtask callbacks reach this conversation again; ${report.undelivered} event(s) missed while they were down are not resent. Check SubtasksInspect.`;
    case "uncertain":
      return undefined;
  }
}

interface Episode {
  readonly since: number;
  readonly reason: string;
  /** Misses carried over from an earlier episode whose restored notice the model never saw. */
  readonly carried: number;
  undelivered: number;
  modelTold: boolean;
}

export function createNativeCallbackDeliveryHealth(options: NativeCallbackDeliveryHealthOptions): NativeCallbackDeliveryHealth {
  const now = (): number => {
    try {
      const value = options.now?.() ?? Date.now();
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };
  const emit = (report: NativeCallbackDeliveryHealthReport): void => {
    try {
      options.report(Object.freeze(report));
    } catch {
      // Disclosure is observational; it never affects delivery or the work.
    }
  };
  let armed = false;
  let episode: Episode | undefined;
  let restored: { readonly since: number; readonly until: number; readonly undelivered: number } | undefined;

  const begin = (loss: NativeCallbackSenderLoss): Episode => {
    const since = now();
    const reason = nativeCallbackReasonCode(loss.reason);
    // A restored notice the model has not seen yet folds into the new episode,
    // so its misses are never lost from the model's view.
    const carried = restored?.undelivered ?? 0;
    restored = undefined;
    episode = { since, reason, carried, undelivered: 0, modelTold: false };
    const lostAt = typeof loss.lostAt === "number" && Number.isFinite(loss.lostAt) ? loss.lostAt : undefined;
    emit({ kind: "degraded", reason, since, ...(lostAt === undefined ? {} : { lostAt }) });
    return episode;
  };
  const end = (): void => {
    armed = true;
    const ended = episode;
    if (ended === undefined) return;
    episode = undefined;
    const until = now();
    const undelivered = ended.carried + ended.undelivered;
    emit({ kind: "restored", since: ended.since, until, undelivered });
    if (ended.modelTold || undelivered > 0) restored = { since: ended.since, until, undelivered };
  };

  return Object.freeze({
    observe(current: boolean, loss: () => NativeCallbackSenderLoss): void {
      if (current) {
        end();
        return;
      }
      if (!armed || episode !== undefined) return;
      let label: NativeCallbackSenderLoss;
      try {
        label = loss();
      } catch {
        label = { reason: "unclassified" };
      }
      begin(label);
    },
    noteUndelivered(loss: NativeCallbackSenderLoss, event: NativeCallbackDeliveryEvent): void {
      const reason = nativeCallbackReasonCode(loss.reason);
      if (!armed) {
        emit({ kind: "undelivered", reason, event, episode: false, undelivered: 0 });
        return;
      }
      const current = episode ?? begin(loss);
      current.undelivered += 1;
      emit({ kind: "undelivered", reason, event, episode: true, undelivered: current.carried + current.undelivered, since: current.since });
    },
    noteStale(loss: NativeCallbackSenderLoss, event: NativeCallbackDeliveryEvent): void {
      emit({ kind: "undelivered", reason: nativeCallbackReasonCode(loss.reason), event, episode: false, undelivered: 0 });
    },
    noteUncertain(loss: NativeCallbackSenderLoss, event: NativeCallbackDeliveryEvent): void {
      emit({ kind: "uncertain", reason: nativeCallbackReasonCode(loss.reason), event });
    },
    noteSent(): void {
      end();
    },
    modelNotice(): string | undefined {
      if (episode !== undefined) {
        episode.modelTold = true;
        return nativeCallbackDegradedModelNotice(episode.since, episode.reason, episode.carried + episode.undelivered);
      }
      const ended = restored;
      restored = undefined;
      return ended === undefined ? undefined : nativeCallbackRestoredModelNotice(ended.since, ended.until, ended.undelivered);
    },
  });
}
