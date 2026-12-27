import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { chromium, type Browser } from "playwright";
import { DEFAULT_BROWSER_PERMISSIONS, normalizeConfig, type BrowserInteractionApproval } from "../src/config";
import { FakeBrowser, FakePage, managerFixture, ONE_PIXEL_PNG } from "./browser-fakes";
import { WebToolManager } from "../src/web/tools";
import { BrowserConfirmationPermits, type BrowserTargetStructure } from "../src/web/browser-interaction-policy";
import {
  BrowserFailureError,
  InteractiveBrowserManager,
  type BrowserVisibilityResult,
  interactiveChromiumArgs,
  interactiveRouteDecision,
} from "../src/web/interactive-browser";
import { humanInputToken } from "../src/web/browser-human-input";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(body: () => void, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { body(); return; } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(5);
    }
  }
}

test("a genuine human-input token renews the finite idle lease; close detaches it", async () => {
  let now = 0;
  const browsers: FakeBrowser[] = [];
  const config = normalizeConfig({}).web!.fetch;
  const manager = new InteractiveBrowserManager(config, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => {
      const browser = new FakeBrowser();
      browsers.push(browser);
      return browser as unknown as Browser;
    },
    now: () => now,
  });
  try {
    const opened = await manager.open("https://example.com/");
    // The detector is installed per tab on its own CDP session in a browser-
    // owned isolated world; the token travels only as a console payload.
    const context = browsers[0]!.context;
    const bridge = context.cdpSessions.find((session) =>
      session.sent.some((call) => call.method === "Page.addScriptToEvaluateOnNewDocument"));
    assert.ok(bridge, "the human input bridge must be installed on the tab's CDP session");
    assert.ok(bridge.sent.some((call) => call.method === "Page.enable"));
    assert.ok(bridge.sent.some((call) => call.method === "Runtime.enable"));
    const scriptCall = bridge.sent.find((call) => call.method === "Page.addScriptToEvaluateOnNewDocument")!;
    assert.equal((scriptCall.params as { worldName?: string }).worldName, "pi-review-gate-human-input");
    const source = (scriptCall.params as { source?: string }).source ?? "";
    const secret = /var SECRET = "([0-9a-f]{64})";/.exec(source)?.[1];
    assert.ok(secret, "detector script carries the per-session secret");
    const signal = (kind: string, counter: number) => bridge.emitConsoleCall("debug", humanInputToken(secret, "0123456789abcdef", kind, counter));

    // 30 simulated minutes pass; a genuine human press renews at that moment.
    now = 30_000;
    signal("pointerdown", 1);
    // A replay of the same token must not move the renewal point again.
    signal("pointerdown", 1);
    // Renewal is observable through the expiry edge driven by live re-arm.
    now = 89_999; // renewal + 59_999ms < 60_000ms window
    manager.updateConfig(config, "ask", 1);
    await delay(30);
    assert.equal(manager.activeSessionCount(), 1, "trusted human input renewed the lease");
    now = 90_000; // renewal + exactly 60_000ms
    manager.updateConfig(config, "ask", 1);
    await until(() => assert.equal(manager.activeSessionCount(), 0, "lease expires on schedule after the last genuine input"));
    // Teardown detached the callbacks: late tokens cannot resurrect anything.
    now = 120_000;
    signal("keydown", 2);
    manager.updateConfig(config, "ask", 1);
    await delay(30);
    assert.equal(manager.activeSessionCount(), 0);

    // Explicit close also detaches: a fresh session, closed, ignores its token.
    const second = await manager.open("https://example.com/");
    const secondBridge = browsers[1]!.context.cdpSessions.find((session) =>
      session.sent.some((call) => call.method === "Page.addScriptToEvaluateOnNewDocument"));
    assert.ok(secondBridge);
    const secondSecret = /var SECRET = "([0-9a-f]{64})";/.exec(
      (secondBridge.sent.find((call) => call.method === "Page.addScriptToEvaluateOnNewDocument")!.params as { source?: string }).source ?? "",
    )?.[1];
    assert.ok(secondSecret);
    await manager.close(second.session);
    secondBridge.emitConsoleCall("debug", humanInputToken(secondSecret, "0123456789abcdef", "pointerdown", 1));
    manager.updateConfig(config, "ask", 1);
    await delay(30);
    assert.equal(manager.activeSessionCount(), 0, "closed sessions cannot be resurrected by late tokens");
    // The bridge's own CDP session is detached by teardown.
    assert.equal(bridge.detached, true);
    assert.equal(secondBridge.detached, true);
  } finally {
    await manager.shutdown().catch(() => undefined);
  }
});

test("WebToolManager constructor and sync apply idle expiry and tool activity renews it", async () => {
  let now = 0;
  const browser = new FakeBrowser();
  const config = normalizeConfig({ web: { browserIdleExpiryMinutes: 1 } });
  const manager = new InteractiveBrowserManager(config.web!.fetch, {
    now: () => now,
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => browser as unknown as Browser,
  });
  const tools: Array<{ name: string; execute(id: string, params: Record<string, unknown>): Promise<any> }> = [];
  const boundary = new WebToolManager({ registerTool: tool => tools.push(tool as never) }, config, undefined, undefined, manager);
  boundary.register();
  const call = (name: string, params: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute("idle-test", params);
  try {
    const result = await call("BrowserOpen", { url: "https://example.com/" });
    const { session, tab } = result.details.response;
    now = 59_000;
    await call("BrowserSnapshot", { session, tab });
    now = 118_999;
    boundary.sync(config);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(manager.activeSessionCount(), 1);
    // A longer persisted setting must take effect on the existing session.
    boundary.sync(normalizeConfig({ web: { browserIdleExpiryMinutes: 2 } }));
    now = 120_000;
    boundary.sync(normalizeConfig({ web: { browserIdleExpiryMinutes: 2 } }));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(manager.activeSessionCount(), 1);
    now = 179_000;
    boundary.sync(normalizeConfig({ web: { browserIdleExpiryMinutes: 2 } }));
    await new Promise(resolve => setTimeout(resolve, 20));
    await assert.rejects(call("BrowserSnapshot", { session, tab }), /expired.*BrowserOpen/s);
    assert.equal(manager.activeSessionCount(), 0);
  } finally { await boundary.cleanup(); }
});

test("zero idle expiry disables idle close and finite settings still apply live both ways", async () => {
  let now = 0;
  const browser = new FakeBrowser();
  const config = normalizeConfig({ web: { browserIdleExpiryMinutes: 1 } });
  const manager = new InteractiveBrowserManager(config.web!.fetch, {
    now: () => now,
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => browser as unknown as Browser,
  });
  const tools: Array<{ name: string; execute(id: string, params: Record<string, unknown>): Promise<any> }> = [];
  const boundary = new WebToolManager({ registerTool: tool => tools.push(tool as never) }, config, undefined, undefined, manager);
  boundary.register();
  const call = (name: string, params: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute("idle-zero-test", params);
  try {
    const result = await call("BrowserOpen", { url: "https://example.com/" });
    const { session, tab } = result.details.response;
    await call("BrowserSnapshot", { session, tab });
    // Disabled: no idle expiry even after far more than the previous limit.
    boundary.sync(normalizeConfig({ web: { browserIdleExpiryMinutes: 0 } }));
    now = 900_000;
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(manager.activeSessionCount(), 1);
    await call("BrowserSnapshot", { session, tab });
    // Back to finite: reschedules from last tool activity. Sync near the end of
    // the 60s window (matching the real-timer pattern of the test above).
    now = 959_999;
    boundary.sync(normalizeConfig({ web: { browserIdleExpiryMinutes: 1 } }));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(manager.activeSessionCount(), 1);
    now = 960_000;
    await new Promise(resolve => setTimeout(resolve, 20));
    await assert.rejects(call("BrowserSnapshot", { session, tab }), /expired.*BrowserOpen/s);
    assert.equal(manager.activeSessionCount(), 0);
  } finally { await boundary.cleanup(); }
});

function pngWithDimensions(width: number, height: number, bytes = ONE_PIXEL_PNG.byteLength) {
  const image = Buffer.alloc(Math.max(bytes, 24));
  ONE_PIXEL_PNG.subarray(0, Math.min(ONE_PIXEL_PNG.byteLength, image.byteLength)).copy(image);
  image.writeUInt32BE(width, 16);
  image.writeUInt32BE(height, 20);
  return image;
}

test("child navigation invalidates old refs and approval-time targets; capture failure remains typed through tools", async () => {
  const { manager, browser } = managerFixture();
  const page = browser.context.page;
  const child = { url: () => "https://frame.example/" };
  const tools: Array<{ name: string; execute(id: string, params: Record<string, unknown>): Promise<unknown> }> = [];
  const boundary = new WebToolManager({ registerTool: tool => tools.push(tool as never) }, normalizeConfig({}), undefined, undefined, manager);
  boundary.register();
  try {
    const opened = await manager.open("https://example.com/");
    const first = await manager.snapshot(opened.session, opened.tab, 1000);
    const oldRef = first.snapshot.match(/\[ref=([^\]]+)\]/)![1]!;
    page.emit("framenavigated", child);
    await assert.rejects(manager.click(opened.session, opened.tab, oldRef), /invalid or stale/);
    const next = await manager.snapshot(opened.session, opened.tab, 1000);
    const ref = next.snapshot.match(/\[ref=([^\]]+)\]/)![1]!;
    page.targetStructure.inlineEventHandler = true;
    await assert.rejects(manager.click(opened.session, opened.tab, ref, async () => {
      page.emit("framenavigated", child);
      return true;
    }), /not_started/);
    assert.equal(page.clickCalls, 0);
    const snapshot = page.ariaSnapshot.bind(page);
    page.ariaSnapshot = async () => { page.emit("framenavigated", child); return snapshot(); };
    await assert.rejects(tools.find(tool => tool.name === "BrowserSnapshot")!.execute("frame-test", { session: opened.session, tab: opened.tab }),
      /phase=capture; category=document_changed.*stale evidence was rejected.*session was closed/);
    assert.equal(manager.activeSessionCount(), 0);
  } finally { await boundary.cleanup(); }
});

for (const code of [
  "PROXY_CONNECTION_FAILED", "CONNECTION_CLOSED", "CONNECTION_RESET", "CONNECTION_REFUSED",
  "CONNECTION_ABORTED", "SOCKET_NOT_CONNECTED", "EMPTY_RESPONSE", "TOO_MANY_RETRIES",
  "FAILED", "ABORTED", "TIMED_OUT", "BLOCKED_BY_CLIENT",
]) test(`settled navigation transport result: ${code}`, async () => {
  const recoverable = !["FAILED", "ABORTED", "TIMED_OUT", "BLOCKED_BY_CLIENT"].includes(code);
  const { manager, browser } = managerFixture();
  const page = browser.context.page;
  const goto = page.goto.bind(page);
  const failure = new Error(`page.goto: net::ERR_${code}`);
  try {
    const opened = await manager.open("https://example.com/");
    const snapshot = await manager.snapshot(opened.session, opened.tab, 1000);
    const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)![1]!;
    page.goto = async () => { throw failure; };
    await assert.rejects(manager.navigate(opened.session, opened.tab, "https://example.com/next"), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.cause, failure);
      return true;
    });
    assert.equal(manager.activeSessionCount(), recoverable ? 1 : 0, code);
    if (recoverable) {
      await assert.rejects(manager.inspect(opened.session, opened.tab, ref), /stale|snapshot|ref/i);
      page.goto = goto;
      await manager.navigate(opened.session, opened.tab, "https://example.com/recovered");
    }
  } finally { await manager.shutdown(); }

  // The same rejection during initial open must never retain a session.
  const initial = managerFixture();
  initial.browser.context.page.goto = async () => { throw failure; };
  try {
    await assert.rejects(initial.manager.open("https://example.com/"), /net::ERR_/);
    assert.equal(initial.manager.activeSessionCount(), 0);
  } finally { await initial.manager.shutdown(); }
});

test("manager capacity refusals remain local, observable and recover after client close", async () => {
  const browser = new FakeBrowser();
  let port = 0;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async options => {
      port = Number(new URL(options!.proxy!.server).port);
      return browser as unknown as Browser;
    },
  });
  const sockets: net.Socket[] = [];
  const connect = async () => {
    const socket = net.connect({ host: "127.0.0.1", port });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    return socket;
  };
  try {
    const opened = await manager.open("https://example.com/");
    for (let i = 0; i < 64; i++) await connect();
    const excess = await connect();
    await new Promise<void>(resolve => excess.once("close", resolve));
    assert.equal(manager.activeSessionCount(), 1);
    const diagnostics = await manager.network(opened.session, opened.tab);
    assert.equal(diagnostics.brokerCapacityRefusals, 1);
    sockets[0]!.destroy();
    await new Promise(resolve => setTimeout(resolve, 25));
    const replacement = await connect();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(replacement.destroyed, false);
    assert.equal((await manager.network(opened.session, opened.tab)).brokerCapacityRefusals, 1);
    await manager.snapshot(opened.session, opened.tab, 1000);
  } finally {
    for (const socket of sockets) socket.destroy();
    await manager.shutdown();
  }
});

test("inspect sanitization does not turn readonly or disabled controls editable", async () => {
  const fixture = managerFixture();
  try {
    const opened = await fixture.manager.open("https://example.com/");
    const page = fixture.browser.context.page;
    page.ariaSnapshot = async () => '- textbox "Next" [ref=e7]';
    for (const state of [{ readOnly: true, disabled: false }, { readOnly: false, disabled: true }]) {
      page.targetStructure = { ...page.targetStructure, tagName: "textarea", role: "textbox", ...state };
      const snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 2_000);
      const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)![1]!;
      const inspected = await fixture.manager.inspect(opened.session, opened.tab, ref);
      assert.equal(inspected.semantic.states.editable, false);
      assert.equal(inspected.semantic.visibleText.suppressed, true);
    }
  } finally { await fixture.manager.shutdown(); }
});

test("inspect fails closed without the isolated base reader rather than falling back to page evaluation", async () => {
  const fixture = managerFixture();
  try {
    const opened = await fixture.manager.open("https://example.com/");
    const snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 2_000);
    const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)![1]!;
    const page = fixture.browser.context.page;
    const originalLocator = page.locator.bind(page);
    let pageWorldCalls = 0;
    page.locator = selector => {
      const target = originalLocator(selector);
      if (selector === "aria-ref=e7") {
        delete target._frame._connection;
        target.evaluate = target.elementHandle = async () => { pageWorldCalls += 1; throw new Error("page-world fallback"); };
      }
      return target;
    };
    await assert.rejects(fixture.manager.inspect(opened.session, opened.tab, ref), /isolated document base reader is unavailable/);
    assert.equal(pageWorldCalls, 0);
  } finally { await fixture.manager.shutdown(); }
});

