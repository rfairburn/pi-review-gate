import assert from "node:assert/strict";
import { test } from "node:test";
import type { FakeContext, FakePage } from "./browser-fakes";
import { managerFixture } from "./browser-fakes";

/** Open a popup whose tab setup stays waiting for its DevTools session until released. */
async function popupStuckInSetup(context: FakeContext): Promise<{ popup: FakePage; release: () => void }> {
  const original = context.newCDPSession.bind(context);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let requested = false;
  context.newCDPSession = async (page) => {
    requested = true;
    await held;
    context.newCDPSession = original;
    return original(page);
  };
  const popup = await context.newPage() as unknown as FakePage;
  assert.equal(requested, true, "the popup's tab setup is waiting for its DevTools session");
  return { popup, release };
}

test("a popup that closes while its tab is being set up leaves the session and does not block shutdown", async () => {
  const { manager, browser } = managerFixture();
  let release = (): void => undefined;
  try {
    const opened = await manager.open("https://example.com/primary");
    const setup = await popupStuckInSetup(browser.context);
    release = setup.release;
    assert.equal((await manager.tabs(opened.session, "list")).tabs.length, 2, "the popup is registered at once");

    await setup.popup.close();
    const listed = await manager.tabs(opened.session, "list");
    assert.deepEqual(listed.tabs.map((tab) => tab.tab), [opened.tab], "the closed popup is no longer listed");
    release();

    const closed = await manager.close(opened.session);
    assert.equal(closed.quiescent, true, "closing the session confirms its cleanup");
  } finally {
    release();
    await manager.shutdown();
  }
});

test("a popup that crashes while its tab is being set up ends the session", async () => {
  const { manager, browser } = managerFixture();
  let release = (): void => undefined;
  try {
    const opened = await manager.open("https://example.com/primary");
    const setup = await popupStuckInSetup(browser.context);
    release = setup.release;

    setup.popup.emit("crash");
    release();
    await assert.rejects(manager.tabs(opened.session, "list"), /crashed/);
  } finally {
    release();
    await manager.shutdown();
  }
});
