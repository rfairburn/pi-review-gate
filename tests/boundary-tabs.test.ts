import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { FakeBrowser } from "./browser-fakes";
import { normalizeConfig } from "../src/config";
import { InteractiveBrowserManager } from "../src/web/interactive-browser";
import type { Browser, BrowserContext, Page } from "playwright";
import {
  BrowserTabOwnership,
  type RestoreTicket,
  type TabAccess,
} from "../src/web/browser-tab-ownership";
import { INTERACTIVE_BROWSER_LIMITS } from "../src/web/browser-limits";
import { cleanupSession } from "../src/web/browser-session-cleanup";
import { duplicateOpenError, invalidTabHandleError } from "../src/web/browser-errors";
import type { EgressBroker, EgressSummary } from "../src/web/egress-broker";
import {
  captureVisibilityPlan,
  restoreVisibilityTabs,
  type VisibilityCaptureSessionView,
  type VisibilityRestoreHost,
  type VisibilityRestorePlan,
  type VisibilityRestoreSessionView,
} from "../src/web/browser-visibility-replacement";

class FakePage extends EventEmitter {
  closed = false;
  visibility = "hidden";

  constructor(public currentUrl = "about:blank") {
    super();
  }

  url(): string { return this.currentUrl; }
  isClosed(): boolean { return this.closed; }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
  async evaluate(): Promise<string> { return this.visibility; }
}

interface FakeTab extends TabAccess {
  closing: boolean;
}