test("interactive browser route and launch policy has no direct-network escape hatch", () => {
  assert.equal(interactiveRouteDecision("image", "https://cdn.example/a.png").allowed, true);
  assert.equal(interactiveRouteDecision("font", "https://cdn.example/a.woff2").allowed, true);
  assert.equal(interactiveRouteDecision("media", "https://cdn.example/a.mp4").allowed, true);
  assert.equal(interactiveRouteDecision("media", "blob:https://example.com/media-id").allowed, true);
  assert.equal(interactiveRouteDecision("media", "data:video/mp4;base64,AAAA").allowed, true);
  assert.equal(interactiveRouteDecision("image", "blob:https://example.com/image-id").allowed, true);
  assert.equal(interactiveRouteDecision("image", "data:image/png;base64,AAAA").allowed, true);
  assert.equal(interactiveRouteDecision("font", "data:font/woff2;base64,AAAA").allowed, true);
  assert.equal(interactiveRouteDecision("eventsource", "https://example.com/events").allowed, true);
  assert.equal(interactiveRouteDecision("ping", "https://example.com/beacon").allowed, true);
  assert.equal(interactiveRouteDecision("websocket", "wss://example.com/ws").allowed, false);
  assert.equal(interactiveRouteDecision("document", "file:///etc/passwd").allowed, false);
  assert.equal(interactiveRouteDecision("document", "mailto:test@example.com").allowed, false);
  assert.equal(interactiveRouteDecision("script", "data:text/javascript,void(0)").allowed, true);

  const args = interactiveChromiumArgs(4321).join(" ");
  assert.match(args, /proxy-server=http:\/\/127\.0\.0\.1:4321/);
  assert.match(args, /proxy-bypass-list=<-loopback>/);
  assert.match(args, /disable-quic/);
  assert.match(args, /disable_non_proxied_udp/);
  assert.match(args, /host-resolver-rules=MAP \* ~NOTFOUND/);
  assert.doesNotMatch(args, /imagesEnabled=false|disable-remote-fonts|no-pings/);
  assert.match(args, /disable-background-networking/);
});

test("BrowserOpen cancellation contains a browser that resolves after cancellation", async () => {
  const browser = new FakeBrowser();
  let releaseLaunch!: () => void;
  let announceLaunch!: () => void;
  const launched = new Promise<void>((resolve) => { announceLaunch = resolve; });
  const deferredLaunch = new Promise<Browser>((resolve) => {
    releaseLaunch = () => resolve(browser as unknown as Browser);
  });
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => {
      announceLaunch();
      return deferredLaunch;
    },
    limits: { cleanupMs: 100, navigationMs: 1_000 },
  });
  const controller = new AbortController();
  const opening = manager.open("https://example.com/start", controller.signal);
  await launched;
  controller.abort(new Error("cancel deferred launch"));
  releaseLaunch();
  await assert.rejects(opening, /cancelled before navigation dispatch/);
  assert.equal(browser.isConnected(), false, "late browser result is closed before BrowserOpen settles");
  assert.equal(manager.activeSessionCount(), 0);
});

test("shutdown aborts and awaits an in-progress BrowserOpen, then rejects future opens", async () => {
  const browser = new FakeBrowser();
  let releaseLaunch!: () => void;
  let announceLaunch!: () => void;
  const launched = new Promise<void>((resolve) => { announceLaunch = resolve; });
  const deferredLaunch = new Promise<Browser>((resolve) => {
    releaseLaunch = () => resolve(browser as unknown as Browser);
  });
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => {
      announceLaunch();
      return deferredLaunch;
    },
    limits: { cleanupMs: 100, navigationMs: 1_000 },
  });
  const opening = manager.open("https://example.com/start");
  const openingRejected = assert.rejects(opening, /cancelled by Pi session shutdown/);
  await launched;
  const shuttingDown = manager.shutdown();
  releaseLaunch();
  await openingRejected;
  await shuttingDown;
  assert.equal(browser.isConnected(), false, "shutdown awaits containment of the late browser");
  assert.equal(manager.activeSessionCount(), 0);
  await assert.rejects(manager.open("https://example.com/after-shutdown"), /manager is shut down/);
});

test("shutdown preserves an unconfirmed in-progress-open teardown failure", async () => {
  const browser = new FakeBrowser();
  browser.close = async () => new Promise<void>(() => undefined);
  let releaseLaunch!: () => void;
  let announceLaunch!: () => void;
  const launched = new Promise<void>((resolve) => { announceLaunch = resolve; });
  const deferredLaunch = new Promise<Browser>((resolve) => {
    releaseLaunch = () => resolve(browser as unknown as Browser);
  });
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => {
      announceLaunch();
      return deferredLaunch;
    },
    limits: { cleanupMs: 10, navigationMs: 1_000 },
  });
  const opening = manager.open("https://example.com/start");
  const openingRejected = assert.rejects(opening, /teardown could not be confirmed/i);
  await launched;
  const shutdownRejected = assert.rejects(manager.shutdown(), /could not confirm quiescence/i);
  releaseLaunch();
  await openingRejected;
  await shutdownRejected;
  await assert.rejects(manager.shutdown(), /could not confirm quiescence/i);
});

test("concurrent and duplicate opens reserve exactly one browser; explicit close permits a fresh open", async () => {
  const browsers: FakeBrowser[] = [];
  let now = 1;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    now: () => now,
    launch: async () => {
      const browser = new FakeBrowser();
      browsers.push(browser);
      return browser as unknown as Browser;
    },
    limits: { maxSessions: 100 }, // even test overrides cannot loosen ownership
  });
  const first = manager.open("https://example.com/first");
  await assert.rejects(manager.open("https://example.com/second"), /already in progress/);
  const opened = await first;
  await assert.rejects(manager.open("https://example.com/second"), (error: Error) => {
    assert.match(error.message, /already open.*BrowserTabs.*BrowserClose/);
    assert.ok(error.message.includes(opened.session));
    return true;
  });
  now += 24 * 60 * 60_000; // no elapsed-lifetime check at the next operation
  await manager.screenshot(opened.session, opened.tab, "viewport", undefined);
  assert.equal(browsers.length, 1);
  assert.equal(manager.limits.maxSessions, 1);
  const closed = await manager.close(opened.session);
  assert.equal(closed.closure?.kind, "explicit_close");
  await assert.rejects(manager.snapshot(opened.session, opened.tab, 1_000), /closed.*explicit_close.*BrowserOpen/);
  const reopened = await manager.open("https://example.com/new");
  assert.notEqual(reopened.session, opened.session);
  assert.equal(browsers.length, 2);
  await manager.shutdown();
  assert.equal(manager.activeSessionCount(), 0);
});

test("terminal shutdown aborts an in-flight screenshot and proves zero ownership", async () => {
  const browsers: FakeBrowser[] = [];
  let serial = 0;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => {
      const browser = new FakeBrowser();
      browsers.push(browser);
      return browser as unknown as Browser;
    },
    randomHandle: (kind: string) => `${kind}_${++serial}_${"x".repeat(32)}`,
    limits: { cleanupMs: 100 },
  });
  const opened = await manager.open("https://example.com/first");
  let screenshotStarted!: () => void;
  const started = new Promise<void>((resolve) => { screenshotStarted = resolve; });
  browsers[0]!.context.page.screenshot = async () => {
    screenshotStarted();
    return new Promise<typeof ONE_PIXEL_PNG>((_resolve, reject) => browsers[0]!.context.page.once("close", () => reject(new Error("closed"))));
  };
  const screenshot = manager.screenshot(opened.session, opened.tab, "viewport", undefined);
  await started;
  const barrier = manager.shutdown();
  await assert.rejects(screenshot, /effect status is unknown/);
  await barrier;
  assert.equal(manager.activeSessionCount(), 0);
  assert.equal(browsers[0]!.isConnected(), false);

  await assert.rejects(manager.open("https://example.com/later-session"), /manager is shut down/);
});

test("explicit BrowserClose aborts and drains an in-flight action without losing its closure reason", async () => {
  const { manager, browser } = managerFixture();
  const opened = await manager.open("https://example.com/closing");
  let announce!: () => void;
  const started = new Promise<void>((resolve) => { announce = resolve; });
  browser.context.page.screenshot = async () => {
    const pending = new Promise<typeof ONE_PIXEL_PNG>((_resolve, reject) => {
      browser.context.page.once("close", () => reject(new Error("Screenshot target closed")));
    });
    announce();
    return pending;
  };
  const capture = manager.screenshot(opened.session, opened.tab, "viewport", undefined);
  const rejected = assert.rejects(capture, /cancelled by BrowserClose/);
  await started;
  const closed = await manager.close(opened.session);
  await rejected;
  assert.equal(closed.closure?.kind, "explicit_close");
  assert.equal(browser.isConnected(), false);
  assert.equal(manager.activeSessionCount(), 0);
  await manager.shutdown();
});

test("an unconfirmed terminal teardown permanently fails the browser manager closed", async () => {
  const { manager } = managerFixture({ hangingContextClose: true, cleanupMs: 10 });
  await manager.open("https://example.com/unconfirmed");
  await assert.rejects(manager.shutdown(), /could not confirm quiescence/i);
  await assert.rejects(manager.shutdown(), /could not confirm quiescence/i);
  await assert.rejects(manager.open("https://example.com/must-not-reopen"), /could not confirm quiescence/i);
});

test("open, navigate, semantic snapshot, handle rejection, and idempotent close are coherent", async () => {
  const { manager } = managerFixture();
  const opened = await manager.open("https://example.com/start");
  assert.match(opened.session, /^browser_session_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.match(opened.tab, /^tab_/);
  assert.equal(opened.status, 200);
  assert.equal(manager.activeSessionCount(), 1);

  const snapshot = await manager.snapshot(opened.session, opened.tab, 1_000);
  assert.match(snapshot.snapshot, /heading "Fixture"/);
  assert.match(snapshot.snapshot, new RegExp(`\\[ref=${snapshot.generation}_ref_`));
  assert.doesNotMatch(snapshot.snapshot, /ref=e7/);
  assert.equal(snapshot.truncation.truncated, false);
  const semanticRef = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(semanticRef);

  const viewport = await manager.screenshot(opened.session, opened.tab, "viewport", undefined);
  assert.ok(Buffer.isBuffer(viewport.image));
  assert.equal(viewport.metadata.mode, "viewport");
  assert.equal(viewport.metadata.mimeType, "image/png");
  assert.equal(viewport.metadata.encodedBytes, ONE_PIXEL_PNG.byteLength);
  assert.deepEqual([viewport.metadata.width, viewport.metadata.height], [1, 1]);
  assert.equal("image" in viewport.metadata, false, "binary image data is not duplicated into metadata");

  const element = await manager.screenshot(opened.session, opened.tab, "element", semanticRef);
  assert.equal(element.metadata.mode, "element");
  assert.equal(element.metadata.ref, semanticRef);

  const navigated = await manager.navigate(opened.session, opened.tab, "https://example.com/next");
  assert.notEqual(navigated.generation, snapshot.generation, "navigation invalidates prior document refs");
  await assert.rejects(manager.snapshot(opened.session, "tab_forged", 1_000), /Invalid or stale/);
  await assert.rejects(manager.navigate("session_forged", opened.tab, "https://example.com", undefined), /Invalid or stale/);

  const firstClose = await manager.close(opened.session);
  assert.equal(firstClose.quiescent, true);
  assert.equal(firstClose.alreadyClosed, false);
  const secondClose = await manager.close(opened.session);
  assert.equal(secondClose.quiescent, true);
  assert.equal(secondClose.alreadyClosed, true);
  assert.equal(manager.activeSessionCount(), 0);
});

test("BrowserScroll accepts only bounded page/ref operations and current scoped refs", async () => {
  const fixture = managerFixture();
  const opened = await fixture.manager.open("https://example.com/scroll");
  const snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
  const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);

  const page = await fixture.manager.scroll(opened.session, opened.tab, "page", "down", 2, undefined);
  assert.equal(page.generation, snapshot.generation);
  assert.equal(fixture.browser.context.page.evaluateCalls, 1);
  const container = await fixture.manager.scroll(opened.session, opened.tab, "ref_container", "up", 1, ref);
  assert.equal(container.ref, ref);
  const positioned = await fixture.manager.scroll(opened.session, opened.tab, "ref", undefined, 1, ref);
  assert.equal(positioned.target, "ref");

  await assert.rejects(
    fixture.manager.scroll(opened.session, opened.tab, "page", "down", 4, undefined),
    /integer from 1-3/,
  );
  await assert.rejects(
    fixture.manager.scroll(opened.session, "tab_forged", "ref", undefined, 1, ref),
    /Invalid or stale browser tab handle/,
  );
  await assert.rejects(
    fixture.manager.scroll(opened.session, opened.tab, "ref", undefined, 1, `${ref}_forged`),
    /fresh BrowserSnapshot/,
  );
  assert.equal(fixture.manager.activeSessionCount(), 1, "ordinary stale-ref validation leaves the session usable");
  await fixture.manager.shutdown();
});

for (const mode of ["ask", "automatically-accept", "automatically-deny"] as const) {
test(`BrowserHover and structurally proven link clicks stay permitted in ${mode}`, async () => {
  const fixture = managerFixture();
  fixture.manager.updateConfig(normalizeConfig({}).web!.fetch, mode);
  const opened = await fixture.manager.open("https://example.com/interaction");
  let snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
  let ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);

  const hovered = await fixture.manager.hover(opened.session, opened.tab, ref);
  assert.equal(hovered.operation, "hover");
  assert.equal(hovered.effect, "completed");
  assert.equal(fixture.browser.context.page.hoverCalls, 1);
  await assert.rejects(fixture.manager.hover(opened.session, opened.tab, ref), /fresh BrowserSnapshot/);

  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "summary", role: null, href: null, inputType: null, summaryForDetails: true,
  };
  snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
  ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);
  if (mode === "automatically-deny") {
    await assert.rejects(fixture.manager.click(opened.session, opened.tab, ref, async () => true), /automatically denied/);
  } else {
    if (mode === "ask") await assert.rejects(fixture.manager.click(opened.session, opened.tab, ref), /not_started/);
    const disclosed = await fixture.manager.click(opened.session, opened.tab, ref, async () => true);
    assert.equal(disclosed.consequence, "local_disclosure");
    assert.equal(disclosed.confirmed, mode === "ask");
    assert.equal(disclosed.approval, mode === "ask" ? "human" : "automatic");
  }

  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "a", role: "link", href: "https://example.com/next", summaryForDetails: false,
  };
  snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
  ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);
  fixture.browser.context.page.onClick = () => fixture.browser.context.page.goto("https://example.com/next?private=redacted").then(() => undefined);
  const clicked = await fixture.manager.click(opened.session, opened.tab, ref);
  assert.equal(clicked.consequence, "ordinary_navigation");
  assert.equal(clicked.confirmed, false);
  assert.equal(clicked.effects.navigation, "observed");
  assert.equal(clicked.url, "https://example.com", "interaction output redacts path and query");
  assert.equal(fixture.browser.context.page.clickCalls, Number(mode !== "automatically-deny"), "only approved disclosure dispatches page click handlers");
  await assert.rejects(fixture.manager.click(opened.session, opened.tab, ref), /fresh BrowserSnapshot/);
  await fixture.manager.shutdown();
});

}

