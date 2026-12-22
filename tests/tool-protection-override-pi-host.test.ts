/**
 * The installed Pi's own terminal dispatch, overlay stack and ui_prompt events
 * around the tool-protection override modal (#1129). Only terminal IO is fake.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ToolProtectionOverrideQueue } from "../src/tool-protection/override";
import { loadRealBridgeHost, REAL_IDENTITY_THEME, skipOrFail } from "./bridge-fakes";
import { findInstalledAgentDirs } from "./menu-tui-fakes";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A started Pi screen over a fake terminal, with the override queue using its UI. */
async function startPi(t: TestContext, screenClass: "TuiMainScreen" | "TuiAltScreen") {
  const real = await loadRealBridgeHost();
  if (!real) return void skipOrFail(t, "no installed Pi is resolvable in this environment");
  const requireHost = createRequire(join(findInstalledAgentDirs()[0]!, "package.json"));
  if (requireHost("./package.json").version !== "1.11.0") {
    return void skipOrFail(t, "this dispatch regression requires Pi 1.11.0");
  }
  const { InteractiveMode } = requireHost("./dist/modes/interactive/interactive-mode.js");
  const { ExtensionRunner } = requireHost("./dist/core/extensions/runner.js");
  requireHost("./dist/modes/interactive/theme/theme.js").setThemeInstance(REAL_IDENTITY_THEME);
  const tui = real.tui as Record<string, any>;

  let dispatch!: (data: string) => void;
  const screen = new tui[screenClass]({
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
  return { mode, screen, prompts, editorInput, request, dispatch: (data: string): void => dispatch(data) };
}

test("Pi routes the chord and Escape to one continuous prompt", async (t) => {
  const pi = await startPi(t, "TuiMainScreen");
  if (!pi) return;
  const { mode, screen, prompts, editorInput, request, dispatch } = pi;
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

for (const screenClass of ["TuiMainScreen", "TuiAltScreen"] as const) {
  test(`Pi routes arrows and Enter to the decision buttons on ${screenClass}`, async (t) => {
    const pi = await startPi(t, screenClass);
    if (!pi) return;
    const first = pi.request("a");
    const second = pi.request("b");
    await flush();
    pi.screen.renderNow();
    pi.dispatch("\x1b[A");
    pi.dispatch("\r");
    assert.equal(await first, true);
    pi.screen.renderNow();
    pi.dispatch("\r");
    assert.equal(await second, false, "the next call starts on Keep blocked");
    assert.deepEqual(pi.editorInput, []);
  });
}

test("Pi's fullscreen mouse dispatch activates only the button the operator clicked", async (t) => {
  // Only the clock is fake: the pointer guard and Pi's click counting read it.
  t.mock.timers.enable({ apis: ["Date"] });
  const pi = await startPi(t, "TuiAltScreen");
  if (!pi) return;
  const { screen, dispatch } = pi;
  const cell = (label: string): { x: number; y: number } => {
    screen.renderNow();
    const lines = (screen.getScreenLines() as string[]).map((line) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""));
    const y = lines.findIndex((line) => line.includes(label));
    assert.ok(y >= 0, `${label} is drawn:\n${lines.join("\n")}`);
    return { x: lines[y]!.indexOf(label), y };
  };
  const send = (button: number, { x, y }: { x: number; y: number }, end = "M"): void =>
    dispatch(`\x1b[<${button};${x + 1};${y + 1}${end}`);
  const press = (at: { x: number; y: number }): void => send(0, at);
  const release = (at: { x: number; y: number }): void => send(0, at, "m");
  const outcomes: Record<string, boolean> = {};
  for (const name of ["a", "b", "c"]) void pi.request(name).then((allowed) => { outcomes[name] = allowed; });
  await flush();

  const allow = cell("[Allow once]");
  press(allow);
  send(32, { x: allow.x + 1, y: allow.y });
  release(allow);
  await flush();
  assert.deepEqual(outcomes, {}, "a drag activates nothing, even when it returns");

  for (let count = 0; count < 2; count += 1) {
    press(allow);
    release(allow);
    await flush();
    assert.deepEqual(cell("[Allow once]"), allow, "the next call draws its buttons under the pointer");
  }
  assert.deepEqual(outcomes, { a: true }, "a double-click answers one call");

  t.mock.timers.tick(500);
  press(allow);
  dispatch("\x1b");
  cell("[Allow once]");
  release(allow);
  await flush();
  assert.deepEqual(outcomes, { a: true, b: false }, "a press held across an advance does not answer the next call");

  const block = cell("[Keep blocked]");
  press(block);
  release(block);
  await flush();
  assert.deepEqual(outcomes, { a: true, b: false, c: false });
  assert.equal(screen.hasOverlay(), false);

  const last = pi.request("d");
  await flush();
  cell("[Allow once]");
  press(allow);
  release(allow);
  assert.equal(await last, true);
  assert.deepEqual(pi.editorInput, [], "no pointer report reaches the chat editor");
});
