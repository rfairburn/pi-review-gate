import { type ApplicationLevel, logApplicationEvent, observeApplicationEvents, type ObservedEvent } from "./application-events";
import type { LoggingSettings } from "./application-settings";
import { ApplicationLogWriter } from "./terminal-diagnostics-log";

const priority = { off: 0, error: 1, warn: 2, info: 3, debug: 4 } as const;

/** The host owns one writer while it holds the agent directory. Switching
 * retention drains the old descriptor before opening another. Emitting an
 * event or reconfiguring this writer never waits for log IO. */
export class HostApplicationLog {
  private writer?: ApplicationLogWriter;
  private settings?: LoggingSettings;
  private unsubscribe?: () => void;
  private timer?: NodeJS.Timeout;
  private draining?: Promise<void>;
  /** Bounded handoff while the old writer flushes, never an IO promise per event. */
  private readonly pending: Readonly<Record<string, unknown>>[] = [];
  private lost = 0;
  private failed = false;
  private settled = true;
  private flushed = true;

  constructor(private readonly agentDir: string, private readonly warn: () => void) {}

  configure(settings: LoggingSettings): void {
    if (this.failed) return;
    const prior = this.settings;
    this.settings = settings;
    if (settings.level === "off") this.detach();
    else if (!this.unsubscribe) {
      this.unsubscribe = observeApplicationEvents(event => this.record(event));
      let last = performance.now();
      this.timer = setInterval(() => {
        const now = performance.now();
        const delay = now - last - 1000;
        last = now;
        if (delay >= 250) logApplicationEvent({ event: "event-loop.delay", level: "warn", durationMs: delay });
      }, 1000);
      this.timer.unref();
    }
    if (this.writer && (settings.level === "off" || prior?.files !== settings.files || prior?.fileMiB !== settings.fileMiB)) {
      this.drain();
    }
    if (!this.draining) this.open();
  }

  private detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private failure(): void {
    if (this.failed) return;
    this.failed = true;
    this.detach();
    try { this.warn(); } catch { /* No reporting failure can affect shutdown. */ }
  }

  private open(): void {
    if (this.failed || this.writer || !this.settings) return;
    // Disabling during a retention handoff stops intake immediately but
    // must not discard events accepted before the disable.
    if (this.settings.level === "off" && !this.pending.length) return;
    try {
      this.writer = new ApplicationLogWriter({
        agentDir: this.agentDir,
        maxFileBytes: this.settings.fileMiB * 1024 * 1024,
        retainedFiles: this.settings.files,
        onStatus: status => { if (status !== "ok") this.failure(); },
      });
      for (const record of this.pending.splice(0)) this.writer.appendEvent(record);
      if (this.lost) {
        this.writer.appendEvent({ event: "log.dropped", level: "warn", count: this.lost, reason: "updated" });
        this.lost = 0;
      }
      if (this.settings.level === "off") this.drain();
    } catch { this.failure(); }
  }

  private record(event: ObservedEvent): void {
    const settings = this.settings;
    if (!settings || this.failed) return;
    // Time in a state or the lifetime of a session, channel or view isn't latency.
    const lifetime = event.event === "session.exit" || event.event === "subtask.state"
      || event.event === "callback.recovery"
      || (event.event.startsWith("network.") && event.outcome === "disconnected");
    const slow = !lifetime && ((event.durationMs ?? 0) >= 1000 || (event.waitMs ?? 0) >= 1000);
    const level: ApplicationLevel = slow && priority[event.level] > priority.warn ? "warn" : event.level;
    if (priority[level] > priority[settings.level]) return;
    const record = { ...event, level, ...(slow ? { slow: true } : {}) };
    if (this.writer) this.writer.appendEvent(record);
    else if (this.pending.length < 256) this.pending.push(record);
    else this.lost++;
  }

  private drain(): void {
    const writer = this.writer;
    if (!writer) return;
    this.writer = undefined;
    this.draining = writer.close().then(result => {
      this.settled = result.settled;
      this.flushed = result.flushed;
      if (!result.settled || !result.flushed) this.failure();
    }).catch(() => {
      this.settled = false;
      this.flushed = false;
      this.failure();
    }).finally(() => {
      this.draining = undefined;
      this.open();
    });
  }

  /** Only unsettled IO can still touch the owned directory. A failed flush
   * loses evidence but is not proof the directory remains in use. */
  async close(): Promise<{ settled: boolean; flushed: boolean }> {
    this.detach();
    // A settings handoff may still own accepted events. Flush them before
    // releasing host ownership, even on an immediate exit after saving.
    await this.draining;
    this.settings = undefined;
    this.drain();
    await this.draining;
    return { settled: this.settled, flushed: this.flushed && !this.failed };
  }
}