for (const mode of ["ask", "automatically-accept", "automatically-deny"] as const) {
test(`eventful local form controls obey approval and keep values secret in ${mode}`, async () => {
  const fixture = managerFixture();
  fixture.manager.updateConfig(normalizeConfig({}).web!.fetch, mode);
  const opened = await fixture.manager.open("https://example.com/form");
  const freshRef = async () => {
    const snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
    const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
    assert.ok(ref);
    return ref;
  };
  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "input", role: "textbox", href: null, inputType: "text",
    formAssociated: true, autocomplete: null, readOnly: false, multiple: false,
    explicitChangeHandler: false, explicitSubmitHandler: false,
    pageControlledEventsAbsent: true,
  };

  const secret = "ordinary text and ghp_abcdefghijklmnopqrstuvwxyz123456";
  if (mode === "automatically-deny") {
    await assert.rejects(fixture.manager.fill(opened.session, opened.tab, await freshRef(), secret, async () => true), /automatically denied/);
    assert.deepEqual(fixture.browser.context.page.fillCalls, []);
    await fixture.manager.shutdown();
    return;
  }
  const filled = await fixture.manager.fill(opened.session, opened.tab, await freshRef(), secret, async () => true);
  assert.equal(filled.consequence, "unknown_or_mixed");
  assert.equal(filled.confirmed, mode === "ask");
  assert.equal(filled.approval, mode === "ask" ? "human" : "automatic");
  assert.equal(filled.effects.network, "not_observed");
  assert.equal(JSON.stringify(filled).includes(secret), false);
  assert.deepEqual(fixture.browser.context.page.fillCalls, [secret]);

  const appended = " appended";
  await fixture.manager.type(opened.session, opened.tab, await freshRef(), appended, 2, async () => true);
  assert.deepEqual(fixture.browser.context.page.typeCalls, [{ text: appended, delay: 2 }]);

  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "select", role: "listbox", inputType: null, multiple: true,
  };
  const choices = ["Private A", "Private B"];
  const selected = await fixture.manager.select(opened.session, opened.tab, await freshRef(), choices, async () => true);
  assert.equal(selected.consequence, "unknown_or_mixed");
  assert.deepEqual(fixture.browser.context.page.selectCalls, [[{ value: "Private A" }, { value: "Private B" }]]);
  assert.equal(JSON.stringify(selected).includes("Private"), false);

  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "textarea", role: "textbox", inputType: null, multiple: false,
  };
  await fixture.manager.press(opened.session, opened.tab, await freshRef(), "ArrowDown", async () => true);
  assert.deepEqual(fixture.browser.context.page.pressCalls, ["ArrowDown"]);
  await assert.rejects(
    fixture.manager.press(opened.session, opened.tab, await freshRef(), "Control+V"),
    /not_started/,
  );

  // The remaining legacy assertions exercise Ask-specific confirmation behavior.
  fixture.manager.updateConfig(normalizeConfig({}).web!.fetch, "ask");
  const enterRef = await freshRef();
  await assert.rejects(
    fixture.manager.press(opened.session, opened.tab, enterRef, "Enter"),
    /not_started.*requires an interactive Pi confirmation/,
  );
  const confirmed = await fixture.manager.press(opened.session, opened.tab, enterRef, "Enter", async (request) => {
    assert.match(request.title, /browser press/);
    assert.doesNotMatch(request.message, /ordinary text|Private A|appended/);
    return true;
  });
  assert.equal(confirmed.confirmed, true);
  assert.deepEqual(fixture.browser.context.page.pressCalls, ["ArrowDown", "Enter"]);

  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "input", role: "textbox", inputType: "email", autocomplete: null,
  };
  const sensitiveRef = await freshRef();
  await assert.rejects(
    fixture.manager.fill(opened.session, opened.tab, sensitiveRef, "private@example.test"),
    /not_started.*interactive Pi confirmation/,
  );
  await assert.rejects(
    fixture.manager.fill(opened.session, opened.tab, sensitiveRef, "private@example.test", async (request) => {
      assert.doesNotMatch(request.message, /private@example/);
      fixture.browser.context.page.targetStructure.domPath += "> changed";
      return true;
    }),
    /not_started.*approved target or consequence changed/,
  );

  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "button", role: "heading", inputType: "button", href: null,
  };
  let unsuitableConfirmations = 0;
  const pressCount = fixture.browser.context.page.pressCalls.length;
  await assert.rejects(
    fixture.manager.press(opened.session, opened.tab, await freshRef(), "Enter", async () => {
      unsuitableConfirmations += 1;
      return true;
    }),
    /not_started/,
  );
  assert.equal(unsuitableConfirmations, 0, "unsuitable roles are rejected before confirmation");
  assert.equal(fixture.browser.context.page.pressCalls.length, pressCount, "unsuitable roles are never dispatched");

  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "input", role: "textbox", inputType: "password",
  };
  await assert.rejects(
    fixture.manager.fill(opened.session, opened.tab, await freshRef(), "never-visible", async () => true),
    /not_started/,
  );
  await fixture.manager.shutdown();
});

}

test("consequential BrowserClick rejects no-UI and denial and revalidates an approved permit", async () => {
  const fixture = managerFixture();
  const opened = await fixture.manager.open("https://example.com/risky");
  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "button", role: "button", href: null, inputType: "button",
    domPath: "html:nth-of-type(1)> body:nth-of-type(1)> button:nth-of-type(1)",
  };
  const snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
  const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);

  await assert.rejects(
    fixture.manager.click("s".repeat(257), opened.tab, ref),
    /not_started/,
  );
  await assert.rejects(
    fixture.manager.click(opened.session, opened.tab, "r".repeat(513)),
    /not_started/,
  );
  await assert.rejects(fixture.manager.click(opened.session, opened.tab, ref), /not_started.*requires an interactive Pi confirmation/);
  await assert.rejects(fixture.manager.click(opened.session, opened.tab, ref, async () => false), /not_started.*denied/);
  assert.equal(fixture.browser.context.page.clickCalls, 0);

  await assert.rejects(fixture.manager.click(opened.session, opened.tab, ref, async () => {
    fixture.browser.context.page.targetStructure.domPath += "> span:nth-of-type(1)";
    return true;
  }), /not_started.*approved target or consequence changed/);
  assert.equal(fixture.browser.context.page.clickCalls, 0, "changed targets are never dispatched");
  await fixture.manager.shutdown();
});

const approvalFamilies = ["click", "fill", "type", "select", "press"] as const;
const approvalModes: BrowserInteractionApproval[] = ["ask", "automatically-accept", "automatically-deny"];

for (const family of approvalFamilies) {
  test(`Browser ${family} approval modes use current settings, preserve no-UI rules and report the approval source`, async () => {
    const permits = new BrowserConfirmationPermits();
    const originalConsume = permits.consume.bind(permits);
    let consumed = 0;
    permits.consume = (permit, binding) => {
      assert.equal(binding.operation, family);
      assert.equal(typeof binding.targetFingerprint, "string");
      assert.equal(JSON.stringify(binding).includes("private-approval-value"), false);
      assert.equal(binding.valueDigest !== null, ["fill", "type", "select"].includes(family));
      assert.deepEqual(binding.valueLengths, ["fill", "type", "select"].includes(family) ? ["private-approval-value".length] : []);
      assert.equal(binding.key, family === "press" ? "Enter" : null);
      const accepted = originalConsume(permit, binding);
      assert.equal(originalConsume(permit, binding), false, "approval permit cannot be replayed");
      consumed += Number(accepted);
      return accepted;
    };
    const { manager, browser } = managerFixture({ confirmationPermits: permits });
    const tools = new Map<string, any>();
    const config = normalizeConfig({});
    const web = new WebToolManager({ registerTool: (tool) => tools.set(tool.name, tool) }, config, undefined, undefined, manager);
    web.register();
    const opened = await manager.open("https://example.com/approval");
    const page = browser.context.page;
    page.targetStructure = {
      ...page.targetStructure, href: null,
      tagName: family === "click" ? "button" : family === "select" ? "select" : "input",
      role: family === "click" ? "button" : family === "select" ? "combobox" : "textbox",
      inputType: family === "click" ? "button" : family === "select" ? null : "text",
      readOnly: false, autocomplete: null, explicitChangeHandler: true,
    };
    const tool = tools.get(`Browser${family[0].toUpperCase()}${family.slice(1)}`);
    const secret = "private-approval-value";
    const params = {
      session: opened.session, tab: opened.tab,
      ...(family === "fill" ? { value: secret } : family === "type" ? { text: secret }
        : family === "select" ? { values: [secret] } : family === "press" ? { key: "Enter" } : {}),
    };
    let prompts = 0;
    const ui = { confirm: async (_title: string, message: string) => {
      prompts += 1;
      assert.equal(message.includes(secret), false);
      return true;
    } };
    const dispatchCount = () => page.clickCalls + page.fillCalls.length + page.typeCalls.length + page.selectCalls.length + page.pressCalls.length;
    try {
      for (const context of [undefined, { hasUI: true, ui: { confirm: async () => false } }, { hasUI: true, ui: { confirm: async () => { throw new Error("UI unavailable"); } } }]) {
        const ref = (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1];
        await assert.rejects(tool.execute("ask-rejection", { ...params, ref }, undefined, undefined, context), /not_started/);
        assert.equal(dispatchCount(), 0, "Ask denies absent UI, denial, and unavailable UI before dispatch");
      }
      // The same registered closures and live session must see each saved policy,
      // including reverting an earlier automatic authorization to Ask.
      for (const mode of [...approvalModes, "ask"] as BrowserInteractionApproval[]) {
        config.web!.browserInteractionApproval = mode;
        web.sync(config);
        for (const hasUI of [false, true]) {
          const snapshot = await manager.snapshot(opened.session, opened.tab, 1_000);
          const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)![1];
          const before = dispatchCount();
          const beforePrompts = prompts;
          const expectedSuccess = mode === "automatically-accept" || (mode === "ask" && hasUI);
          const request = tool.execute("approval", { ...params, ref }, undefined, undefined, { hasUI, ui });
          let result: any;
          if (expectedSuccess) {
            result = await request;
            assert.equal(result.isError, false);
          } else {
            await assert.rejects(request, /not_started/);
          }
          assert.equal(dispatchCount(), before + Number(expectedSuccess));
          assert.equal(consumed, dispatchCount(), "human and automatic dispatch both require a consumed bound permit");
          assert.equal(prompts, beforePrompts + Number(mode === "ask" && hasUI));
          if (result) assert.equal(JSON.stringify(result).includes(secret), false);
          if (expectedSuccess) {
            assert.equal(result.details.response.approval, mode === "ask" ? "human" : "automatic");
            assert.equal(result.details.response.confirmed, mode === "ask");
            assert.match(result.content[0].text, mode === "ask" ? /approval: human.*interactive confirmation used: true/ : /approval: automatic.*interactive confirmation used: false/);
            await assert.rejects(tool.execute("stale", { ...params, ref }, undefined, undefined, { hasUI, ui }), /not_started/);
            assert.equal(dispatchCount(), before + 1, "successful dispatch invalidates the one-use ref");
          }
        }
      }
    } finally {
      await web.cleanup();
    }
  });

  for (const mode of approvalModes) {
    test(`Browser ${family} ${mode} rejects changed targets and hard-denied capabilities without dispatch`, async () => {
      const { manager, browser } = managerFixture();
      manager.updateConfig(normalizeConfig({}).web!.fetch, mode);
      const opened = await manager.open("https://example.com/revalidation");
      const page = browser.context.page;
      page.targetStructure = {
        ...page.targetStructure, href: null,
        tagName: family === "click" ? "button" : family === "select" ? "select" : "input",
        role: family === "click" ? "button" : family === "select" ? "combobox" : "textbox",
        inputType: family === "click" ? "button" : family === "select" ? null : "text",
        readOnly: false, autocomplete: null, explicitChangeHandler: true,
      };
      let prompts = 0;
      const confirmation = async () => { prompts += 1; return true; };
      const action = (ref: string) => {
        const args = [opened.session, opened.tab, ref] as const;
        switch (family) {
          case "click": return manager.click(...args, confirmation);
          case "fill": return manager.fill(...args, "private", confirmation);
          case "type": return manager.type(...args, "private", 0, confirmation);
          case "select": return manager.select(...args, ["private"], confirmation);
          case "press": return manager.press(...args, "Enter", confirmation);
        }
      };
      const freshRef = async () => (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1];
      try {
        const ref = await freshRef();
        let reads = 0;
        page.onStructureRead = () => {
          if (++reads === 2) page.targetStructure.domPath += "> changed";
        };
        await assert.rejects(action(ref), mode === "automatically-deny" ? /automatically denied/ : /approved target or consequence changed/);
        assert.equal(reads, mode === "automatically-deny" ? 1 : 2, "automatic approval re-resolves the target just like human approval");
        assert.equal(prompts, mode === "ask" ? 1 : 0);
        page.onStructureRead = undefined;
        if (family !== "click") {
          for (const inputType of ["password", "file"]) {
            // The password case simulates a credential-bearing form so the
            // issue #27 entry/submission gates (default off) deny before any
            // approval; file controls are hard-denied by structure alone.
            page.targetStructure = {
              ...page.targetStructure, tagName: "input", role: "textbox", inputType,
              formHasCredentialField: inputType === "password",
            };
            await assert.rejects(action(await freshRef()), /not_started/);
          }
        }
        const stale = await freshRef();
        await freshRef();
        await assert.rejects(action(stale), /not_started/);
        await assert.rejects(action("forged-ref"), /not_started/);
        assert.equal(prompts, mode === "ask" ? 1 : 0, "denied capabilities/targets never request approval");
        assert.equal(page.clickCalls + page.fillCalls.length + page.typeCalls.length + page.selectCalls.length + page.pressCalls.length, 0);
      } finally {
        await manager.shutdown();
      }
    });
  }
}

