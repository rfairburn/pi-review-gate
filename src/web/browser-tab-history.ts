/**
 * Issue #796: the single authoritative home for one tab's bounded navigation
 * history — the retained entries, current index, and omitted count, plus the
 * short-lived CDP sessions that read and traverse Chromium's own history.
 * The manager keeps input validation, deadlines, navigation budgets, failure
 * containment, and public results. It also stays the generation authority:
 * this module reads the live tab generation and mints only through the
 * supplied callback.
 */
import type { BrowserContext, CDPSession, Page } from "playwright";
import type { OperationDeadline } from "./browser-operations.js";
import { publicPageUrl } from "./browser-url-policy.js";

interface TabHistoryEntry {
  id: number;
  index: number;
  url: string;
  generation: string;
}

/** Browser context view of the owning session. */
interface TabHistorySessionView {
  readonly context: BrowserContext;
}

/** Live document view of the owning tab; reread after every await. */
interface TabHistoryTabView {
  readonly page: Page;
  readonly generation: string;
}

export class BrowserTabHistory {
  private entries: TabHistoryEntry[] = [];
  private index = -1;
  private omitted = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly mintGeneration: () => string,
  ) {}

  /** Retained current entry; undefined before a read or when its URL is not public. */
  get current(): Readonly<TabHistoryEntry> | undefined {
    return this.entries[this.index];
  }

  /** Entry the operation addresses, or undefined when no adjacent retained entry exists. */
  target(operation: "back" | "forward" | "reload"): Readonly<TabHistoryEntry> | undefined {
    const current = this.current;
    const target = operation === "back" ? this.entries[this.index - 1]
      : operation === "forward" ? this.entries[this.index + 1] : current;
    if (!current || !target || (operation !== "reload" && Math.abs(target.index - current.index) !== 1)) return undefined;
    return target;
  }

  async refresh(session: TabHistorySessionView, tab: TabHistoryTabView): Promise<void> {
    const observed = await this.withProtocol(session, tab, protocol => protocol.send("Page.getNavigationHistory"));
    const previous = new Map(this.entries.map(entry => [entry.id, entry]));
    const publicEntries = observed.entries.flatMap((entry, index) => {
      try {
        return [{ id: entry.id, index, url: publicPageUrl(entry.url),
          generation: index === observed.currentIndex ? tab.generation
            : previous.get(entry.id)?.generation ?? this.mintGeneration() }];
      } catch { return []; }
    });
    const current = publicEntries.findIndex(entry => entry.index === observed.currentIndex);
    // Keep a bounded window containing the current entry and both neighbors
    // when capacity permits, including after page-initiated traversal.
    const start = Math.max(0, Math.min(current - Math.floor(this.maxEntries / 2), publicEntries.length - this.maxEntries));
    this.entries = publicEntries.slice(start, start + this.maxEntries);
    this.index = current < 0 ? -1 : current - start;
    this.omitted = publicEntries.length - this.entries.length;
  }

  navigateTo(session: TabHistorySessionView, tab: TabHistoryTabView, id: number): Promise<void> {
    return this.withProtocol(session, tab, async protocol => {
      await protocol.send("Page.navigateToHistoryEntry", { entryId: id });
    });
  }

  async waitForEntry(session: TabHistorySessionView, tab: TabHistoryTabView, id: number, operation: OperationDeadline): Promise<void> {
    do {
      await this.refresh(session, tab);
      if (this.current?.id === id) return;
      await operation.run(tab.page.waitForTimeout(10), "history entry wait");
    } while (operation.remainingMs() > 0);
    throw new Error("BrowserHistory did not commit the requested entry.");
  }

  /** Bounded window around the current entry; omissions include entries dropped at refresh. */
  window(maxEntries: number): {
    entries: Array<{ index: number; url: string; generation: string; current: boolean }>;
    omittedEntries: number;
  } {
    const start = Math.max(0, Math.min(this.index - Math.floor(maxEntries / 2), this.entries.length - maxEntries));
    const entries = this.entries.slice(start, start + maxEntries);
    return {
      entries: entries.map((entry, offset) => ({
        index: entry.index,
        url: entry.url,
        generation: entry.generation,
        current: start + offset === this.index,
      })),
      omittedEntries: this.omitted + this.entries.length - entries.length,
    };
  }

  private async withProtocol<T>(session: TabHistorySessionView, tab: TabHistoryTabView, read: (protocol: CDPSession) => Promise<T>): Promise<T> {
    // Fixed internal commands only; no caller-supplied CDP or page-world hooks.
    const protocol = await session.context.newCDPSession(tab.page);
    try { return await read(protocol); }
    finally { await protocol.detach(); }
  }
}
