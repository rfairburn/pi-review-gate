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
 *   is positively not delivered. A later send that reaches the endpoint always
 *   ends it. Observing the sender current again ends it only while no send has
 *   failed with a current sender during the episode: a current sender is
 *   evidence that a missing one came back, never that a failed transport
 *   recovered.
 * - Counts and times in reports belong to one episode. Misses of an earlier
 *   episode whose recovery the model has not read yet are carried into the
 *   model's notice only, labelled with their own window.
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

/** Why one event was not delivered: no current sender, or a current sender's send failed. */
export type NativeCallbackMissCause = "absent" | "failed";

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
   * Record that a current sender was already proved (for example, by the Watch
   * check of a proved listing) without declaring recovery from anything.
   */
  arm(): void;
  /**
   * Record whether the run's sender is current right now. Only a caller that has
   * already proved the run current and its row still on the hold's slot calls
   * this; `loss` is read only when a new episode starts. A current sender arms
   * the tracker and ends an episode opened by absence alone, never one in which
   * a current sender's send failed.
   */
  observe(current: boolean, loss: () => NativeCallbackSenderLoss): void;
  /**
   * One event of the CURRENT run was positively not delivered. `cause` is
   * `absent` when no current sender existed for it, `failed` when a current
   * sender's send was refused or not delivered.
   */
  noteUndelivered(loss: NativeCallbackSenderLoss, event: NativeCallbackDeliveryEvent, cause: NativeCallbackMissCause): void;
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

/** Unread misses of earlier episodes and the bounds of the outages that contributed them. */
export interface NativeCallbackEarlierMisses {
  readonly since: number;
  readonly until: number;
  readonly undelivered: number;
  /** The window covers more than one miss-bearing outage, not one continuous one. */
  readonly spansMultipleOutages?: true;
}

function earlierSentence(earlier: NativeCallbackEarlierMisses | undefined): string {
  if (earlier === undefined) return "";
  const window = `${isoOf(earlier.since)} to ${isoOf(earlier.until)}`;
  const source = earlier.spansMultipleOutages === true
    ? `Earlier outages within ${window} together`
    : `An earlier outage (${window}) also`;
  return ` ${source} missed ${earlier.undelivered} task or Watch event(s), which are not resent.`;
}

/** The model notice while a degraded episode lasts. */
export function nativeCallbackDegradedModelNotice(
  since: number,
  reason: string,
  undelivered: number,
  earlier?: NativeCallbackEarlierMisses,
): string {
  const missed = undelivered === 0
    ? "no task or Watch event has been missed since then"
    : `${undelivered} task or Watch event(s) since then were not delivered and will not be resent`;
  return `Subtask callback delivery to this conversation is degraded: it stopped working at ${isoOf(since)} (reason: ${reason}), and ${missed}.${earlierSentence(earlier)} Until it recovers, task completion, failure, conflict, recovery, and Watch checkpoints will not trigger turns here; the tasks themselves continue normally. Check progress with SubtasksInspect instead of waiting for a notification.`;
}

/** The one-shot model notice after an episode ends. */
export function nativeCallbackRestoredModelNotice(
  since: number,
  until: number,
  undelivered: number,
  earlier?: NativeCallbackEarlierMisses,
): string {
  const missed = undelivered === 0
    ? "no task or Watch event was missed"
    : `${undelivered} task or Watch event(s) were not delivered and are not resent`;
  const check = undelivered > 0 || earlier !== undefined
    ? " Check SubtasksInspect for the current state of any task you were waiting on."
    : "";
  return `Subtask callback delivery to this conversation works again. While it was down (${isoOf(since)} to ${isoOf(until)}), ${missed}.${earlierSentence(earlier)}${check}`;
}