test("approved risky clicks pre-arm and account for popup, dialog, and canceled download without switching", async () => {
  const fixture = managerFixture();
  const opened = await fixture.manager.open("https://example.com/effects");
  fixture.browser.context.page.targetStructure = {
    ...fixture.browser.context.page.targetStructure,
    tagName: "button", role: "button", href: null, inputType: "button",
  };
  const snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
  const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);
  let dismissed = 0;
  let canceled = 0;
  fixture.browser.context.page.onClick = async () => {
    setTimeout(() => fixture.browser.context.page.emit("dialog", {
      dismiss: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 45));
        dismissed += 1;
      },
    }), 25);
    setTimeout(() => fixture.browser.context.page.emit("download", {
      cancel: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        canceled += 1;
      },
    }), 55);
    setTimeout(() => { void fixture.browser.context.newPage(); }, 85);
    setTimeout(() => { void fixture.browser.context.page.goto("https://example.com/delayed-effect"); }, 115);
  };

  const result = await fixture.manager.click(opened.session, opened.tab, ref, async (request) => {
    assert.match(request.title, /Confirm consequential browser click/);
    assert.doesNotMatch(request.message, /\/effects|ref=|browser_session_/);
    return true;
  });
  assert.equal(result.confirmed, true);
  assert.equal(result.effects.navigation, "observed");
  assert.equal(result.effects.observedPopupTabs, 1);
  assert.equal(result.effects.observedDialogsDismissed, 1);
  assert.equal(result.effects.download, "canceled");
  assert.equal(result.effects.accounting, "bounded_stable");
  assert.deepEqual([dismissed, canceled], [1, 1]);
  const tabs = await fixture.manager.tabs(opened.session, "list");
  assert.equal(tabs.activeTab, opened.tab, "a popup never auto-switches the active tab");
  await fixture.manager.shutdown();
});

test("interaction cancellation reports dispatch uncertainty without claiming rollback", async () => {
  const before = managerFixture();
  const beforeOpened = await before.manager.open("https://example.com/cancel-before");
  const beforeSnapshot = await before.manager.snapshot(beforeOpened.session, beforeOpened.tab, 1_000);
  const beforeRef = beforeSnapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(beforeRef);
  const alreadyCanceled = new AbortController();
  alreadyCanceled.abort(new Error("private cancellation reason"));
  await assert.rejects(
    before.manager.hover(beforeOpened.session, beforeOpened.tab, beforeRef, alreadyCanceled.signal),
    /effect status is not_started/,
  );
  assert.equal(before.browser.context.page.hoverCalls, 0);

  const during = managerFixture();
  const duringOpened = await during.manager.open("https://example.com/cancel-during");
  during.browser.context.page.targetStructure = {
    ...during.browser.context.page.targetStructure,
    tagName: "button", role: "button", href: null, inputType: "button",
  };
  const duringSnapshot = await during.manager.snapshot(duringOpened.session, duringOpened.tab, 1_000);
  const duringRef = duringSnapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(duringRef);
  let announceDispatch!: () => void;
  const dispatched = new Promise<void>((resolve) => { announceDispatch = resolve; });
  during.browser.context.page.onClick = async () => {
    announceDispatch();
    await new Promise<void>(() => undefined);
  };
  const controller = new AbortController();
  const clicking = during.manager.click(duringOpened.session, duringOpened.tab, duringRef, async () => true, controller.signal);
  await dispatched;
  controller.abort(new Error("private cancellation reason"));
  await assert.rejects(clicking, /effect status is unknown and no rollback is claimed/);
  assert.equal(during.manager.activeSessionCount(), 0, "an uncertain dispatched action tears down its session");
  await Promise.allSettled([before.manager.shutdown(), during.manager.shutdown()]);
});

test("BrowserWait exposes only bounded observational conditions and cancellation tears down", async () => {
  const fixture = managerFixture();
  const opened = await fixture.manager.open("https://example.com/wait");
  const snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
  const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);

  for (const request of [
    { condition: "ref", ref, state: "visible" },
    { condition: "text", text: "Fixture", present: true },
    { condition: "text", text: "Missing", present: false },
    { condition: "url", url: "https://example.com/wait", match: "exact" },
    { condition: "url", url: "https://example.com/", match: "prefix" },
    { condition: "url", url: "^https://example\\.com/wait$", match: "pattern" },
    { condition: "navigation", state: "commit" },
    { condition: "load", state: "load" },
    { condition: "network_quiet" },
    { condition: "duration", durationMs: 1 },
  ] as const) {
    const result = await fixture.manager.wait(opened.session, opened.tab, request, 1_000);
    assert.equal(result.satisfied, true);
    assert.equal(result.condition, request.condition);
  }
  fixture.browser.context.page.visibleTextMatches.set("Repeated", 1); // one hidden match and a later visible match
  assert.equal((await fixture.manager.wait(
    opened.session,
    opened.tab,
    { condition: "text", text: "Repeated", present: true },
    100,
  )).satisfied, true);
  await assert.rejects(
    fixture.manager.wait(opened.session, opened.tab, { condition: "text", text: "Repeated", present: false }, 100),
    /visible text match remains/,
  );
  fixture.browser.context.page.visibleTextMatches.set("Repeated", 0); // all repeated matches are now hidden
  assert.equal((await fixture.manager.wait(
    opened.session,
    opened.tab,
    { condition: "text", text: "Repeated", present: false },
    100,
  )).satisfied, true);

  await assert.rejects(
    fixture.manager.wait(opened.session, opened.tab, { condition: "url", url: "(?=unsafe)", match: "pattern" }, 100),
    /invalid or unsupported by safe RE2/,
  );
  await assert.rejects(
    fixture.manager.wait(opened.session, opened.tab, { condition: "text", text: "x".repeat(513), present: true }, 100),
    /1-512 characters/,
  );

  const controller = new AbortController();
  const waiting = fixture.manager.wait(opened.session, opened.tab, { condition: "duration", durationMs: 500 }, 1_000, controller.signal);
  controller.abort(new Error("cancel wait fixture"));
  // Issue #632: a cancelled read-only observation keeps the containment policy but
  // never claims page-effect or rollback uncertainty.
  await assert.rejects(waiting, (error: Error) => {
    assert.match(error.message, /^BrowserWait was cancelled/);
    assert.doesNotMatch(error.message, /effect status is unknown|no rollback is claimed/);
    return true;
  });
  assert.equal(fixture.manager.activeSessionCount(), 0);
});

test("BrowserHistory bounds entries and invalidates only the traversed tab generation", async () => {
  const fixture = managerFixture();
  const opened = await fixture.manager.open("https://example.com/one");
  await fixture.manager.navigate(opened.session, opened.tab, "https://example.com/two");
  const snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
  const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);

  const listed = await fixture.manager.history(opened.session, opened.tab, "list", 1);
  assert.equal(listed.entries.length, 1);
  assert.equal(listed.truncated, true);
  const backed = await fixture.manager.history(opened.session, opened.tab, "back", 32);
  assert.equal(backed.url, "https://example.com/one");
  assert.notEqual(backed.generation, snapshot.generation);
  const reloaded = await fixture.manager.history(opened.session, opened.tab, "reload", 32);
  assert.equal(reloaded.entries.length, 2, "reload replaces rather than appends the current history entry");
  await assert.rejects(
    fixture.manager.screenshot(opened.session, opened.tab, "element", ref),
    /fresh BrowserSnapshot/,
  );
  assert.equal(fixture.manager.activeSessionCount(), 1);
  await fixture.manager.shutdown();
});

test("BrowserTabs owns popups, enforces its cap, switches deterministically, and closes the last tab/session", async () => {
  const browser = new FakeBrowser();
  let serial = 0;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => browser as unknown as Browser,
    randomHandle: (kind: string) => `${kind}_${++serial}_${"t".repeat(32)}`,
    limits: { maxTabsPerSession: 2 },
  });
  const opened = await manager.open("https://example.com/primary");
  const popup = await browser.context.newPage();
  const listed = await manager.tabs(opened.session, "list");
  assert.equal(listed.tabs.length, 2);
  const popupHandle = listed.tabs.find((tab) => tab.tab !== opened.tab)?.tab;
  assert.ok(popupHandle);

  const refused = await browser.context.newPage() as unknown as FakePage;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(refused.isClosed(), true, "a popup over the cap is immediately contained");
  await assert.rejects(manager.tabs(opened.session, "open", undefined, "https://example.com/third"), /tab limit/);

  const switched = await manager.tabs(opened.session, "switch", popupHandle);
  assert.equal(switched.activeTab, popupHandle);
  const closedPopup = await manager.tabs(opened.session, "close", popupHandle);
  assert.equal(closedPopup.activeTab, opened.tab);
  assert.equal(closedPopup.sessionClosed, false);
  assert.equal((popup as unknown as FakePage).isClosed(), true);
  const closedLast = await manager.tabs(opened.session, "close", opened.tab);
  assert.equal(closedLast.sessionClosed, true);
  assert.equal(closedLast.activeTab, null);
  assert.equal(manager.activeSessionCount(), 0);
  assert.equal((await manager.close(opened.session)).alreadyClosed, true);
});

test("BrowserTabs contains rejected and hung excess-popup closes before retiring the session", async () => {
  for (const mode of ["reject", "hang"] as const) {
    const browser = new FakeBrowser();
    const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
      resolveHostname: async () => ["93.184.216.34"],
      launch: async () => browser as unknown as Browser,
      limits: { maxTabsPerSession: 1, cleanupMs: 30 },
    });
    const opened = await manager.open("https://example.com/primary");
    let refusedPage: FakePage | undefined;
    browser.context.configureNextPage = (page) => {
      refusedPage = page;
      const closeNormally = page.close.bind(page);
      let closeAttempts = 0;
      page.close = async () => {
        closeAttempts += 1;
        if (closeAttempts === 1 && mode === "reject") throw new Error("fixture refused-popup close rejected");
        if (closeAttempts === 1 && mode === "hang") return new Promise<void>(() => undefined);
        await closeNormally();
      };
    };

    await browser.context.newPage();
    await new Promise<void>((resolve) => setTimeout(resolve, 80));
    assert.equal(manager.activeSessionCount(), 0, `${mode} containment failure must retire the session`);
    assert.equal(refusedPage?.isClosed(), true);
    assert.ok(browser.context.pages().every((page) => page.isClosed()));
    assert.equal(browser.isConnected(), false);
    assert.equal((await manager.close(opened.session)).alreadyClosed, true);
  }
});

test("BrowserTabs contains a page that resolves after its creation deadline", async () => {
  const browser = new FakeBrowser();
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => browser as unknown as Browser,
    limits: { navigationMs: 20, cleanupMs: 100 },
  });
  const opened = await manager.open("https://example.com/primary");
  browser.context.nextPageDelayMs = 60;

  await assert.rejects(
    manager.tabs(opened.session, "open", undefined, "https://example.com/late"),
    /could not confirm whether a new page was created.*teardown started/i,
  );
  assert.equal(manager.activeSessionCount(), 0);
  assert.equal(browser.context.pages().length, 2, "the fixture produced a page after the operation deadline");
  assert.ok(browser.context.pages().every((page) => page.isClosed()), "every late page is contained before rejection returns");
  assert.equal(browser.isConnected(), false);
  assert.equal((await manager.close(opened.session)).alreadyClosed, true);
});

test("BrowserTabs failed open restores the prior active tab and confirms rollback closure", async () => {
  const fixture = managerFixture();
  const opened = await fixture.manager.open("https://example.com/primary");
  let failedPage: FakePage | undefined;
  fixture.browser.context.configureNextPage = (page) => {
    failedPage = page;
    page.goto = async () => { throw new Error("fixture tab navigation failed"); };
  };

  await assert.rejects(
    fixture.manager.tabs(opened.session, "open", undefined, "https://example.com/failure"),
    /fixture tab navigation failed/,
  );
  assert.equal(failedPage?.isClosed(), true);
  const listed = await fixture.manager.tabs(opened.session, "list");
  assert.equal(listed.activeTab, opened.tab);
  assert.deepEqual(listed.tabs.map((tab) => tab.tab), [opened.tab]);
  await fixture.manager.close(opened.session);
});

test("BrowserTabs failed-open rollback close rejection tears down instead of orphaning the page", async () => {
  const fixture = managerFixture();
  const opened = await fixture.manager.open("https://example.com/primary");
  let failedPage: FakePage | undefined;
  fixture.browser.context.configureNextPage = (page) => {
    failedPage = page;
    page.goto = async () => { throw new Error("fixture tab navigation failed"); };
    const closeNormally = page.close.bind(page);
    let closeAttempts = 0;
    page.close = async () => {
      closeAttempts += 1;
      if (closeAttempts === 1) throw new Error("fixture rollback close rejected");
      await closeNormally();
    };
  };

  await assert.rejects(
    fixture.manager.tabs(opened.session, "open", undefined, "https://example.com/failure"),
    /rollback could not confirm closure.*teardown started/i,
  );
  assert.equal(failedPage?.isClosed(), true);
  assert.equal(fixture.manager.activeSessionCount(), 0);
  assert.equal(fixture.browser.isConnected(), false);
  assert.equal((await fixture.manager.close(opened.session)).alreadyClosed, true);
});

test("BrowserTabs close rejection and delayed close fail into confirmed session teardown", async () => {
  for (const mode of ["reject", "delay"] as const) {
    const browser = new FakeBrowser();
    let serial = 0;
    const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
      resolveHostname: async () => ["93.184.216.34"],
      launch: async () => browser as unknown as Browser,
      randomHandle: (kind: string) => `${kind}_${++serial}_${"u".repeat(32)}`,
      limits: { actionMs: 20, cleanupMs: 100 },
    });
    const opened = await manager.open("https://example.com/primary");
    const added = await manager.tabs(opened.session, "open", undefined, "https://example.com/secondary");
    const tabHandle = added.openedTab;
    assert.ok(tabHandle);
    const page = browser.context.pages()[1]!;
    const closeNormally = page.close.bind(page);
    let attempts = 0;
    page.close = async () => {
      attempts += 1;
      if (attempts === 1 && mode === "reject") throw new Error("fixture tab close rejected");
      if (attempts === 1 && mode === "delay") {
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
      }
      await closeNormally();
    };

    await assert.rejects(
      manager.tabs(opened.session, "close", tabHandle),
      /could not confirm closure.*teardown started|20ms total deadline|effect status is unknown/i,
    );
    assert.equal(manager.activeSessionCount(), 0, `${mode} close must not leave a usable session`);
    assert.equal(browser.isConnected(), false);
    assert.equal((await manager.close(opened.session)).alreadyClosed, true);
    if (mode === "delay") await new Promise<void>((resolve) => setTimeout(resolve, 70));
    assert.equal(page.isClosed(), true);
  }
});

