import type { CDPSession, Page } from "playwright";

/**
 * The read-only identity of a tab owned by one browser session. Operation
 * state deliberately does not cross this boundary: the manager creates and
 * mutates those fields on its private records, while visibility and cleanup
 * see only this live identity view. The owner treats each record as an
 * registration entry and touches only identity plus the `closing` transition.
 */
export interface TabAccess {
  readonly handle: string;
  readonly page: Page;
  readonly generation: string;
}

/** An immutable point-in-time inventory row. */
export interface TabSnapshot {
  readonly handle: string;
  readonly page: Page;
  readonly generation: string;
  readonly active: boolean;
}

/** The read-only tab facts needed by session cleanup. */
export interface TabCleanupTabView {
  readonly page: Page;
  readonly humanInputCdp?: CDPSession | undefined;
  readonly closing: boolean;
}

/**
 * Opaque identity of one visibility-restore creation window. The owner keeps
 * the expected page privately; a ticket from another session is never valid.
 */
export interface RestoreTicket {
  readonly __browserTabRestoreTicket: true;
}

/** The three admission paths which can create or re-adopt an owned tab. */
export type TabAdmission =
  | { readonly kind: "model" }
  | { readonly kind: "popup" }
  | { readonly kind: "restore"; readonly ticket: RestoreTicket };

export type TabAdoption<Tab extends TabAccess> =
  | { readonly kind: "adopted"; readonly tab: Tab }
  | { readonly kind: "existing"; readonly tab: Tab }
  | { readonly kind: "closed" }
  | { readonly kind: "refused"; readonly reason: "teardown" | "limit" | "restore_identity" };

export type RemovalCause = "close_event" | "explicit" | "rollback";

/** The selection and last-tab facts needed by the manager after removal. */
export interface TabRemoval {
  readonly handle: string;
  readonly removed: boolean;
  /** True only when this call removed the final registered tab. */
  readonly last: boolean;
  readonly activeTab: string | null;
}

/**
 * A cleanup snapshot is taken synchronously after all owned records have been
 * marked closing. Pending work is snapshotted at the same read points as the
 * old cleanup path; later cleanup reads use the owner's live read-only views.
 */
export interface TabCleanupSnapshot {
  readonly tabs: readonly TabCleanupTabView[];
  readonly pages: readonly Page[];
  readonly pendingClosures: ReadonlyMap<Page, Promise<void>>;
  readonly pendingCreations: readonly Promise<void>[];
}

/** Live, read-only registry view used by visibility capture. */
export interface BrowserTabOwnershipView {
  size(): number;
  activeTab(): string;
  resolve(handle: string): TabAccess | undefined;
  find(page: Page): TabAccess | undefined;
  /** Live insertion-ordered iteration; do not replace this with a snapshot. */
  ownedTabs(): Iterable<TabAccess>;
  inventory(): readonly TabSnapshot[];
}

/** Atomic restore commands exposed to the visibility module. */
export interface BrowserTabRestoreCapability extends BrowserTabOwnershipView {
  beginRestore(): RestoreTicket;
  trackCreation(ticket: RestoreTicket, creation: Promise<Page>): void;
  /** Atomically defer an unowned page while a restore creation is armed. */
  deferRestorePage(page: Page): boolean;
  settleRestore(ticket: RestoreTicket): readonly Page[];
  recordSelection(handle: string): void;
}

/** Read-only cleanup state plus the owner's atomic teardown commands. */
export interface BrowserTabCleanupCapability extends BrowserTabOwnershipView {
  beginTeardown(): void;
  prepareCleanup(): TabCleanupSnapshot;
  pendingClosures(): ReadonlyMap<Page, Promise<void>>;
  pendingCreations(): ReadonlySet<Promise<void>>;
}

interface OwnershipTab extends TabAccess {
  closing: boolean;
  humanInputCdp?: CDPSession | undefined;
}

interface RestoreState {
  readonly ticket: RestoreTicket;
  armed: boolean;
  creation?: Promise<Page>;
  expectedPage?: Page;
  readonly deferredPages: Page[];
}

interface BrowserTabOwnershipOptions<Tab extends OwnershipTab> {
  initialTab: Tab;
  maxTabs(): number;
  popupOverride(): boolean;
  /** Manager-private operation record construction; no Playwright await here. */
  createTab(page: Page): Tab;
}