function asPage(page: FakePage): Page {
  return page as unknown as Page;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const turn = () => new Promise<void>((resolve) => { setImmediate(resolve); });

function ownerFixture(options: {
  maxTabs?: number;
  popupOverride?: () => boolean;
  prefix?: string;
} = {}) {
  const prefix = options.prefix ?? "a";
  let serial = 0;
  const initialPage = new FakePage("https://example.com/0");
  const makeTab = (page: FakePage, handle: string, generation: string): FakeTab => ({
    handle,
    generation,
    page: asPage(page),
    closing: false,
  });
  const initialTab = makeTab(initialPage, `${prefix}_0`, `${prefix}_generation_0`);
  const owner = new BrowserTabOwnership<FakeTab>({
    initialTab,
    maxTabs: () => options.maxTabs ?? 4,
    popupOverride: options.popupOverride ?? (() => false),
    createTab: (page) => {
      serial += 1;
      return makeTab(page as unknown as FakePage, `${prefix}_${serial}`, `${prefix}_generation_${serial}`);
    },
  });
  return { owner, initialPage, initialTab };
}

function captureView(owner: BrowserTabOwnership<FakeTab>, context: BrowserContext): VisibilityCaptureSessionView {
  return {
    handle: "session_fixture",
    visible: true,
    serviceWorkers: "allow",
    context,
    permissionGrants: new Map(),
    tabOwnership: owner,
  };
}

const captureDeps = {
  limits: { ...INTERACTIVE_BROWSER_LIMITS, actionMs: 1_000, navigationMs: 1_000 },
  resolveHostname: async () => ["93.184.216.34"],
  allowLocalNetworks: () => false,
};

test("tab handles and page identity are session-local and forged removal is inert", () => {
  const first = ownerFixture({ prefix: "first" });
  const second = ownerFixture({ prefix: "second" });
  assert.equal(first.owner.resolve(second.owner.activeTab()!), undefined);
  assert.equal(first.owner.find(asPage(second.initialPage)), undefined);
  assert.equal(first.owner.resolve("forged"), undefined);
  assert.equal(first.owner.activeTab(), first.initialTab.handle);
  const removal = first.owner.remove("forged", "close_event");
  assert.equal(removal.removed, false);
  assert.equal(removal.last, false);
  assert.equal(first.owner.size(), 1);
});

test("handle recovery reads live owner state without legacy session fields", () => {
  const { owner } = ownerFixture();
  owner.adopt(asPage(new FakePage()), { kind: "model" });
  owner.recordSelection("a_1");
  const invalid = invalidTabHandleError({ handle: "session", tabOwnership: owner });
  assert.match(invalid.message, /Current owned tabs: a_0, a_1\./);
  assert.deepEqual(invalid.recovery.ownedTabs, ["a_0", "a_1"]);
  const duplicate = duplicateOpenError({ handle: "session", tabOwnership: owner });
  assert.match(duplicate.message, /active tab=a_1\./);
  assert.equal(duplicate.recovery.existingTab, "a_1");
});

test("model, popup, and live popup-override admission retain their distinct caps", () => {
  let override = false;
  const { owner, initialPage } = ownerFixture({ maxTabs: 1, popupOverride: () => override });
  const modelPage = new FakePage("https://example.com/model");
  const popupPage = new FakePage("https://example.com/popup");
  assert.deepEqual(owner.adopt(asPage(modelPage), { kind: "model" }), { kind: "refused", reason: "limit" });
  assert.deepEqual(owner.adopt(asPage(popupPage), { kind: "popup" }), { kind: "refused", reason: "limit" });
  assert.equal(owner.size(), 1);

  override = true;
  const adopted = owner.adopt(asPage(popupPage), { kind: "popup" });
  assert.equal(adopted.kind, "adopted");
  assert.equal(owner.size(), 2);
  assert.equal(owner.adopt(asPage(modelPage), { kind: "model" }).kind, "refused");
  assert.equal(owner.adopt(asPage(initialPage), { kind: "model" }).kind, "existing");

  const closedPage = new FakePage("https://example.com/closed");
  closedPage.closed = true;
  assert.deepEqual(owner.adopt(asPage(closedPage), { kind: "popup" }), { kind: "closed" });
});

test("restore tickets bind one exact page, defer racers, and expire after settlement", async () => {
  const { owner } = ownerFixture({ maxTabs: 1 });
  const expected = new FakePage("https://example.com/expected");
  const unrelated = new FakePage("https://example.com/unrelated");
  const creation = deferred<FakePage>();
  const ticket = owner.beginRestore();
  owner.trackCreation(ticket, creation.promise as unknown as Promise<Page>);
  assert.equal(owner.deferRestorePage(asPage(unrelated)), true);
  assert.equal(owner.deferRestorePage(asPage(expected)), true);
  assert.equal(owner.adopt(asPage(expected), { kind: "restore", ticket }).kind, "refused");

  creation.resolve(expected);
  await creation.promise;
  const adopted = owner.adopt(asPage(expected), { kind: "restore", ticket });
  assert.equal(adopted.kind, "adopted", "restore bypasses the ordinary cap only for its bound page");
  assert.equal(owner.size(), 2);
  assert.deepEqual(owner.settleRestore(ticket).map((page) => page as unknown as FakePage), [unrelated, expected]);
  assert.equal(owner.deferRestorePage(asPage(new FakePage())), false);
  assert.equal(owner.adopt(asPage(new FakePage()), { kind: "restore", ticket }).kind, "refused");

  const other = ownerFixture();
  const foreignTicket: RestoreTicket = { __browserTabRestoreTicket: true };
  assert.equal(other.owner.adopt(asPage(expected), { kind: "restore", ticket: foreignTicket }).kind, "refused");
});

test("active fallback is insertion ordered, duplicate removal is inert, and last removal is explicit", () => {
  const { owner } = ownerFixture();
  owner.adopt(asPage(new FakePage()), { kind: "model" });
  owner.adopt(asPage(new FakePage()), { kind: "model" });
  owner.recordSelection("a_1");
  assert.equal(owner.activeTab(), "a_1");

  const firstRemoval = owner.remove("a_1", "close_event");
  assert.equal(firstRemoval.removed, true);
  assert.equal(firstRemoval.activeTab, "a_0");
  assert.equal(firstRemoval.last, false);
  assert.equal(owner.remove("a_1", "close_event").removed, false);
  assert.equal(owner.activeTab(), "a_0");

  assert.equal(owner.remove("a_0", "close_event").activeTab, "a_2");
  const last = owner.remove("a_2", "close_event");
  assert.equal(last.last, true);
  assert.equal(last.activeTab, "a_2");
  assert.equal(owner.activeTab(), "a_2");
  assert.equal(owner.remove("a_2", "close_event").last, false);
  assert.equal(owner.resolve("a_2"), undefined);
});

test("open rollback marks the captured tab closing even after a self-close removed it", () => {
  const { owner } = ownerFixture();
  const page = asPage(new FakePage());
  owner.adopt(page, { kind: "model" });
  const tab = owner.find(page)!;
  owner.remove(tab.handle, "close_event");
  owner.markClosing(tab);
  assert.equal(tab.closing, true);
});

test("rollback restores the previous active handle or the first remaining tab", () => {
  const { owner } = ownerFixture();
  owner.adopt(asPage(new FakePage()), { kind: "model" });
  owner.adopt(asPage(new FakePage()), { kind: "model" });
  owner.recordSelection("a_1");
  owner.markClosing(owner.resolve("a_2")!);
  owner.remove("a_2", "close_event");
  assert.equal(owner.remove("a_2", "rollback", "a_0").activeTab, "a_0");
  assert.equal(owner.remove("a_0", "rollback", "a_0").activeTab, "a_1");
});

test("pending closure and late creation work are owned and drain without duplicate containment", async () => {
  const { owner, initialPage, initialTab } = ownerFixture();
  assert.equal(owner.size(), 1);
  assert.equal(initialPage.isClosed(), false);
  const closure = deferred();
  const tracked = owner.contain(asPage(initialPage), async (release) => {
    await closure.promise;
    release();
  });
  assert.equal(owner.contain(asPage(initialPage), () => assert.fail("duplicate closure")), tracked);
  assert.equal(owner.pendingClosure(asPage(initialPage)), tracked);
  closure.resolve();
  await tracked;
  assert.equal(owner.pendingClosure(asPage(initialPage)), undefined);

  const latePage = new FakePage("https://example.com/late");
  const creation = deferred<FakePage>();
  const contained: FakePage[] = [];
  owner.trackLatePageCreation(creation.promise as unknown as Promise<Page>, async (page) => {
    contained.push(page as unknown as FakePage);
    (page as unknown as FakePage).closed = true;
  });
  assert.equal(owner.pendingCreations().size, 1);
  creation.resolve(latePage);
  await turn();
  assert.deepEqual(contained, [latePage]);
  assert.equal(owner.pendingCreations().size, 0);

  initialPage.closed = true;
  owner.remove(initialTab.handle, "close_event");
  assert.equal(owner.size(), 0);
});

test("cleanup snapshots mark closing and later pending reads see late work", async () => {
  const { owner, initialPage } = ownerFixture();
  const secondPage = new FakePage("https://example.com/second");
  owner.adopt(asPage(secondPage), { kind: "model" });
  const snapshot = owner.prepareCleanup();
  assert.equal(snapshot.tabs.length, 2);
  assert.ok(snapshot.tabs.every((tab) => tab.closing));
  assert.deepEqual(snapshot.pages.map((page) => page as unknown as FakePage), [initialPage, secondPage]);
  assert.equal(owner.adopt(asPage(new FakePage()), { kind: "model" }).kind, "refused");

  const latePage = new FakePage("https://example.com/late-close");
  const lateClosure = deferred();
  const tracked = owner.contain(asPage(latePage), async (release) => {
    await lateClosure.promise;
    release();
  });
  assert.equal(snapshot.pendingClosures.has(asPage(latePage)), false);
  assert.equal(owner.pendingClosures().has(asPage(latePage)), true);
  latePage.closed = true;
  initialPage.closed = true;
  secondPage.closed = true;
  owner.remove("a_0", "explicit");
  owner.remove("a_1", "explicit");
  lateClosure.resolve();
  await tracked;
  assert.equal(owner.pendingClosures().size, 0);
  assert.equal(owner.size(), 0);
});

test("cleanup leaves deferred page events with the in-flight restore until settlement", () => {
  const { owner, initialPage } = ownerFixture();
  const ticket = owner.beginRestore();
  const deferredPage = new FakePage("https://example.com/deferred");
  assert.equal(owner.deferRestorePage(asPage(deferredPage)), true);
  const snapshot = owner.prepareCleanup();
  assert.deepEqual(snapshot.pages, [initialPage]);
  const late = new FakePage();
  assert.equal(owner.deferRestorePage(asPage(late)), true);
  assert.deepEqual(owner.settleRestore(ticket), [deferredPage, late]);
  assert.equal(owner.deferRestorePage(asPage(late)), false);
  assert.deepEqual(owner.adopt(asPage(late), { kind: "popup" }), { kind: "refused", reason: "teardown" });
});

test("teardown during visibility capture retains recorded selection and duplicate-open diagnostics", async () => {
  const { owner, initialPage } = ownerFixture();
  const secondPage = new FakePage("https://example.com/two");
  owner.adopt(asPage(secondPage), { kind: "model" });
  const started = deferred();
  const visibility = deferred<string>();
  initialPage.evaluate = () => { started.resolve(); return visibility.promise; };
  secondPage.visibility = "hidden";
  const context = {
    pages: () => [asPage(initialPage), asPage(secondPage)],
    storageState: async () => ({ cookies: [], origins: [] }),
  } as unknown as BrowserContext;
  const pending = captureVisibilityPlan(captureView(owner, context), captureDeps);
  await started.promise;
  owner.prepareCleanup();
  owner.remove("a_0", "close_event");
  owner.remove("a_1", "close_event");
  visibility.resolve("hidden");
  const plan = await pending;
  assert.equal(plan.intendedActiveIndex, 0);
  const error = duplicateOpenError({ handle: "session", tabOwnership: owner });
  assert.match(error.message, /active tab=a_0\./);
  assert.equal(error.recovery.existingTab, "a_0");
});

test("visibility capture uses live ordered tabs and selects the foregrounded tab", async () => {
  const { owner, initialPage } = ownerFixture();
  const secondPage = new FakePage("https://example.com/two");
  owner.adopt(asPage(secondPage), { kind: "model" });
  initialPage.visibility = "hidden";
  secondPage.visibility = "visible";
  const context = {
    pages: () => [asPage(initialPage), asPage(secondPage)],
    storageState: async () => ({ cookies: [], origins: [] }),
  } as unknown as BrowserContext;
  const plan = await captureVisibilityPlan(captureView(owner, context), captureDeps);
  assert.equal(plan.intendedActiveIndex, 1);
  assert.deepEqual(plan.restoreOrder.map((entry) => entry.href), [
    "https://example.com/0",
    "https://example.com/two",
  ]);
  assert.ok(plan.notes.some((note) => note.includes("foregrounded")));
});

test("visibility validates before any retirement and preserves unsafe outcomes", async () => {
  const { owner, initialPage } = ownerFixture();
  initialPage.currentUrl = "file:///etc/passwd";
  let closeCalls = 0;
  const context = {
    pages: () => [asPage(initialPage)],
    storageState: async () => ({ cookies: [], origins: [] }),
    close: async () => { closeCalls += 1; },
  } as unknown as BrowserContext;
  const plan = await captureVisibilityPlan(captureView(owner, context), captureDeps);
  assert.equal(plan.restoreOrder.length, 0);
  assert.equal(plan.outcomes[0]!.restored, false);
  assert.match(plan.outcomes[0]!.reason!, /egress policy/);
  assert.equal(closeCalls, 0);
});

test("closing the replacement primary during setup reports the original session failure", async () => {
  let launches = 0;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => {
      const browser = new FakeBrowser();
      if (++launches === 2) {
        const page = browser.context.page;
        page.routeWebSocket = async () => { await page.close(); };
      }
      return browser as unknown as Browser;
    },
  });
  try {
    await manager.open("https://example.com/");
    await assert.rejects(manager.applyVisibility(true), /Last browser tab closed unexpectedly/);
    assert.equal(launches, 2);
  } finally {
    await manager.shutdown();
  }
});