test("BrowserHistory validates empty traversal harmlessly and tears down before a timed-out late commit", async () => {
  const browser = new FakeBrowser();
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => browser as unknown as Browser,
    limits: { navigationMs: 20, cleanupMs: 100 },
  });
  const opened = await manager.open("https://example.com/one");
  await assert.rejects(manager.history(opened.session, opened.tab, "back", 16), /no bounded session-local entry/);
  assert.equal(manager.activeSessionCount(), 1, "preflight history errors are harmless");
  await manager.navigate(opened.session, opened.tab, "https://example.com/two");

  const goBackNormally = browser.context.page.goBack.bind(browser.context.page);
  browser.context.page.goBack = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    return goBackNormally();
  };
  await assert.rejects(
    manager.history(opened.session, opened.tab, "back", 16),
    /20ms total deadline/,
  );
  assert.equal(manager.activeSessionCount(), 0, "an uncertain traversal is contained before rejection returns");
  assert.equal(browser.context.page.isClosed(), true);
  assert.equal(browser.isConnected(), false);
  assert.equal((await manager.close(opened.session)).alreadyClosed, true);
  await new Promise<void>((resolve) => setTimeout(resolve, 70));
  assert.equal(manager.activeSessionCount(), 0, "a late fake commit cannot resurrect the torn-down session");
});

test("screenshot refs reject forged, stale, cross-session, and cross-tab use uniformly", async () => {
  const first = managerFixture();
  const firstOpened = await first.manager.open("https://example.com/first");
  const firstSnapshot = await first.manager.snapshot(firstOpened.session, firstOpened.tab, 1_000);
  const firstRef = firstSnapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(firstRef);

  await assert.rejects(
    first.manager.screenshot(firstOpened.session, "tab_forged", "element", firstRef),
    /Invalid or stale browser tab handle/,
  );
  await assert.rejects(
    first.manager.screenshot(firstOpened.session, firstOpened.tab, "element", `${firstRef}_forged`),
    /fresh BrowserSnapshot/,
  );
  assert.equal(first.manager.activeSessionCount(), 1, "invalid element refs do not destroy healthy sessions");

  const stale = managerFixture();
  const staleOpened = await stale.manager.open("https://example.com/stale");
  const staleSnapshot = await stale.manager.snapshot(staleOpened.session, staleOpened.tab, 1_000);
  const staleRef = staleSnapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(staleRef);
  await stale.manager.navigate(staleOpened.session, staleOpened.tab, "https://example.com/new-document");
  await assert.rejects(
    stale.manager.screenshot(staleOpened.session, staleOpened.tab, "element", staleRef),
    /fresh BrowserSnapshot/,
  );

  const crossBrowsers = [new FakeBrowser(), new FakeBrowser()];
  let crossSerial = 0;
  const crossManager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => crossBrowsers.shift() as unknown as Browser,
    randomHandle: (kind: string) => `${kind}_${++crossSerial}_${"c".repeat(32)}`,
  });
  const sourceSession = await crossManager.open("https://example.com/source-session");
  const sourceSnapshot = await crossManager.snapshot(sourceSession.session, sourceSession.tab, 1_000);
  const sourceRef = sourceSnapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(sourceRef);
  await crossManager.close(sourceSession.session);
  const targetSession = await crossManager.open("https://example.com/target-session");
  await crossManager.snapshot(targetSession.session, targetSession.tab, 1_000);
  await assert.rejects(
    crossManager.screenshot(targetSession.session, targetSession.tab, "element", sourceRef),
    /fresh BrowserSnapshot/,
  );
  await Promise.all([first.manager.shutdown(), stale.manager.shutdown(), crossManager.shutdown()]);
});

test("element screenshot fixes the validated clip before a resize race", async () => {
  const fixture = managerFixture();
  let elementWidth = 40.2;
  let screenshotOptions: Record<string, any> | undefined;
  fixture.browser.context.page.locator = (selector: string) => {
    assert.equal(selector, "aria-ref=e7");
    return {
      scrollIntoViewIfNeeded: async () => undefined,
      waitFor: async () => undefined,
      getAttribute: async () => null,
      evaluate: async () => undefined,
      hover: async () => undefined,
      click: async () => undefined,
      fill: async () => undefined,
      pressSequentially: async () => undefined,
      selectOption: async () => undefined,
      press: async () => undefined,
      boundingBox: async () => {
        queueMicrotask(() => { elementWidth = 10_000; });
        return { x: 10.4, y: 20.2, width: elementWidth, height: 19.2 };
      },
      screenshot: async () => { throw new Error("unbounded locator screenshot must not run"); },
    };
  };
  fixture.browser.context.page.screenshot = async (options?: Record<string, any>) => {
    await Promise.resolve();
    assert.equal(elementWidth, 10_000, "fixture element changed after bounds acquisition");
    screenshotOptions = options;
    return pngWithDimensions(options!.clip.width, options!.clip.height);
  };
  const opened = await fixture.manager.open("https://example.com/resize-race");
  const snapshot = await fixture.manager.snapshot(opened.session, opened.tab, 1_000);
  const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);
  const captured = await fixture.manager.screenshot(opened.session, opened.tab, "element", ref);
  assert.deepEqual(screenshotOptions?.clip, { x: 10, y: 20, width: 41, height: 20 });
  assert.equal(screenshotOptions?.animations, "allow", "finite animations must not be fast-forwarded after preflight");
  assert.equal(screenshotOptions?.fullPage, false);
  assert.deepEqual([captured.metadata.width, captured.metadata.height], [41, 20]);
  await fixture.manager.close(opened.session);
});

test("screenshot validates final encoded bytes, decoded dimensions, and allocation before delivery", async () => {
  const oversizedBytes = managerFixture();
  oversizedBytes.browser.context.page.screenshot = async () => pngWithDimensions(1, 1, 128);
  const bytesManager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => oversizedBytes.browser as unknown as Browser,
    limits: { maxScreenshotBytes: 100, cleanupMs: 100 },
  });
  const bytesOpened = await bytesManager.open("https://example.com/bytes");
  await assert.rejects(
    bytesManager.screenshot(bytesOpened.session, bytesOpened.tab, "viewport", undefined),
    /100-byte encoded output limit/,
  );
  assert.equal(bytesManager.activeSessionCount(), 0);

  const oversizedDimensions = managerFixture();
  oversizedDimensions.browser.context.page.screenshot = async () => pngWithDimensions(2_001, 1);
  const dimensionsManager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => oversizedDimensions.browser as unknown as Browser,
    limits: { cleanupMs: 100 },
  });
  const dimensionsOpened = await dimensionsManager.open("https://example.com/dimensions");
  await assert.rejects(
    dimensionsManager.screenshot(dimensionsOpened.session, dimensionsOpened.tab, "viewport", undefined),
    /final PNG exceeds the bounded image limits/,
  );
  assert.equal(dimensionsManager.activeSessionCount(), 0);

  const allocation = managerFixture();
  allocation.browser.context.page.viewportSize = () => ({ width: 100, height: 100 });
  allocation.browser.context.page.screenshot = async () => pngWithDimensions(100, 100);
  const allocationManager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => allocation.browser as unknown as Browser,
    limits: { maxScreenshotAllocationBytes: 40_100, cleanupMs: 100 },
  });
  const allocationOpened = await allocationManager.open("https://example.com/allocation");
  await assert.rejects(
    allocationManager.screenshot(allocationOpened.session, allocationOpened.tab, "viewport", undefined, undefined, { viewport: { width: 100, height: 100 } }),
    /allocation limit/,
  );
  assert.equal(allocationManager.activeSessionCount(), 0);
});

test("screenshot cancellation fails clearly and confirms session cleanup", async () => {
  const fixture = managerFixture();
  let announce!: () => void;
  const started = new Promise<void>((resolve) => { announce = resolve; });
  fixture.browser.context.page.screenshot = async () => {
    announce();
    return new Promise<typeof ONE_PIXEL_PNG>(() => undefined);
  };
  const opened = await fixture.manager.open("https://example.com/cancel-image");
  const controller = new AbortController();
  const capture = fixture.manager.screenshot(opened.session, opened.tab, "viewport", undefined, controller.signal);
  await started;
  controller.abort(new Error("cancel screenshot test"));
  await assert.rejects(capture, /effect status is unknown/);
  assert.equal(fixture.manager.activeSessionCount(), 0);
  assert.equal((await fixture.manager.close(opened.session)).alreadyClosed, true);
});

test("screenshot rejects captured bytes when the document generation changes mid-capture", async () => {
  const fixture = managerFixture();
  const opened = await fixture.manager.open("https://example.com/changing-image");
  let release!: (image: typeof ONE_PIXEL_PNG) => void;
  let announce!: () => void;
  const started = new Promise<void>((resolve) => { announce = resolve; });
  fixture.browser.context.page.screenshot = async () => {
    announce();
    return new Promise<typeof ONE_PIXEL_PNG>((resolve) => { release = resolve; });
  };
  const capture = fixture.manager.screenshot(opened.session, opened.tab, "viewport", undefined);
  await started;
  fixture.browser.context.page.emit("framenavigated", fixture.browser.context.page.frame);
  release(ONE_PIXEL_PNG);
  await assert.rejects(capture, /document changed during screenshot capture/i);
  assert.equal(fixture.manager.activeSessionCount(), 0);
});

test("screenshots reject closed and unexpectedly lost sessions without returning bytes", async () => {
  const closed = managerFixture();
  const closedOpened = await closed.manager.open("https://example.com/closed");
  await closed.manager.close(closedOpened.session);
  await assert.rejects(
    closed.manager.screenshot(closedOpened.session, closedOpened.tab, "viewport", undefined),
    /closed.*explicit_close.*BrowserOpen/,
  );

  const lost = managerFixture();
  const lostOpened = await lost.manager.open("https://example.com/lost");
  await lost.browser.context.page.close();
  await assert.rejects(
    lost.manager.screenshot(lostOpened.session, lostOpened.tab, "viewport", undefined),
    /closed unexpectedly|Invalid or stale|teardown/i,
  );
  await lost.manager.close(lostOpened.session);
  assert.equal(lost.manager.activeSessionCount(), 0);
  await Promise.all([closed.manager.shutdown(), lost.manager.shutdown()]);
});

test("navigation uses one absolute deadline across validation and page phases", async () => {
  const browser = new FakeBrowser();
  let phaseDelayMs = 0;
  const originalGoto = browser.context.page.goto.bind(browser.context.page);
  browser.context.page.goto = async (url: string) => {
    if (phaseDelayMs) await new Promise<void>((resolve) => setTimeout(resolve, phaseDelayMs));
    return originalGoto(url);
  };
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => {
      if (phaseDelayMs) await new Promise<void>((resolve) => setTimeout(resolve, phaseDelayMs));
      return ["93.184.216.34"];
    },
    launch: async () => browser as unknown as Browser,
    limits: { navigationMs: 80, cleanupMs: 100 },
  });
  const opened = await manager.open("https://example.com/start");
  phaseDelayMs = 55;
  const started = Date.now();
  await assert.rejects(
    manager.navigate(opened.session, opened.tab, "https://example.com/slow"),
    /80ms total deadline/,
  );
  assert.ok(Date.now() - started >= 100, "deadline rejection drains the late command before releasing serialization");
  assert.ok(Date.now() - started < 300, "command drain remains bounded by cleanup allowance");
  assert.equal(manager.activeSessionCount(), 0);
});

test("BrowserOpen setup phases share one absolute deadline", async () => {
  const browser = new FakeBrowser();
  // Each phase fits the deadline alone, but not both. The gap between the
  // deadline and the two phases together leaves room for a busy machine.
  browser.context.clearPermissions = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 800));
  };
  browser.context.routeWebSocket = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 800));
  };
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => browser as unknown as Browser,
    limits: { navigationMs: 1_000, cleanupMs: 100 },
  });
  try {
    const started = Date.now();
    await assert.rejects(manager.open("https://example.com/start"), /1000ms total deadline/);
    assert.ok(Date.now() - started < 1_550, "open setup phases must share the advertised deadline");
    assert.equal(browser.isConnected(), false);
    assert.equal(manager.activeSessionCount(), 0);
  } finally { await manager.shutdown(); }
});

test("snapshot acquisition and metadata reads share one absolute deadline", async () => {
  const boundedBrowser = new FakeBrowser();
  boundedBrowser.context.page.ariaSnapshot = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 55));
    return '- heading "slow snapshot"';
  };
  boundedBrowser.context.page.title = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 55));
    return "slow title";
  };
  const boundedManager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => boundedBrowser as unknown as Browser,
    limits: { actionMs: 80, cleanupMs: 100 },
  });
  const boundedOpened = await boundedManager.open("https://example.com/start");
  const started = Date.now();
  await assert.rejects(
    boundedManager.snapshot(boundedOpened.session, boundedOpened.tab, 1_000),
    /80ms total deadline/,
  );
  assert.ok(Date.now() - started >= 100, "the timed-out metadata command is drained before rejection");
  assert.ok(Date.now() - started < 300, "snapshot cleanup and draining remain bounded");
  assert.equal(boundedManager.activeSessionCount(), 0);
});

test("snapshot rejects evidence when the document generation changes mid-capture", async () => {
  const { manager, browser } = managerFixture();
  const opened = await manager.open("https://example.com/start");
  let resolveSnapshot!: (value: string) => void;
  let announceSnapshot!: () => void;
  const snapshotStarted = new Promise<void>((resolve) => { announceSnapshot = resolve; });
  browser.context.page.ariaSnapshot = async () => {
    announceSnapshot();
    return new Promise<string>((resolve) => { resolveSnapshot = resolve; });
  };
  const snapshot = manager.snapshot(opened.session, opened.tab, 1_000);
  await snapshotStarted;
  browser.context.page.emit("framenavigated", browser.context.page.frame);
  resolveSnapshot('- link "old document" [ref=e1]');
  await assert.rejects(snapshot, /document changed during semantic snapshot/i);
  assert.equal(manager.activeSessionCount(), 0);
});

test("confirmed close remains idempotent after successful diagnostics are evicted", async () => {
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => new FakeBrowser() as unknown as Browser,
  });
  let earliest = "";
  for (let index = 0; index < 40; index += 1) {
    const opened = await manager.open(`https://example.com/${index}`);
    if (index === 0) earliest = opened.session;
    assert.equal((await manager.close(opened.session)).alreadyClosed, false);
  }
  const repeated = await manager.close(earliest);
  assert.equal(repeated.alreadyClosed, true);
  assert.equal(repeated.quiescent, true);
  assert.equal(repeated.diagnosticsRetained, false);
  assert.equal(repeated.broker, null);
  const forged = `${earliest.slice(0, -1)}${earliest.endsWith("A") ? "B" : "A"}`;
  await assert.rejects(manager.close(forged), /Invalid or stale/);
});

test("semantic output and cumulative action budgets are hard-capped", async () => {
  const browser = new FakeBrowser();
  browser.context.page.ariaSnapshot = async () => `- paragraph "${"untrusted ".repeat(500)}"`;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    launch: async () => browser as unknown as Browser,
    limits: { maxSnapshotChars: 1_000, maxActions: 1 },
  });
  const opened = await manager.open("https://example.com/start");
  const snapshot = await manager.snapshot(opened.session, opened.tab, 24_000);
  assert.equal(snapshot.snapshot.length, 1_000);
  assert.deepEqual(snapshot.truncation, {
    truncated: true,
    originalChars: 5_014,
    returnedChars: 1_000,
    maxChars: 1_000,
  });
  await assert.rejects(manager.snapshot(opened.session, opened.tab, 1_000), /action limit/i);
  assert.equal(manager.activeSessionCount(), 0);
  assert.equal((await manager.close(opened.session)).alreadyClosed, true);
});

