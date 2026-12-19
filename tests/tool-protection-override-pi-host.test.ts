/**
 * The installed Pi's own terminal dispatch, overlay stack and ui_prompt events
 * around the tool-protection override modal (#1129). Only terminal IO is fake.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { ToolProtectionOverrideQueue } from "../src/tool-protection/override";
import { loadRealBridgeHost, REAL_IDENTITY_THEME, skipOrFail } from "./bridge-fakes";
import { findInstalledAgentDirs } from "./menu-tui-fakes";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("Pi routes the chord and Escape to one continuous prompt", async (t) => {
  const real = await loadRealBridgeHost();
  if (!real) return skipOrFail(t, "no installed Pi is resolvable in this environment");
  const requireHost = createRequire(join(findInstalledAgentDirs()[0]!, "package.json"));
  if (requireHost("./package.json").version !== "1.10.0") {
    return skipOrFail(t, "this dispatch regression requires Pi 1.10.0");
  }
  const { InteractiveMode } = requireHost("./dist/modes/interactive/interactive-mode.js");
  const { ExtensionRunner } = requireHost("./dist/core/extensions/runner.js");
  requireHost("./dist/modes/interactive/theme/theme.js").setThemeInstance(REAL_IDENTITY_THEME);
  const tui = real.tui as Record<string, any>;

  let dispatch!: (data: string) => void;
  const screen = new tui.TuiMainScreen({
    columns: 100, rows: 36,
    start(input: typeof dispatch) { dispatch = input; }, stop() {}, write() {},
    hideCursor() {}, showCursor() {}, moveBy() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {},
  }, false, process.cwd());
  const editorInput: string[] = [];
  const editor = {
    render: () => ["draft"], invalidate() {}, getText: () => "draft", setText() {},
    handleInput: (data: string) => { editorInput.push(data); },
  };
  // Object.create skips the class-field initializers these host paths read.
  const mode = Object.assign(Object.create(InteractiveMode.prototype), {
    ui: screen, editor, extensionDialogs: [], extensionOverlays: new Map(), nextBlockingOverlayId: 0,
  });
  const prompts: string[] = [];
  const runner = Object.assign(Object.create(ExtensionRunner.prototype), {
    uiPromptDepth: 0,
    async emit(event: { type: string }) { prompts.push(event.type); },
  });
  runner.setUIContext(mode.createExtensionUIContext(), "tui");
  screen.addChild(editor);
  screen.setFocus(editor);
  screen.start();

  const queue = new ToolProtectionOverrideQueue();
  t.after(() => { queue.clear(); screen.stop(); });
  const ctx = { sessionManager: {}, ui: runner.getUIContext() };
  const request = (command: string): Promise<boolean> =>
    queue.request(ctx, { toolName: "bash", input: { command }, reason: "no", auditorError: false }, 30_000);

  const first = request("a");
  const second = request("b");
  const third = request("c");
  await flush();
  assert.equal(screen.hasOverlay(), true);
  dispatch("\x18");
  dispatch("o");
  assert.equal(await first, true);
  dispatch("\x1b[120;5u");
  dispatch("\x1b[111u");
  assert.equal(await second, true);
  assert.equal(screen.hasOverlay(), true);
  assert.deepEqual(prompts, ["ui_prompt_start"]);
  dispatch("\x1b");
  assert.equal(await third, false);
  await flush();
  assert.equal(screen.hasOverlay(), false);
  assert.deepEqual(prompts, ["ui_prompt_start", "ui_prompt_end"]);
  assert.deepEqual(editorInput, [], "no decision key reaches the chat editor");
  dispatch("x");
  assert.deepEqual(editorInput, ["x"], "focus returns to the chat editor");

  const abandoned = request("d");
  await flush();
  for (const remove of [...mode.extensionOverlays.values()]) remove(); // Pi's own reload/session-switch path.
  assert.equal(await abandoned, false);
});