/**
 * The sole owner of one session's tab registry, active handle, restore window,
 * and pending page work. Commands are synchronous and atomic; callers keep all
 * Playwright work and deadlines. The generic record remains manager-private:
 * consumers receive the read-only/capability interfaces above, not Session or
 * a mutable BrowserTab map.
 */
export class BrowserTabOwnership<Tab extends OwnershipTab>
  implements BrowserTabRestoreCapability, BrowserTabCleanupCapability {
  private readonly records = new Map<string, Tab>();
  private readonly handlesByPage = new Map<Page, string>();
  private readonly pendingPageClosures = new Map<Page, Promise<void>>();
  private readonly pendingPageCreations = new Set<Promise<void>>();
  private readonly restoreTickets = new WeakMap<RestoreTicket, RestoreState>();
  private active: string;
  private currentRestore: RestoreState | undefined;
  private teardown = false;

  constructor(options: BrowserTabOwnershipOptions<Tab>) {
    this.active = options.initialTab.handle;
    this.records.set(options.initialTab.handle, options.initialTab);
    this.handlesByPage.set(options.initialTab.page, options.initialTab.handle);
    this.maxTabs = options.maxTabs;
    this.popupOverride = options.popupOverride;
    this.createTab = options.createTab;
  }

  private readonly maxTabs: () => number;
  private readonly popupOverride: () => boolean;
  private readonly createTab: (page: Page) => Tab;

  size(): number {
    return this.records.size;
  }

  activeTab(): string {
    return this.active;
  }

  resolve(handle: string): Tab | undefined {
    return this.records.get(handle);
  }

  find(page: Page): Tab | undefined {
    const handle = this.handlesByPage.get(page);
    return handle === undefined ? undefined : this.records.get(handle);
  }

  ownedTabs(): Iterable<Tab> {
    return this.records.values();
  }

  inventory(): readonly TabSnapshot[] {
    return [...this.records.values()].map((tab) => Object.freeze({
      handle: tab.handle,
      page: tab.page,
      generation: tab.generation,
      active: tab.handle === this.active,
    }));
  }

  /**
   * Admit or re-adopt a page without awaiting browser work. Restore admission
   * is bound to the exact page of its ticket and cannot outlive that window.
   */
  adopt(page: Page, admission: TabAdmission): TabAdoption<Tab> {
    if (admission.kind === "restore") {
      const state = this.restoreTickets.get(admission.ticket);
      if (!state?.armed || this.currentRestore !== state || state.expectedPage !== page) {
        return { kind: "refused", reason: "restore_identity" };
      }
    }

    const existing = this.find(page);
    if (existing) return { kind: "existing", tab: existing };
    if (page.isClosed()) return { kind: "closed" };

    const overLimit = this.records.size >= this.maxTabs();
    if (this.teardown) return { kind: "refused", reason: "teardown" };
    if (overLimit && admission.kind !== "restore" && !(admission.kind === "popup" && this.popupOverride())) {
      return { kind: "refused", reason: "limit" };
    }

    const tab = this.createTab(page);
    if (tab.page !== page || this.records.has(tab.handle) || this.handlesByPage.has(page)) {
      throw new Error("Browser tab ownership admission produced an inconsistent tab.");
    }
    this.records.set(tab.handle, tab);
    this.handlesByPage.set(page, tab.handle);
    return { kind: "adopted", tab };
  }

  /** Mark a tab closing before the manager starts its Playwright close. */
  markClosing(tab: Tab): void {
    // Pending WebSocket admission still holds this record after a self-close.
    tab.closing = true;
  }

  /**
   * Remove a handle and maintain the active-handle invariant synchronously.
   * Rollback supplies the previous active handle as its preferred fallback.
   */
  remove(handle: string, cause: RemovalCause, preferredActive?: string | null): TabRemoval {
    const tab = this.records.get(handle);
    const removed = tab !== undefined;
    if (tab) {
      this.records.delete(handle);
      if (this.handlesByPage.get(tab.page) === handle) this.handlesByPage.delete(tab.page);
    }

    // Selection is also the recorded intent for an in-flight visibility
    // change. Teardown and last-tab close must not erase that intent. A
    // manager-initiated close selects its fallback when the operation settles.
    const first = this.records.keys().next().value;
    if (cause === "rollback") {
      if (preferredActive && this.records.has(preferredActive)) this.active = preferredActive;
      else if (first !== undefined) this.active = first;
    } else if (this.active === handle && first !== undefined
      && (cause === "explicit" || (!this.teardown && !tab?.closing))) {
      this.active = first;
    }
    return { handle, removed, last: removed && this.records.size === 0, activeTab: this.active };
  }

  /** Record the operation's selected handle, even if it closed during the await.
   * This is not admission: the next operation must still resolve a live tab. */
  recordSelection(handle: string): void {
    this.active = handle;
  }

  beginRestore(): RestoreTicket {
    if (this.currentRestore?.armed) {
      throw new Error("Browser tab restore creation is already armed.");
    }
    const ticket: RestoreTicket = { __browserTabRestoreTicket: true };
    const state: RestoreState = { ticket, armed: true, deferredPages: [] };
    this.restoreTickets.set(ticket, state);
    this.currentRestore = state;
    return ticket;
  }

  /** Bind the exact creation result before the restore continuation resumes. */
  trackCreation(ticket: RestoreTicket, creation: Promise<Page>): void {
    const state = this.restoreState(ticket);
    if (state.creation && state.creation !== creation) {
      throw new Error("Browser tab restore ticket already has a creation.");
    }
    state.creation = creation;
    void creation.then((page) => {
      state.expectedPage = page;
    }, () => undefined);
  }

  deferRestorePage(page: Page): boolean {
    const state = this.currentRestore;
    if (!state?.armed || this.handlesByPage.has(page)) return false;
    state.deferredPages.push(page);
    return true;
  }

  settleRestore(ticket: RestoreTicket): readonly Page[] {
    const state = this.restoreState(ticket);
    if (this.currentRestore === state) {
      state.armed = false;
      this.currentRestore = undefined;
    } else if (state.armed) {
      throw new Error("Browser tab restore ticket is not the active restore window.");
    }
    // A repeated settlement is harmless and cannot disarm a newer window.
    return state.deferredPages.splice(0);
  }

  private restoreState(ticket: RestoreTicket): RestoreState {
    const state = this.restoreTickets.get(ticket);
    if (!state) throw new Error("Browser tab restore ticket is not owned by this session.");
    return state;
  }

  /** Start close synchronously, then register the actual work promise. */
  contain(page: Page, close: (release: () => void) => Promise<void>): Promise<void> {
    const existing = this.pendingPageClosures.get(page);
    if (existing) return existing;
    const closure = close(() => { this.pendingPageClosures.delete(page); });
    this.pendingPageClosures.set(page, closure);
    closure.catch(() => undefined);
    return closure;
  }

  pendingClosure(page: Page): Promise<void> | undefined {
    return this.pendingPageClosures.get(page);
  }

  /** Track late creation and contain only pages which remain unowned. */
  trackLatePageCreation(
    creation: Promise<Page>,
    contain: (page: Page) => Promise<void>,
  ): void {
    let tracked!: Promise<void>;
    tracked = creation.then(async (latePage) => {
      if (!this.find(latePage)) await contain(latePage);
    }, () => undefined).finally(() => {
      this.pendingPageCreations.delete(tracked);
    });
    this.pendingPageCreations.add(tracked);
    tracked.catch(() => undefined);
  }

  pendingClosures(): ReadonlyMap<Page, Promise<void>> {
    return new Map(this.pendingPageClosures);
  }

  pendingCreations(): ReadonlySet<Promise<void>> {
    return new Set(this.pendingPageCreations);
  }

  beginTeardown(): void {
    this.teardown = true;
  }

  prepareCleanup(): TabCleanupSnapshot {
    // An in-flight restore still owns its deferred page events. Its settlement
    // rechecks them under the ordinary popup policy, including teardown.
    this.beginTeardown();
    for (const tab of this.records.values()) tab.closing = true;
    const tabs: TabCleanupTabView[] = [...this.records.values()].map((tab) => Object.freeze({
      page: tab.page,
      humanInputCdp: tab.humanInputCdp,
      closing: tab.closing,
    }));
    const pendingClosures = new Map(this.pendingPageClosures);
    const pages = [...new Set([
      ...tabs.map((tab) => tab.page),
      ...pendingClosures.keys(),
    ])];
    return Object.freeze({
      tabs: Object.freeze(tabs),
      pages: Object.freeze(pages),
      pendingClosures,
      pendingCreations: Object.freeze([...this.pendingPageCreations]),
    });
  }
}