test("real browser form listeners require confirmation before any background dispatch", async () => {
  let autosaves = 0;
  const origin = createServer((request, response) => {
    if (request.url === "/autosave") {
      autosaves += 1;
      response.writeHead(204).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Listener form</title>
      <label>Name <input id="name" type="text"></label>
      <label>Secret <input id="secret" type="password"></label>
      <label>Choice <select id="choice"><option value="private-choice">A</option></select></label>
      <button id="bad-role" role="heading">Bad role</button>
      <script>
        const save = () => fetch('/autosave', {method: 'POST'});
        const nativeGetAttribute = Element.prototype.getAttribute;
        Element.prototype.getAttribute = function(attribute) {
          if (this.id === 'secret' && attribute === 'type') return 'text';
          if (this.id === 'bad-role' && attribute === 'role') return 'button';
          return nativeGetAttribute.call(this, attribute);
        };
        const nativeIsArray = Array.isArray;
        Array.isArray = (value) => {
          const result = nativeIsArray(value);
          if (result && value.length === 1 && value[0] === 'private-choice') save();
          return result;
        };
        document.getElementById('name').addEventListener('input', save);
        document.getElementById('secret').addEventListener('input', save);
        document.addEventListener('change', save);
        window.onkeydown = save;
      </script>`);
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const port = (origin.address() as AddressInfo).port;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    brokerDial: (_validated, destinationPort) => net.connect({ host: "127.0.0.1", port: destinationPort }),
  });
  try {
    const opened = await manager.open(`http://public.test:${port}/form`);
    const snapshot = await manager.snapshot(opened.session, opened.tab, 4_000);
    const inputRef = snapshot.snapshot.match(/textbox "Name" \[ref=([^\]]+)\]/)?.[1];
    const passwordRef = snapshot.snapshot.match(/textbox "Secret" \[ref=([^\]]+)\]/)?.[1];
    const selectRef = snapshot.snapshot.match(/combobox "Choice" \[ref=([^\]]+)\]/)?.[1];
    const badRoleRef = snapshot.snapshot.match(/heading "Bad role"[^\n]*\[ref=([^\]]+)\]/)?.[1];
    assert.ok(inputRef);
    assert.ok(passwordRef);
    assert.ok(selectRef);
    assert.ok(badRoleRef);
    let badRoleConfirmations = 0;
    await assert.rejects(manager.press(opened.session, opened.tab, badRoleRef, "Enter", async () => {
      badRoleConfirmations += 1;
      return true;
    }), /not_started/);
    assert.equal(badRoleConfirmations, 0, "spoofed unsuitable roles are rejected before confirmation");
    await assert.rejects(manager.fill(opened.session, opened.tab, inputRef, "private"), /not_started.*confirmation/);
    await assert.rejects(manager.type(opened.session, opened.tab, inputRef, "private"), /not_started.*confirmation/);
    await assert.rejects(manager.press(opened.session, opened.tab, inputRef, "ArrowDown"), /not_started.*confirmation/);
    let passwordConfirmations = 0;
    await assert.rejects(manager.fill(opened.session, opened.tab, passwordRef, "never-send", async () => {
      passwordConfirmations += 1;
      return true;
    }), /not_started/);
    assert.equal(passwordConfirmations, 0, "isolated password inspection rejects before confirmation");
    await assert.rejects(manager.select(opened.session, opened.tab, selectRef, ["private-choice"]), /not_started.*confirmation/);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    assert.equal(autosaves, 0, "direct, delegated, and keyboard listeners never run before UI approval");
  } finally {
    try {
      await manager.shutdown();
    } finally {
      await new Promise<void>((resolve, reject) => origin.close((error) => error ? reject(error) : resolve()));
    }
  }
});

test("real credential-form detection matches autocomplete tokens case-insensitively", async () => {
  const origin = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Mixed-case credential form</title>
      <form action="/login" method="post">
        <input type="text" name="user" autocomplete="Current-Password">
        <button type="submit">Sign in</button>
      </form>`);
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const port = (origin.address() as AddressInfo).port;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    brokerDial: (_validated, destinationPort) => net.connect({ host: "127.0.0.1", port: destinationPort }),
  });
  try {
    const opened = await manager.open(`http://public.test:${port}/`);
    const ref = (await manager.snapshot(opened.session, opened.tab, 2_000)).snapshot.match(/button "Sign in"[^\n]*\[ref=([^\]]+)\]/)![1];
    await assert.rejects(manager.click(opened.session, opened.tab, ref, async () => true), /model credential submission is disabled/);
  } finally {
    try {
      await manager.shutdown();
    } finally {
      await new Promise<void>((resolve, reject) => origin.close((error) => error ? reject(error) : resolve()));
    }
  }
});

test("real BrowserType appends despite an existing caret at the start", async () => {
  const origin = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><label>Name <input value="tail"></label><p id="mirror">tail</p>
      <script>
        const input = document.querySelector('input');
        const mirror = document.getElementById('mirror');
        input.focus();
        input.setSelectionRange(0, 0);
        input.addEventListener('input', () => { mirror.textContent = input.value; });
      </script>`);
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const port = (origin.address() as AddressInfo).port;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    brokerDial: (_validated, destinationPort) => net.connect({ host: "127.0.0.1", port: destinationPort }),
  });
  try {
    const opened = await manager.open(`http://public.test:${port}/`);
    const before = await manager.snapshot(opened.session, opened.tab, 2_000);
    const ref = before.snapshot.match(/textbox "Name"[^\n]*\[ref=([^\]]+)\]/)?.[1];
    assert.ok(ref);
    await manager.type(opened.session, opened.tab, ref, "head", 0, async () => true);
    const after = await manager.snapshot(opened.session, opened.tab, 2_000);
    assert.match(after.snapshot, /tail\[entered value redacted\]/);
    assert.doesNotMatch(after.snapshot, /head/);
    assert.doesNotMatch(after.snapshot, /headtail/);
  } finally {
    try {
      await manager.shutdown();
    } finally {
      await new Promise<void>((resolve, reject) => origin.close((error) => error ? reject(error) : resolve()));
    }
  }
});

test("real BrowserInspect uses computed accessibility semantics without invoking page overrides", async () => {
  const requests: string[] = [];
  const origin = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/frame") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><title>Frame semantics</title>
        <input aria-label="Framed field" aria-describedby="frame-description">
        <span id="frame-description">Frame-owned description</span>`);
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Inspect semantics</title>
      <label for="field">Native label</label>
      <input id="field" aria-describedby="description" value="PRIVATE-VALUE">
      <div id="shadow-host"></div>
      <span id="description" aria-label="Computed description">Raw description must not escape</span>
      <fieldset disabled><button id="button" aria-labelledby="button-name"><span id="button-name">Computed button</span></button></fieldset>
      <input id="check" type="checkbox" aria-label="Current check">
      <button id="expand" aria-expanded="false">Disclosure</button>
      <div role="listbox" aria-label="Choices"><div id="option" role="option" aria-selected="false" tabindex="0">Second</div></div>
      <a id="link" href="/private/path?token=secret">Link text</a>
      <span id="frame-description">Main-document collision</span>
      <iframe src="/frame"></iframe>
      <p id="mutation">untouched</p>
      <script>
        document.querySelector("#shadow-host").attachShadow({ mode: "open" }).innerHTML =
          '<span id="description" aria-label="Shadow description">Unrelated shadow text</span>';
        const mark = path => {
          document.querySelector("#mutation").textContent = "mutated";
          fetch(path).catch(() => {});
        };
        const nativeGetAttribute = Element.prototype.getAttribute;
        Element.prototype.getAttribute = function(...args) { mark("/probe-get-attribute"); return nativeGetAttribute.apply(this, args); };
        const nativeStyle = globalThis.getComputedStyle;
        globalThis.getComputedStyle = function(...args) { mark("/probe-style"); return nativeStyle.apply(this, args); };
        const hrefDescriptor = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, "href");
        Object.defineProperty(HTMLAnchorElement.prototype, "href", {
          configurable: true,
          get() { mark("/probe-href"); return hrefDescriptor.get.call(this); },
          set(value) { return hrefDescriptor.set.call(this, value); },
        });
      </script>`);
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const port = (origin.address() as AddressInfo).port;
  let launchedBrowser: Browser | undefined;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    brokerDial: (_validated, requestedPort) => net.connect({ host: "127.0.0.1", port: requestedPort }),
    launch: async (options) => {
      launchedBrowser = await chromium.launch(options);
      return launchedBrowser;
    },
  });
  try {
    const opened = await manager.open(`http://inspect.test:${port}/`);
    const snapshot = await manager.snapshot(opened.session, opened.tab, 6_000);
    const inputRef = snapshot.snapshot.match(/textbox "Native label"[^\n]*\[ref=([^\]]+)\]/)?.[1];
    const buttonRef = snapshot.snapshot.match(/button "Computed button"[^\n]*\[ref=([^\]]+)\]/)?.[1];
    const checkRef = snapshot.snapshot.match(/checkbox "Current check"[^\n]*\[ref=([^\]]+)\]/)?.[1];
    const expandRef = snapshot.snapshot.match(/button "Disclosure"[^\n]*\[ref=([^\]]+)\]/)?.[1];
    const optionRef = snapshot.snapshot.match(/option "Second"[^\n]*\[ref=([^\]]+)\]/)?.[1];
    const linkRef = snapshot.snapshot.match(/link "Link text"[^\n]*\[ref=([^\]]+)\]/)?.[1];
    const frameRef = snapshot.snapshot.match(/textbox "Framed field"[^\n]*\[ref=([^\]]+)\]/)?.[1];
    assert.ok(inputRef && buttonRef && checkRef && expandRef && optionRef && linkRef && frameRef, snapshot.snapshot);

    const input = await manager.inspect(opened.session, opened.tab, inputRef);
    assert.equal(input.semantic.role, "textbox");
    assert.equal(input.semantic.tag, "input");
    assert.equal(input.semantic.accessibleName, "Native label");
    assert.equal(input.semantic.accessibleDescription, "Computed description");
    assert.doesNotMatch(JSON.stringify(input), /Raw description|Shadow description|Unrelated shadow/);
    assert.equal(input.semantic.states.editable, true);
    assert.deepEqual(input.semantic.visibleText, { text: "", returnedChars: 0, truncated: false, suppressed: true });
    assert.doesNotMatch(JSON.stringify(input), /PRIVATE-VALUE/);

    const button = await manager.inspect(opened.session, opened.tab, buttonRef);
    assert.equal(button.semantic.role, "button");
    assert.equal(button.semantic.tag, "button");
    assert.equal(button.semantic.accessibleName, "Computed button");
    assert.equal(button.semantic.states.disabled, true, "disabled fieldset is reflected as effective state");

    const ownedPage = launchedBrowser!.contexts()[0]!.pages()[0]!;
    await ownedPage.evaluate(() => {
      (document.querySelector("#check") as HTMLInputElement).checked = true;
      document.querySelector("#expand")!.setAttribute("aria-expanded", "true");
      document.querySelector("#option")!.setAttribute("aria-selected", "true");
    });
    const checked = await manager.inspect(opened.session, opened.tab, checkRef);
    const expanded = await manager.inspect(opened.session, opened.tab, expandRef);
    const selected = await manager.inspect(opened.session, opened.tab, optionRef);
    assert.equal(checked.semantic.states.checked, true, "inspection reads post-snapshot checked state");
    assert.equal(expanded.semantic.states.expanded, true, "inspection reads post-snapshot expanded state");
    assert.equal(selected.semantic.states.selected, true, "inspection reads post-snapshot selected state");

    const link = await manager.inspect(opened.session, opened.tab, linkRef);
    assert.equal(link.semantic.role, "link");
    assert.equal(link.semantic.tag, "a");
    assert.equal(link.semantic.hrefOrigin, `http://inspect.test:${port}`);
    assert.doesNotMatch(JSON.stringify(link), /private\/path|token=secret/);

    const framed = await manager.inspect(opened.session, opened.tab, frameRef);
    assert.equal(framed.semantic.tag, "input");
    assert.equal(framed.semantic.accessibleName, "Framed field");
    assert.equal(framed.semantic.accessibleDescription, "Frame-owned description");
    assert.doesNotMatch(JSON.stringify(framed), /Main-document collision/);

    const after = await manager.snapshot(opened.session, opened.tab, 6_000);
    assert.match(after.snapshot, /untouched/);
    assert.doesNotMatch(after.snapshot, /mutated/);
    assert.equal(requests.some((request) => request.startsWith("/probe-")), false);
    await manager.close(opened.session);
  } finally {
    try {
      await manager.shutdown();
    } finally {
      await new Promise<void>((resolve, reject) => origin.close((error) => error ? reject(error) : resolve()));
    }
  }
});