async function restorePair(closeFirst: boolean) {
  const { owner, initialTab } = ownerFixture({ maxTabs: 1 });
  const expected = new FakePage("https://example.com/expected");
  const context = {
    newPage: async () => {
      owner.deferRestorePage(asPage(expected));
      return asPage(expected);
    },
  } as unknown as BrowserContext;
  const session: VisibilityRestoreSessionView = {
    handle: "replacement",
    visible: false,
    serviceWorkers: "block",
    context,
    life: { fatalError: undefined },
    tabOwnership: owner,
  };
  const restore: VisibilityRestorePlan = {
    previousSession: "previous",
    outcomes: [
      { requestedUrl: "https://example.com/0", finalUrl: null, restored: false },
      { requestedUrl: "https://example.com/expected", finalUrl: null, restored: false },
    ],
    restoreOrder: [
      { index: 0, href: "https://example.com/0" },
      { index: 1, href: "https://example.com/expected" },
    ],
    intendedActiveIndex: closeFirst ? 0 : 1,
    overflowPopups: 0,
    stateReapplied: false,
    stateCookies: null,
    stateOrigins: null,
    permissionGrants: new Map(),
    notes: [],
  };
  const host: VisibilityRestoreHost = {
    limits: captureDeps.limits,
    navigate: async (_session, tab, href) => {
      if (closeFirst && tab !== initialTab) {
        await initialTab.page.close();
        owner.remove(initialTab.handle, "close_event");
      }
      (tab.page as unknown as FakePage).currentUrl = href;
      return { url: href };
    },
    adoptPage: (_session, page, admission) => {
      const result = owner.adopt(page, admission);
      return result.kind === "adopted" || result.kind === "existing" ? result.tab : undefined;
    },
    settleDeferredRestorePages: (_session, ticket) => { owner.settleRestore(ticket); },
    containRefusedPage: async (_session, page) => { await page.close(); },
    trackLatePageCreation: (_session, creation, _label) => {
      owner.trackLatePageCreation(creation, async (page) => { await page.close(); });
    },
    reapplyCarriedPermissionGrants: async () => undefined,
    foregroundRestoredTab: async (_session, handle) => {
      if (!owner.resolve(handle)) throw new Error("closed before foreground");
    },
  };
  const result = await restoreVisibilityTabs(
    session,
    owner.resolve(initialTab.handle)!,
    restore,
    host,
    new AbortController().signal,
  );
  return { result, owner, expected };
}

