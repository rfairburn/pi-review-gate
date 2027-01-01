import { CLAUDE_RESTORE_WAIT_DEADLINE_MS, CLAUDE_RESTORE_WAIT_INTERVAL_MS } from "./native-cli-launch";

/**
 * Whether one remembered slot may still be reopened automatically: never again,
 * not at this moment, or now through the named sidebar row.
 */
export type RosterRetryTarget =
  | { readonly kind: "ended" }
  | { readonly kind: "waiting" }
  | { readonly kind: "ready"; readonly itemId: string };

export interface RosterRetryPorts {
  /** Shutdown began, or there is no manager to start anything with. */
  readonly stopped: () => boolean;
  /** The saved conversation one slot remembers exactly, or undefined. */
  readonly identityOf: (slotId: string) => string | undefined;
  /** The roster's decision for a slot that must still remember `identity`. */
  readonly target: (slotId: string, identity: string) => RosterRetryTarget;
  /** Another request holds this row, or this slot's own previous attempt is unfinished. */
  readonly busy: (itemId: string, previousAttempt: number | undefined) => boolean;
  /** Start one background attempt and return its request id. */
  readonly start: (itemId: string, deadline: number) => number;
}

/**
 * The automatic rechecks of slots this run could not restore (#953, #922): one
 * timer per slot on the restore-wait cadence, each bound to the conversation it
 * was started for and to a fixed deadline.
 */
export class RosterRetrySchedule {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly ports: RosterRetryPorts) {}

  /**
   * Recheck one startup slot until its deadline, while a deliberate Retry could
   * safely attempt it. It ends as soon as the conversation is proved, and never
   * restarts a session a user may have closed.
   */
  schedule(slotId: string): void {
    const identity = this.ports.identityOf(slotId);
    if (identity === undefined) return;
    this.arm(slotId, identity, performance.now() + CLAUDE_RESTORE_WAIT_DEADLINE_MS, undefined);
  }

  /** End one slot's rechecks: a deliberate action took it over. */
  cancel(slotId: string | undefined): void {
    if (slotId === undefined) return;
    clearTimeout(this.timers.get(slotId));
    this.timers.delete(slotId);
  }

  cancelAll(): void {
    for (const slotId of [...this.timers.keys()]) this.cancel(slotId);
  }

  private arm(slotId: string, identity: string, deadline: number, previousAttempt: number | undefined): void {
    const timer = setTimeout(() => {
      if (this.timers.get(slotId) !== timer) return;
      this.timers.delete(slotId);
      if (this.ports.stopped() || performance.now() >= deadline) return;
      const target = this.ports.target(slotId, identity);
      if (target.kind === "ended") return;
      const attempt = target.kind === "ready" && !this.ports.busy(target.itemId, previousAttempt)
        ? this.ports.start(target.itemId, deadline) : previousAttempt;
      this.arm(slotId, identity, deadline, attempt);
    }, CLAUDE_RESTORE_WAIT_INTERVAL_MS);
    timer.unref?.(); // a recheck never keeps the process alive; Quit also clears it
    this.timers.set(slotId, timer);
  }
}