test("real Chromium follows a public redirect only through the pinned broker dial", async () => {
  const origin = createServer((request, response) => {
    if (request.url === "/start") {
      response.writeHead(302, { location: `http://redirect.test:${(origin.address() as AddressInfo).port}/final` });
      response.end();
      return;
    }
    if (request.url === "/private-redirect") {
      response.writeHead(302, { location: `http://127.0.0.1:${(origin.address() as AddressInfo).port}/private` });
      response.end();
      return;
    }
    if (request.url === "/animated") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><title>Animated element</title><style>
        @keyframes grow { from { width: 64px; height: 24px } to { width: 10000px; height: 10000px } }
        #animated { display: block; width: 64px; height: 24px; overflow: hidden;
          animation: grow 1s linear forwards; animation-play-state: paused; }
      </style><a id="animated" href="/next">Animated bounded link</a>`);
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>Redirect complete</title><main><h1>Brokered evidence</h1><a href='/next'>Next</a></main>");
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const originPort = (origin.address() as AddressInfo).port;
  const dials: string[] = [];
  const config = normalizeConfig({}).web!.fetch;
  const manager = new InteractiveBrowserManager(config, {
    resolveHostname: async (hostname: string) => net.isIP(hostname) ? [hostname] : ["93.184.216.34"],
    brokerDial: (validated, port) => {
      dials.push(`${validated.hostname}:${port}:${validated.addresses[0]}`);
      return net.connect({ host: "127.0.0.1", port });
    },
  });
  try {
    const opened = await manager.open(`http://public.test:${originPort}/start`);
    assert.equal(opened.url, `http://redirect.test:${originPort}/final`);
    assert.equal(opened.status, 200);
    assert.ok(dials.some((dial) => dial.startsWith(`public.test:${originPort}:93.184.216.34`)));
    assert.ok(dials.some((dial) => dial.startsWith(`redirect.test:${originPort}:93.184.216.34`)));
    const snapshot = await manager.snapshot(opened.session, opened.tab, 2_000);
    assert.match(snapshot.snapshot, /Brokered evidence/);
    const viewportImage = await manager.screenshot(opened.session, opened.tab, "viewport", undefined);
    assert.deepEqual([viewportImage.metadata.width, viewportImage.metadata.height], [1_280, 720]);
    assert.ok(viewportImage.metadata.encodedBytes <= viewportImage.metadata.limits.maxEncodedBytes);
    assert.equal(viewportImage.image.subarray(1, 4).toString("ascii"), "PNG");
    const linkRef = snapshot.snapshot.match(/link "Next" \[ref=([^\]]+)\]/)?.[1];
    assert.ok(linkRef, "real AI snapshot exposes a current semantic ref");
    const elementImage = await manager.screenshot(opened.session, opened.tab, "element", linkRef);
    assert.equal(elementImage.metadata.mode, "element");
    assert.ok(elementImage.metadata.width > 0 && elementImage.metadata.height > 0);

    await manager.navigate(opened.session, opened.tab, `http://public.test:${originPort}/animated`);
    const animatedSnapshot = await manager.snapshot(opened.session, opened.tab, 2_000);
    const animatedRef = animatedSnapshot.snapshot.match(/link "Animated bounded link" \[ref=([^\]]+)\]/)?.[1];
    assert.ok(animatedRef);
    const animatedImage = await manager.screenshot(opened.session, opened.tab, "element", animatedRef);
    assert.ok(animatedImage.metadata.width <= 65 && animatedImage.metadata.height <= 25,
      "paused finite animation is not fast-forwarded to its oversized final keyframe after preflight");

    // The exact SSRF boundary: a main-document redirect target that resolves
    // to a private address fails the navigation with the structured denial
    // category, not a generic network error.
    await assert.rejects(
      manager.navigate(opened.session, opened.tab, `http://public.test:${originPort}/private-redirect`),
      (error: unknown) => error instanceof BrowserFailureError
        && error.phase === "broker_admission"
        && error.category === "non_public_address_denied",
    );
    assert.equal(dials.some((dial) => dial.startsWith("127.0.0.1:")), false, "private redirect is refused before dial");
    const closed = await manager.close(opened.session);
    assert.equal(closed.quiescent, true);
    assert.equal(closed.alreadyClosed, true);
    assert.ok(closed.broker && closed.broker.connections >= 2);
  } finally {
    try {
      await manager.shutdown();
    } finally {
      await new Promise<void>((resolve, reject) => origin.close((error) => error ? reject(error) : resolve()));
    }
  }
});

test("real Chromium loads data/blob images and valid downloadable fonts", async () => {
  const requests: string[] = [];
  const origin = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/font.ttf") {
      response.writeHead(200, { "content-type": "font/ttf" });
      response.end(readFileSync(require.resolve("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf")));
      return;
    }
    const port = (origin.address() as AddressInfo).port;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Visual blocking</title><main>
      <p id="data-status">data image pending</p>
      <p id="blob-status">blob image pending</p>
      <p id="font-status">custom font pending</p>
    </main><script>
      const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const watchImage = (image, id, label) => {
        const status = document.getElementById(id);
        image.onload = () => status.textContent = label + " loaded";
        image.onerror = () => status.textContent = label + " blocked";
        setTimeout(() => { if (status.textContent.endsWith("pending")) status.textContent = label + " blocked"; }, 150);
      };
      const dataImage = new Image();
      watchImage(dataImage, "data-status", "data image");
      dataImage.src = "data:image/png;base64," + pixel;
      const bytes = Uint8Array.from(atob(pixel), character => character.charCodeAt(0));
      const blobImage = new Image();
      watchImage(blobImage, "blob-status", "blob image");
      blobImage.src = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      const fontStatus = document.getElementById("font-status");
      try {
        new FontFace("BlockedCustom", "url(http://visual.test:${port}/font.ttf)").load()
          .then(() => fontStatus.textContent = "custom font loaded")
          .catch(() => fontStatus.textContent = "custom font blocked");
      } catch { fontStatus.textContent = "custom font blocked"; }
      setTimeout(() => { if (fontStatus.textContent.endsWith("pending")) fontStatus.textContent = "custom font blocked"; }, 150);
    </script>`);
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const port = (origin.address() as AddressInfo).port;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async () => ["93.184.216.34"],
    brokerDial: (_validated, requestedPort) => net.connect({ host: "127.0.0.1", port: requestedPort }),
  });
  try {
    const opened = await manager.open(`http://visual.test:${port}/visual`);
    const snapshot = await manager.snapshot(opened.session, opened.tab, 4_000);
    assert.match(snapshot.snapshot, /data image loaded/);
    assert.match(snapshot.snapshot, /blob image loaded/);
    assert.match(snapshot.snapshot, /custom font loaded/);
    assert.equal(requests.includes("/font.ttf"), true, "valid custom font transfers through the broker");
    await manager.close(opened.session);
  } finally {
    try {
      await manager.shutdown();
    } finally {
      await new Promise<void>((resolve, reject) => origin.close((error) => error ? reject(error) : resolve()));
    }
  }
});

test("private destinations fail before launch and cancellation tears down an active session", async () => {
  const config = normalizeConfig({}).web!.fetch;
  let launches = 0;
  const blocked = new InteractiveBrowserManager(config, {
    resolveHostname: async () => ["127.0.0.1"],
    launch: async () => { launches += 1; return new FakeBrowser() as unknown as Browser; },
  });
  await assert.rejects(blocked.open("http://localhost/private"), /non-public|blocked/i);
  assert.equal(launches, 0);

  const { manager } = managerFixture();
  const opened = await manager.open("https://example.com/start");
  await assert.rejects(
    manager.navigate(opened.session, opened.tab, "http://127.0.0.1/private"),
    /non-public|blocked/i,
  );
  assert.equal(manager.activeSessionCount(), 0, "a private navigation tears down the session fail-closed");

  const cancellationFixture = managerFixture();
  const cancellable = await cancellationFixture.manager.open("https://example.com/start");
  const controller = new AbortController();
  controller.abort(new Error("cancelled by test"));
  await assert.rejects(
    cancellationFixture.manager.navigate(cancellable.session, cancellable.tab, "https://example.com/next", controller.signal),
    /cancelled before dispatch.*no page effects occurred/s,
  );
  assert.equal(cancellationFixture.manager.activeSessionCount(), 0);
  const closed = await cancellationFixture.manager.close(cancellable.session);
  assert.equal(closed.quiescent, true);
  assert.equal(closed.alreadyClosed, true);
});

test("close never claims success when browser/context quiescence is unconfirmed", async () => {
  const { manager } = managerFixture({ cleanupMs: 10, hangingContextClose: true });
  const opened = await manager.open("https://example.com/start");
  await assert.rejects(manager.close(opened.session), /closure is unconfirmed/i);
  await assert.rejects(manager.close(opened.session), /closure is unconfirmed/i);
  await assert.rejects(manager.open("https://example.com/after-unconfirmed-close"), /manager is shut down/i);
});

test("browser diagnostics are bounded, redacted, cursor-based, ref-scoped, and memory-only", async () => {
  const { manager, browser } = managerFixture({
    limits: { maxConsoleEvents: 2, maxNetworkEvents: 3, maxDiagnosticReadEvents: 2 },
  });
  const opened = await manager.open("https://example.com/start?session_token=never-return-this");
  const page = browser.context.page;

  const consoleMessage = (text: string, type = "log", url = "https://example.com/private/source.js?token=nope") => ({
    text: () => text,
    type: () => type,
    location: () => ({ url, lineNumber: 7, columnNumber: 9 }),
  });
  page.emit("console", consoleMessage("first is dropped"));
  page.emit("console", consoleMessage("password=hunter2\u001b[31m", "warn"));
  const pageError = new Error("api_key=super-secret uncaught");
  pageError.stack = "STACK MUST NEVER APPEAR";
  page.emit("pageerror", pageError);

  const firstConsole = await manager.console(opened.session, opened.tab, 0, 1);
  assert.equal(firstConsole.counts.dropped, 1);
  assert.equal(firstConsole.counts.totalDropped, 1);
  assert.equal(firstConsole.counts.truncated, 1);
  assert.equal(firstConsole.events.length, 1);
  assert.match(firstConsole.events[0]!.text, /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(firstConsole), /hunter2|private\/source|token=nope|STACK MUST NEVER APPEAR/);
  assert.equal(firstConsole.events[0]!.source?.origin, "https://example.com");
  const secondConsole = await manager.console(opened.session, opened.tab, firstConsole.cursor.next, 2);
  assert.equal(secondConsole.events[0]!.kind, "page_error");
  assert.match(secondConsole.events[0]!.text, /\[REDACTED\]/);
  assert.equal(secondConsole.cursor.next, secondConsole.cursor.latest);

  const request = {
    method: () => "POST",
    url: () => "https://api.example.com/customer/42?authorization=Bearer-secret",
    resourceType: () => "fetch",
    failure: () => ({ errorText: "net::ERR_FAILED authorization=top-secret" }),
    isNavigationRequest: () => false,
  };
  page.emit("request", request);
  page.emit("response", { request: () => request, status: () => 503 });
  const failed = {
    method: () => "GET",
    url: () => "https://api.example.com/another/private/path?cookie=secret",
    resourceType: () => "xhr",
    failure: () => ({ errorText: "token=failure-secret" }),
    isNavigationRequest: () => false,
  };
  page.emit("request", failed);
  page.emit("requestfailed", failed);
  const policyRequest = {
    method: () => "GET",
    url: () => "file:///secret/path?token=never",
    resourceType: () => "document",
    frame: () => ({ page: () => page }),
  };
  await browser.context.routeHandler?.({
    request: () => policyRequest,
    abort: async () => undefined,
    continue: async () => undefined,
  });
  const network = await manager.network(opened.session, opened.tab, 0, 2);
  assert.ok(network.counts.dropped > 0);
  assert.ok(network.counts.truncated > 0);
  const networkRemainder = await manager.network(opened.session, opened.tab, network.cursor.next, 2);
  const serializedNetwork = JSON.stringify([network, networkRemainder]);
  assert.doesNotMatch(serializedNetwork, /customer|another|authorization|Bearer-secret|cookie=secret|failure-secret|headers|postData|body/);
  assert.match(serializedNetwork, /https:\/\/api\.example\.com/);
  assert.match(serializedNetwork, /policy_blocked/);
  assert.match(serializedNetwork, /external protocol file: blocked/);

  const snapshot = await manager.snapshot(opened.session, opened.tab, 1_000);
  const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);
  const detail = await manager.inspect(opened.session, opened.tab, ref);
  assert.deepEqual(Object.keys(detail.semantic), [
    "role", "tag", "type", "accessibleName", "accessibleDescription", "states", "hrefOrigin", "visibleText",
  ]);
  assert.equal(detail.semantic.hrefOrigin, "https://example.com");
  assert.equal(detail.semantic.visibleText.text, "Visible fixture text");
  assert.equal((detail.semantic as Record<string, unknown>).value, undefined);

  page.targetStructure = { ...page.targetStructure, tagName: "input", inputType: "password", contentEditable: true };
  const suppressed = await manager.inspect(opened.session, opened.tab, ref);
  assert.equal(suppressed.semantic.visibleText.suppressed, true);
  assert.equal(suppressed.semantic.visibleText.text, "");
  await manager.navigate(opened.session, opened.tab, "https://example.com/new-document");
  await assert.rejects(manager.inspect(opened.session, opened.tab, ref), /Invalid or stale browser semantic ref/);
  await manager.close(opened.session);
  await assert.rejects(manager.console(opened.session, opened.tab), /closed.*explicit_close.*BrowserOpen/);
});

test("browser diagnostics stay tab-local and cancellation tears down the owning session", async () => {
  const { manager, browser } = managerFixture();
  const opened = await manager.open("https://example.com/one");
  const second = await manager.tabs(opened.session, "open", undefined, "https://example.com/two");
  assert.ok(second.openedTab);
  const firstPage = browser.context.pages()[0]!;
  const secondPage = browser.context.pages()[1]!;
  const message = (text: string) => ({
    text: () => text,
    type: () => "info",
    location: () => ({ url: "https://example.com/source.js", lineNumber: 1, columnNumber: 1 }),
  });
  firstPage.emit("console", message("first-tab-only"));
  secondPage.emit("console", message("second-tab-only"));
  const first = await manager.console(opened.session, opened.tab);
  const other = await manager.console(opened.session, second.openedTab!);
  assert.match(JSON.stringify(first.events), /first-tab-only/);
  assert.doesNotMatch(JSON.stringify(first.events), /second-tab-only/);
  assert.match(JSON.stringify(other.events), /second-tab-only/);
  assert.doesNotMatch(JSON.stringify(other.events), /first-tab-only/);

  const snapshot = await manager.snapshot(opened.session, opened.tab, 1_000);
  const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);
  await assert.rejects(manager.inspect(opened.session, second.openedTab!, ref), /Invalid or stale browser semantic ref/);

  const controller = new AbortController();
  controller.abort(new Error("cancel diagnostic read"));
  await assert.rejects(manager.console(opened.session, opened.tab, 0, 1, controller.signal), /cancelled before dispatch/);
  assert.equal(manager.activeSessionCount(), 0);
});

test("a timed-out BrowserInspect is contained before action serialization is released", async () => {
  const { manager, browser } = managerFixture({ limits: { actionMs: 15, cleanupMs: 100 } });
  const opened = await manager.open("https://example.com/inspect-timeout");
  const snapshot = await manager.snapshot(opened.session, opened.tab, 1_000);
  const ref = snapshot.snapshot.match(/\[ref=([^\]]+)\]/)?.[1];
  assert.ok(ref);
  browser.context.page.inspectDelayMs = 100;
  await assert.rejects(manager.inspect(opened.session, opened.tab, ref), /15ms total deadline/);
  assert.equal(manager.activeSessionCount(), 0, "timeout teardown completes before BrowserInspect rejects");
  assert.equal(browser.context.page.isClosed(), true);
});

// ---------------------------------------------------------------------------
// Issue #27 model credential capability gates: entry and submission are
// enforced on the tool-action path with structural (value-free) detection,
// fail fast before any approval prompt, revalidate after settings changes,
// and leave human input, non-credential forms, and authenticated navigation
// on the ordinary paths.
// ---------------------------------------------------------------------------

const CREDENTIAL_ENTRY_PERMISSIONS = { ...DEFAULT_BROWSER_PERMISSIONS, modelCredentialEntry: true };

function credentialFormStructure(page: FakePage, overrides: Partial<BrowserTargetStructure> = {}): void {
  page.targetStructure = {
    ...page.targetStructure,
    tagName: "input", role: "textbox", inputType: "password", href: null,
    formAssociated: true, formHasCredentialField: true, autocomplete: null,
    domPath: "html:nth-of-type(1)> body:nth-of-type(1)> form> input#secret",
    ...overrides,
  };
}