test("visibility restore keeps the recorded outcome if a restored tab closes before foreground", async () => {
  const { result, owner } = await restorePair(true);
  assert.equal(owner.resolve("a_0"), undefined);
  assert.equal(result.activeTab, "a_0");
  assert.equal(result.tabs[0]!.active, true);
  assert.ok(result.notes.some((note) => note.includes("could not be brought to the foreground")));
});

test("visibility restore adopts through its ticket and activates the intended restored tab", async () => {
  const { result, owner, expected } = await restorePair(false);
  assert.equal(result.restoredTabs, 2);
  assert.equal(result.tabs[1]!.active, true);
  assert.equal(result.activeTab, owner.activeTab());
  assert.equal(owner.resolve(result.activeTab!)?.page, asPage(expected));
  assert.equal(owner.size(), 2, "the exact restore page is admitted beyond the ordinary cap");
});

test("cleanup drains a page discovered during context close and proves owner quiescence", async () => {
  const { owner, initialPage } = ownerFixture();
  const secondPage = new FakePage("https://example.com/second");
  owner.adopt(asPage(secondPage), { kind: "model" });
  for (const tab of owner.ownedTabs()) {
    const page = tab.page as unknown as FakePage;
    page.on("close", () => owner.remove(tab.handle, "close_event"));
  }

  const contextPages = [initialPage, secondPage];
  let onContextClose: (() => void) | undefined;
  const context = {
    pages: () => contextPages.map(asPage),
    close: async () => {
      await Promise.all(contextPages.map((page) => page.close()));
      onContextClose?.();
    },
  } as unknown as BrowserContext;
  const browserState = { connected: true };
  const browser = {
    isConnected() { return browserState.connected; },
    async close() { browserState.connected = false; },
    contexts() { return browserState.connected ? [context] : []; },
  } as unknown as Browser;
  const summary: EgressSummary = {
    ledger: [],
    omissions: [],
    omissionsDropped: 0,
    budgetAborts: 0,
    refusals: 0,
  };
  const broker = {
    close: async () => summary,
    isQuiescent: () => true,
  } as unknown as EgressBroker;

  const latePage = new FakePage("https://example.com/late");
  const releaseLateClose = deferred();
  latePage.close = async () => {
    if (!latePage.closed) {
      latePage.closed = true;
      latePage.emit("close");
    }
    await releaseLateClose.promise;
  };
  let containedLatePage = false;
  onContextClose = () => {
    contextPages.push(latePage);
    owner.trackLatePageCreation(Promise.resolve(asPage(latePage)), async (page) => {
      containedLatePage = true;
      await page.close();
    });
  };

  const cleaning = cleanupSession({
    tabOwnership: owner,
    pendingWebSocketAdmissions: new Set(),
    context,
    browser,
    broker,
  }, 1_000);
  cleaning.catch(() => undefined);
  await turn();
  releaseLateClose.resolve();
  const result = await cleaning;
  assert.equal(result, summary);
  assert.equal(containedLatePage, true);
  assert.equal(owner.size(), 0);
  assert.equal(owner.pendingCreations().size, 0);
  assert.equal(owner.pendingClosures().size, 0);
});