/** The human sidebar notice for one report, or undefined when it is log-only. */
export function nativeCallbackHumanNotice(report: NativeCallbackDeliveryHealthReport): string | undefined {
  switch (report.kind) {
    // Short, with no reason code: the docked roster is narrow. Reason codes stay
    // in the diagnostics log and the model's notice.
    case "degraded":
      return "Subtask callbacks degraded. Tasks keep running; check SubtasksInspect.";
    case "undelivered":
      return report.episode
        ? `Subtask callbacks still degraded: ${report.undelivered} event(s) missed. Tasks keep running; check SubtasksInspect.`
        : undefined;
    case "restored":
      return report.undelivered === 0
        ? "Subtask callbacks work again; no events were missed."
        : `Subtask callbacks work again; ${report.undelivered} missed event(s) are not resent. Check SubtasksInspect.`;
    case "uncertain":
      return undefined;
  }
}

interface Episode {
  readonly since: number;
  readonly reason: string;
  /** Misses of earlier episodes whose recovery the model never read (model text only). */
  readonly earlier: NativeCallbackEarlierMisses | undefined;
  undelivered: number;
  /** A current sender's send failed during this episode: only a later successful send ends it. */
  transportFailed: boolean;
  modelTold: boolean;
}

interface Restored extends NativeCallbackEarlierMisses {
  readonly earlier: NativeCallbackEarlierMisses | undefined;
}

/**
 * The unread history after one more recovery: a missless outage leaves the
 * existing window unchanged; a miss-bearing one extends it and, when combined
 * with an earlier one, marks it as spanning several outages.
 */
function foldEarlier(restored: Restored | undefined): NativeCallbackEarlierMisses | undefined {
  if (restored === undefined) return undefined;
  const { earlier } = restored;
  if (restored.undelivered === 0) return earlier;
  return {
    since: earlier?.since ?? restored.since,
    until: restored.until,
    undelivered: restored.undelivered + (earlier?.undelivered ?? 0),
    ...(earlier === undefined ? {} : { spansMultipleOutages: true as const }),
  };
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
  let restored: Restored | undefined;

  const begin = (loss: NativeCallbackSenderLoss): Episode => {
    const since = now();
    const reason = nativeCallbackReasonCode(loss.reason);
    // A recovery the model has not read yet is carried into the new episode's
    // model text, in its own window, so its misses are never lost from the
    // model's view; reports keep counting this episode only.
    const earlier = foldEarlier(restored);
    restored = undefined;
    episode = { since, reason, earlier, undelivered: 0, transportFailed: false, modelTold: false };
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
    emit({ kind: "restored", since: ended.since, until, undelivered: ended.undelivered });
    if (ended.modelTold || ended.undelivered > 0 || ended.earlier !== undefined) {
      restored = { since: ended.since, until, undelivered: ended.undelivered, earlier: ended.earlier };
    }
  };

  return Object.freeze({
    arm(): void {
      armed = true;
    },
    observe(current: boolean, loss: () => NativeCallbackSenderLoss): void {
      if (current) {
        // A current sender proves only that a missing one is back.
        if (episode?.transportFailed !== true) end();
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
    noteUndelivered(loss: NativeCallbackSenderLoss, event: NativeCallbackDeliveryEvent, cause: NativeCallbackMissCause): void {
      const reason = nativeCallbackReasonCode(loss.reason);
      // A current sender whose send failed proves the channel worked, even if
      // no send had reached the endpoint yet.
      if (cause === "failed") armed = true;
      if (!armed) {
        emit({ kind: "undelivered", reason, event, episode: false, undelivered: 0 });
        return;
      }
      const current = episode ?? begin(loss);
      current.undelivered += 1;
      if (cause === "failed") current.transportFailed = true;
      emit({ kind: "undelivered", reason, event, episode: true, undelivered: current.undelivered, since: current.since });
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
        return nativeCallbackDegradedModelNotice(episode.since, episode.reason, episode.undelivered, episode.earlier);
      }
      const ended = restored;
      restored = undefined;
      return ended === undefined ? undefined : nativeCallbackRestoredModelNotice(ended.since, ended.until, ended.undelivered, ended.earlier);
    },
  });
}