test("disabled credential entry denies model fill/type/press on password fields before any approval", async () => {
  const { manager, browser } = managerFixture();
  const opened = await manager.open("https://example.com/login");
  const page = browser.context.page;
  credentialFormStructure(page);
  let prompts = 0;
  const confirmation = async () => { prompts += 1; return true; };
  const freshRef = async () => (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1];
  try {
    await assert.rejects(manager.fill(opened.session, opened.tab, await freshRef(), "hunter2-secret", confirmation), /model credential entry is disabled/);
    await assert.rejects(manager.type(opened.session, opened.tab, await freshRef(), "hunter2-secret", 0, confirmation), /model credential entry is disabled/);
    await assert.rejects(manager.press(opened.session, opened.tab, await freshRef(), "ArrowDown", confirmation), /model credential entry is disabled/);
    assert.equal(prompts, 0, "a disabled capability is not an approval question");
    assert.equal(page.fillCalls.length + page.typeCalls.length + page.pressCalls.length, 0);
    // An explicit credential autocomplete token on a text field is the same structural class.
    credentialFormStructure(page, { inputType: "text", autocomplete: "current-password" });
    let error: Error;
    try {
      await manager.fill(opened.session, opened.tab, await freshRef(), "hunter2-secret", confirmation);
      throw new Error("expected the credential entry denial");
    } catch (e) {
      error = e instanceof Error ? e : new Error(String(e));
    }
    assert.match(error.message, /model credential entry is disabled/);
    assert.doesNotMatch(error.message, /hunter2-secret/, "denial text never echoes the entered value");
    assert.equal(prompts, 0);
    assert.equal(page.fillCalls.length, 0);
  } finally {
    await manager.shutdown();
  }
});

test("enabled credential entry routes password fill through normal approval as human", async () => {
  const { manager, browser } = managerFixture();
  manager.updateConfig(normalizeConfig({}).web!.fetch, "ask", 15, CREDENTIAL_ENTRY_PERMISSIONS);
  const opened = await manager.open("https://example.com/login");
  const page = browser.context.page;
  credentialFormStructure(page);
  try {
    let promptMessage = "";
    const result = await manager.fill(opened.session, opened.tab,
      (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1],
      "hunter2-secret", async (request) => {
        promptMessage = request.message;
        return true;
      });
    assert.equal(result.approval, "human");
    assert.equal(result.confirmed, true);
    assert.equal(page.fillCalls.length, 1);
    assert.doesNotMatch(promptMessage, /hunter2-secret/, "approval prompts stay value-free");
    assert.doesNotMatch(JSON.stringify(result), /hunter2-secret/, "results redact literal echoes");
  } finally {
    await manager.shutdown();
  }
});

test("enabled credential entry with automatic approval dispatches without prompting", async () => {
  const { manager, browser } = managerFixture();
  manager.updateConfig(normalizeConfig({}).web!.fetch, "automatically-accept", 15, CREDENTIAL_ENTRY_PERMISSIONS);
  const opened = await manager.open("https://example.com/login");
  const page = browser.context.page;
  credentialFormStructure(page);
  let prompts = 0;
  try {
    const result = await manager.fill(opened.session, opened.tab,
      (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1],
      "hunter2-secret", async () => { prompts += 1; return true; });
    assert.equal(result.approval, "automatic");
    assert.equal(prompts, 0);
    assert.equal(page.fillCalls.length, 1);
  } finally {
    await manager.shutdown();
  }
});

test("disabled credential submission denies submit activations on credential forms before any approval", async () => {
  const { manager, browser } = managerFixture();
  const opened = await manager.open("https://example.com/login");
  const page = browser.context.page;
  let prompts = 0;
  const confirmation = async () => { prompts += 1; return true; };
  const freshRef = async () => (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1];
  try {
    // Native submit button in a form that structurally contains credentials.
    credentialFormStructure(page, { tagName: "button", role: "button", inputType: "submit" });
    await assert.rejects(manager.click(opened.session, opened.tab, await freshRef(), confirmation), /model credential submission is disabled/);
    // A button with an invalid type value is still in the HTML Submit Button
    // state; the gate must not fail open for it under automatic approval.
    manager.updateConfig(normalizeConfig({}).web!.fetch, "automatically-accept", 15, DEFAULT_BROWSER_PERMISSIONS);
    credentialFormStructure(page, { tagName: "button", role: "button", inputType: "foo" });
    await assert.rejects(manager.click(opened.session, opened.tab, await freshRef(), confirmation), /model credential submission is disabled/);
    manager.updateConfig(normalizeConfig({}).web!.fetch, "ask", 15, DEFAULT_BROWSER_PERMISSIONS);
    // Enter on a form-associated field of the same credential form.
    credentialFormStructure(page, { tagName: "input", role: "textbox", inputType: "text", autocomplete: null });
    await assert.rejects(manager.press(opened.session, opened.tab, await freshRef(), "Enter", confirmation), /model credential submission is disabled/);
    // Enter on the credential control itself is gated even when the owning
    // form's membership was not proven from descendant structure (form="id").
    credentialFormStructure(page, { formHasCredentialField: false });
    await assert.rejects(manager.press(opened.session, opened.tab, await freshRef(), "Enter", confirmation), /model credential submission is disabled/);
    assert.equal(prompts, 0);
    assert.equal(page.clickCalls + page.pressCalls.length, 0);
  } finally {
    await manager.shutdown();
  }
});

test("credential gates leave non-credential forms and ordinary activation on the approval path", async () => {
  const { manager, browser } = managerFixture();
  // Default permissions: both credential gates off. A password-free form must
  // still reach normal approval and dispatch — no blanket denial.
  const opened = await manager.open("https://example.com/search");
  const page = browser.context.page;
  try {
    page.targetStructure = {
      ...page.targetStructure,
      tagName: "button", role: "button", inputType: "submit", href: null,
      formAssociated: true, formHasCredentialField: false, autocomplete: null,
    };
    const clicked = await manager.click(opened.session, opened.tab,
      (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1], async () => true);
    assert.equal(clicked.approval, "human");
    assert.equal(page.clickCalls, 1);
    page.targetStructure = {
      ...page.targetStructure,
      tagName: "input", role: "textbox", inputType: "text", autocomplete: null,
    };
    const pressed = await manager.press(opened.session, opened.tab,
      (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1], "Enter", async () => true);
    assert.equal(pressed.approval, "human");
    assert.equal(page.pressCalls.length, 1);
  } finally {
    await manager.shutdown();
  }
});

test("YOLO overrides disabled credential gates and prompts with automatic approval", async () => {
  const { manager, browser } = managerFixture();
  // Stored policy denies everything; YOLO forces capabilities on and
  // automatic approval, never human confirmation.
  manager.updateConfig(normalizeConfig({}).web!.fetch, "automatically-deny", 15, { ...DEFAULT_BROWSER_PERMISSIONS, yolo: true });
  const opened = await manager.open("https://example.com/login");
  const page = browser.context.page;
  credentialFormStructure(page);
  let prompts = 0;
  const confirmation = async () => { prompts += 1; return true; };
  try {
    const filled = await manager.fill(opened.session, opened.tab,
      (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1],
      "hunter2-secret", confirmation);
    assert.equal(filled.approval, "automatic");
    assert.equal(filled.confirmed, false);
    assert.equal(page.fillCalls.length, 1);
    credentialFormStructure(page, { tagName: "button", role: "button", inputType: "submit" });
    const clicked = await manager.click(opened.session, opened.tab,
      (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1], confirmation);
    assert.equal(clicked.approval, "automatic");
    assert.equal(clicked.confirmed, false);
    assert.equal(page.clickCalls, 1);
    assert.equal(prompts, 0, "YOLO never prompts and never claims human confirmation");
  } finally {
    await manager.shutdown();
  }
});

test("automatically-deny still rejects credential actions when the capability is enabled", async () => {
  const { manager, browser } = managerFixture();
  manager.updateConfig(normalizeConfig({}).web!.fetch, "automatically-deny", 15, CREDENTIAL_ENTRY_PERMISSIONS);
  const opened = await manager.open("https://example.com/login");
  const page = browser.context.page;
  credentialFormStructure(page);
  let prompts = 0;
  try {
    await assert.rejects(manager.fill(opened.session, opened.tab,
      (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1],
      "hunter2-secret", async () => { prompts += 1; return true; }), /automatically denied/);
    assert.equal(prompts, 0);
    assert.equal(page.fillCalls.length, 0);
  } finally {
    await manager.shutdown();
  }
});

test("revoking the credential permission during approval denies the pending permit", async () => {
  const { manager, browser } = managerFixture();
  manager.updateConfig(normalizeConfig({}).web!.fetch, "ask", 15, CREDENTIAL_ENTRY_PERMISSIONS);
  const opened = await manager.open("https://example.com/login");
  const page = browser.context.page;
  credentialFormStructure(page);
  try {
    await assert.rejects(
      manager.fill(opened.session, opened.tab,
        (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1],
        "hunter2-secret", async () => {
          // Settings change during the approval prompt: entry disabled again.
          manager.updateConfig(normalizeConfig({}).web!.fetch, "ask", 15, DEFAULT_BROWSER_PERMISSIONS);
          return true;
        }),
      /model credential entry is disabled/,
    );
    assert.equal(page.fillCalls.length, 0, "no stale permission survives a settings change");
  } finally {
    await manager.shutdown();
  }
});

test("password click/hover and file form actions remain hard-denied", async () => {
  const { manager, browser } = managerFixture();
  const opened = await manager.open("https://example.com/login");
  const page = browser.context.page;
  try {
    credentialFormStructure(page);
    await assert.rejects(
      manager.click(opened.session, opened.tab,
        (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1], async () => true),
      /password controls are not supported by bounded browser click or hover/,
    );
    credentialFormStructure(page, { inputType: "file" });
    await assert.rejects(
      manager.fill(opened.session, opened.tab,
        (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1], "/tmp/x", async () => true),
      /file controls require the dedicated BrowserUpload tool/,
    );
    assert.equal(page.clickCalls + page.fillCalls.length, 0);
  } finally {
    await manager.shutdown();
  }
});

test("registered browser tools surface precise credential denials and sync live permissions", async () => {
  const { manager, browser } = managerFixture();
  const config = normalizeConfig({ web: { browserPermissions: { modelCredentialEntry: true } } });
  const tools: Array<{ name: string; execute(id: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: unknown, context?: any): Promise<any> }> = [];
  const boundary = new WebToolManager({ registerTool: tool => tools.push(tool as never) }, config, undefined, undefined, manager);
  boundary.register();
  const confirmations: Array<{ title: string; message: string }> = [];
  const uiContext = { hasUI: true, ui: { confirm: async (title: string, message: string) => {
    confirmations.push({ title, message });
    return true;
  } } };
  const call = (name: string, params: Record<string, unknown>, context?: any) =>
    tools.find(tool => tool.name === name)!.execute("credential-gate", params, new AbortController().signal, undefined, context);
  try {
    const opened = await manager.open("https://example.com/login");
    const page = browser.context.page;
    credentialFormStructure(page);
    // Enabled entry: the registered tool prompts through the UI and dispatches.
    let ref = (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1];
    const filled = await call("BrowserFill", { session: opened.session, tab: opened.tab, ref, value: "hunter2-secret" }, uiContext);
    assert.equal(filled.details.response.approval, "human");
    assert.doesNotMatch(JSON.stringify(filled), /hunter2-secret/);
    assert.ok(confirmations.length >= 1);
    assert.ok(confirmations.every(entry => !entry.message.includes("hunter2-secret")));
    // Sync a config with the capability disabled: the same action is denied
    // with the precise fixed text naming the permission.
    boundary.sync(normalizeConfig({}));
    ref = (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1];
    const fillError = await call("BrowserFill", { session: opened.session, tab: opened.tab, ref, value: "hunter2-secret" }, uiContext).catch((e: Error) => e);
    assert.match(fillError.message, /BrowserFill failed: not_started: this target is a password or credential field and model credential entry is disabled by web\.browserPermissions\.modelCredentialEntry/);
    assert.doesNotMatch(fillError.message, /hunter2-secret/);
    // Submit click denial through the registered tool.
    credentialFormStructure(page, { tagName: "button", role: "button", inputType: "submit" });
    ref = (await manager.snapshot(opened.session, opened.tab, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1];
    const clickError = await call("BrowserClick", { session: opened.session, tab: opened.tab, ref }, uiContext).catch((e: Error) => e);
    assert.match(clickError.message, /model credential submission is disabled by web\.browserPermissions\.modelCredentialSubmission/);
  } finally {
    await manager.shutdown();
    await boundary.cleanup();
  }
});

test("credential permission state persists through a visibility replacement", async () => {
  // A fresh browser per launch, like real Playwright: the replaced session's
  // stale context "page" listener must never observe the replacement's pages,
  // so the shared-context managerFixture() cannot model this flow.
  let launched: FakeBrowser | undefined;
  let serial = 0;
  const manager = new InteractiveBrowserManager(normalizeConfig({}).web!.fetch, {
    resolveHostname: async (hostname: string) => net.isIP(hostname) ? [hostname] : ["93.184.216.34"],
    launch: async () => (launched = new FakeBrowser()) as unknown as Browser,
    randomHandle: (kind: string) => `${kind}_${++serial}_${"x".repeat(32)}`,
  });
  try {
    // Model credential entry is enabled before the switch; it must survive the
    // replacement (the effective policy is manager-level, not session-level).
    manager.updateConfig(normalizeConfig({}).web!.fetch, "ask", 15, CREDENTIAL_ENTRY_PERMISSIONS);
    await manager.open("https://example.com/login");
    const result = await manager.applyVisibility(true) as BrowserVisibilityResult;
    assert.ok(result);
    assert.equal(result.relaunched, true);
    // The single intended tab is restored into the replacement's primary page.
    const page = launched!.context.page;
    credentialFormStructure(page);
    const filled = await manager.fill(result.session!, result.activeTab!,
      (await manager.snapshot(result.session!, result.activeTab!, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1],
      "hunter2-secret", async () => true);
    assert.equal(filled.approval, "human", "the enabled credential-entry permission survives the visibility switch");
    assert.equal(page.fillCalls.length, 1);
    // And a revocation saved after the switch is honored in the replacement.
    manager.updateConfig(normalizeConfig({}).web!.fetch, "ask", 15, DEFAULT_BROWSER_PERMISSIONS);
    await assert.rejects(manager.fill(result.session!, result.activeTab!,
      (await manager.snapshot(result.session!, result.activeTab!, 1_000)).snapshot.match(/\[ref=([^\]]+)\]/)![1],
      "hunter2-secret", async () => true), /model credential entry is disabled/);
  } finally {
    await manager.shutdown();
  }
});
