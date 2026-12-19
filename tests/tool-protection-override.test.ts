/** Queue timing and modal behavior for tool-protection overrides (#1129). */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { visibleWidth, type TuiMouseEvent, type TuiMouseEventResult } from "pi-session-host-tui";
import { routeForegroundEscape } from "../src/foreground-escape";
import { ToolProtectionOverrideQueue } from "../src/tool-protection/override";
import type { ToolProtectionOverrideProposal } from "../src/tool-protection/coordinator";

const CTRL_X = "\x18";
const ESCAPE = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
/** Long enough on screen for a press to be meant for the displayed call. */
const TIMEOUT_MS = 30_000;

interface Modal {
  render(width: number): string[];
  handleInput(data: string): void;
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  dispose(): void;
}

/** Flushes promise continuations; setImmediate stays real under these mocks. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Fake Pi surface recording the prompt events Pi emits around each ui.custom. */
function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const queue = new ToolProtectionOverrideQueue();
  t.after(() => queue.clear());
  const prompts: string[] = [];
  const terminal = { rows: 36 };
  let modal: Modal | undefined;
  let closeHost: () => void = () => {};
  let renders = 0;
  const ui = {
    async custom(
      factory: (tui: unknown, theme: unknown, keybindings: unknown, done: () => void) => Modal,
      options: { overlay: boolean; onHandle(handle: { isFocused(): boolean }): void },
    ): Promise<void> {
      assert.equal(options.overlay, true);
      prompts.push("start");
      await new Promise<void>((resolve) => {
        closeHost = () => {
          const closing = modal;
          modal = undefined;
          resolve();
          closing?.dispose();
        };
        modal = factory({ terminal, requestRender: () => { renders += 1; } }, undefined, undefined, closeHost);
        options.onHandle({ isFocused: () => modal !== undefined });
      });
      prompts.push("end");
    },
  };
  const ctx = { sessionManager: {}, ui };
  const outcomes: Record<string, boolean> = {};
  return {
    queue, prompts, terminal, outcomes, ctx,
    renders: () => renders,
    isOpen: () => modal !== undefined,
    modal: (): Modal => { assert.ok(modal, "the modal is open"); return modal; },
    closeHost: () => closeHost(),
    text: (width = 72): string => modal?.render(width).join("\n") ?? "",
    press: (...keys: string[]) => { for (const key of keys) modal?.handleInput(key); },
    /** Deliver one event to a cell of the drawn frame, as Pi's compositor does. */
    mouse(type: TuiMouseEvent["type"], cell: { x: number; y: number }, overrides: Partial<TuiMouseEvent> = {}) {
      assert.ok(modal, "the modal is open");
      return modal.handleMouse({
        type, button: "left", ...cell, screenX: cell.x, screenY: cell.y, width: 72, height: 10,
        shift: false, alt: false, ctrl: false, ...overrides,
      });
    },
    tick: async (ms: number) => { t.mock.timers.tick(ms); await flush(); },
    deny(name: string, overrides: Partial<ToolProtectionOverrideProposal> = {}, timeoutMs = TIMEOUT_MS): void {
      void queue.request(ctx, { toolName: "bash", input: { command: name }, reason: "Out of scope.", auditorError: false, ...overrides }, timeoutMs)
        .then((allowed) => { outcomes[name] = allowed; });
    },
  };
}

test("the modal shows the call, reason, position and live countdown", async (t) => {
  const h = harness(t);
  h.deny("gh issue comment 812");
  assert.equal(h.text(), [
    `╭─ Tool protection ${"─".repeat(52)}╮`,
    `│ BLOCKED · bash${" ".repeat(41)}1 of 1    30s │`,
    `│${" ".repeat(70)}│`,
    `│ gh issue comment 812${" ".repeat(49)}│`,
    `│${" ".repeat(70)}│`,
    `│ Auditor: Out of scope.${" ".repeat(47)}│`,
    `│${" ".repeat(70)}│`,
    `│   [Allow once]    Ctrl+X O${" ".repeat(33)}↑↓ Select │`,
    `│ → [Keep blocked]  Esc${" ".repeat(34)}Enter Confirm │`,
    `╰${"─".repeat(70)}╯`,
  ].join("\n"));
  const before = h.renders();
  await h.tick(999);
  assert.equal(h.renders(), before);
  await h.tick(1);
  assert.equal(h.renders(), before + 1, "the countdown redraws itself without input");
  assert.match(h.text(), /1 of 1 {4}29s/);
  h.deny("second");
  assert.match(h.text(), /1 of 2 {4}29s/);
});

test("an auditor error is distinguished from an explicit refusal", (t) => {
  const h = harness(t);
  h.deny("ls", { reason: "HTTP 500", auditorError: true });
  assert.match(h.text(), /Auditor error: HTTP 500/);
  assert.doesNotMatch(h.text(), /Auditor: /);
});

test("Ctrl+X O allows only the displayed call; a later identical call is asked again", async (t) => {
  const h = harness(t);
  h.deny("first");
  h.press("o", CTRL_X, "y", "o");
  await flush();
  assert.deepEqual(h.outcomes, {}, "only the uninterrupted chord allows");
  h.press(CTRL_X, "o");
  await flush();
  assert.deepEqual(h.outcomes, { first: true });
  assert.equal(h.isOpen(), false);
  h.deny("first");
  await flush();
  assert.equal(h.isOpen(), true);
  h.press(ESCAPE);
  await flush();
  assert.deepEqual(h.outcomes, { first: false });
});

test("the chord accepts kitty-encoded and shifted keys but never repeats or releases", async (t) => {
  const h = harness(t);
  h.deny("a");
  h.press("\x1b[120;5u", "\x1b[120;5:2u", "\x1b[120;5:3u", "\x1b[111u");
  await flush();
  assert.deepEqual(h.outcomes, { a: true });
  h.deny("b");
  h.deny("c");
  h.press("\x1b[27u", "\x1b[27;1:2u", "\x1b[27;1:3u");
  await flush();
  assert.deepEqual(h.outcomes, { a: true, b: false }, "a held Escape blocks one call only");
  h.press(CTRL_X, "O");
  await flush();
  assert.deepEqual(h.outcomes, { a: true, b: false, c: true });
});

test("Escape keeps the call blocked through the shared foreground arbitration", async (t) => {
  const h = harness(t);
  h.deny("a");
  assert.equal(routeForegroundEscape({ sessionManager: h.ctx.sessionManager }, ESCAPE), true);
  await flush();
  assert.deepEqual(h.outcomes, { a: false });
  assert.equal(routeForegroundEscape(h.ctx, ESCAPE), false, "the lease ends with the modal");
});

test("one prompt spans the whole queue, advances FIFO and resets the chord", async (t) => {
  const h = harness(t);
  for (const name of ["a", "b", "c"]) h.deny(name);
  const modal = h.modal();
  assert.match(h.text(), /1 of 3/);
  h.press(CTRL_X, "o");
  await flush();
  assert.equal(h.modal(), modal);
  assert.match(h.text(), /1 of 2/);
  assert.match(h.text(), /│ b /);
  h.press("o", ESCAPE);
  await flush();
  assert.equal(h.modal(), modal);
  h.press(CTRL_X);
  h.deny("d");
  await h.tick(29_999);
  assert.deepEqual(h.prompts, ["start"], "Input stays on while anything is pending");
  h.press("o");
  await flush();
  assert.deepEqual(h.outcomes, { a: true, b: false, c: true }, "an arrival behind the head keeps the chord");
  await h.tick(1);
  assert.deepEqual(h.outcomes, { a: true, b: false, c: true, d: false });
  assert.deepEqual(h.prompts, ["start", "end"]);
});

test("a chord started for an expired call cannot allow the next one", async (t) => {
  const h = harness(t);
  h.deny("a");
  await h.tick(2_000);
  h.deny("b");
  await h.tick(27_999);
  h.press(CTRL_X);
  await h.tick(1);
  h.press("o");
  await flush();
  assert.deepEqual(h.outcomes, { a: false });
  assert.match(h.text(), /│ b /);
});

test("arrows select, Enter confirms, and Keep blocked is the default", async (t) => {
  const h = harness(t);
  const cases = [
    { name: "default", arrows: [], enter: ENTER, allowed: false },
    { name: "up", arrows: [UP, UP], enter: ENTER, allowed: true },
    { name: "up then down", arrows: [UP, DOWN], enter: ENTER, allowed: false },
    { name: "kitty", arrows: ["\x1b[1;1:1A"], enter: "\x1b[13u", allowed: true },
  ];
  for (const { name } of cases) h.deny(name);
  for (const { name, arrows, enter, allowed } of cases) {
    assert.match(h.text(), /→ \[Keep blocked\]/, "every call starts on Keep blocked");
    h.press(...arrows);
    assert.match(h.text(), allowed ? /→ \[Allow once\][^→]*$/ : /→ \[Keep blocked\]/);
    h.press(enter);
    await flush();
    assert.equal(h.outcomes[name], allowed, name);
  }
});

test("a selection or held Enter never carries over to the next call", async (t) => {
  const h = harness(t);
  h.deny("expires", {}, 1_000);
  for (const name of ["aborted", "b", "c"]) h.deny(name);
  h.text();
  h.press(UP);
  await h.tick(1_000);
  h.press(UP, ENTER);
  await flush();
  assert.deepEqual(h.outcomes, { expires: false }, "keys meant for the expired call do not answer an undrawn one");
  assert.match(h.text(), /→ \[Keep blocked\]/);
  h.press(UP, ENTER, "\x1b[13;1:2u", "\x1b[1;1:2A", "\x1b[13;1:3u");
  assert.match(h.text(), /│ b .*→ \[Keep blocked\]/s);
  h.press(ENTER, "\x1b[13;1:2u");
  await flush();
  assert.deepEqual(h.outcomes, { expires: false, aborted: true, b: false });
  assert.match(h.text(), /│ c /);
});

const ALLOW = { x: 5, y: 7 };
const BLOCK = { x: 5, y: 8 };

test("a completed left click on a drawn button answers the call", async (t) => {
  const h = harness(t);
  h.deny("allow");
  h.deny("block");
  for (const cell of [ALLOW, BLOCK]) {
    const row = h.text().split("\n")[cell.y]!;
    assert.match(row, cell === ALLOW ? /\[Allow once\]/ : /\[Keep blocked\]/);
    assert.equal(h.mouse("press", cell)?.handled, true);
    h.mouse("release", cell);
    h.mouse("click", cell);
    await flush();
  }
  assert.deepEqual(h.outcomes, { allow: true, block: false });
});

test("only a left press and click on the same drawn button activates it", async (t) => {
  const h = harness(t);
  h.deny("a");
  h.text();
  const click = (from: { x: number; y: number }, to = from, overrides: Partial<TuiMouseEvent> = {}): void => {
    h.mouse("press", from, overrides);
    h.mouse("click", to, overrides);
  };
  for (const x of [0, 1, 28, 71]) click({ x, y: ALLOW.y }); // Borders, padding and blank cells.
  for (const y of [0, 3, 6, 9]) click({ x: ALLOW.x, y }); // Everything above and below the buttons.
  click(ALLOW, BLOCK);
  click(BLOCK, ALLOW);
  click(ALLOW, ALLOW, { button: "right" });
  click(ALLOW, ALLOW, { height: 11 }); // Bounds of a frame that is no longer drawn.
  h.mouse("click", ALLOW);
  for (const type of ["press", "drag", "release", "move", "wheel"] as const) h.mouse(type, ALLOW);
  await flush();
  assert.deepEqual(h.outcomes, {});
  assert.match(h.text(), /→ \[Keep blocked\]/, "an unfinished press leaves the keyboard default alone");
});

test("a pointer gesture aimed at one call never answers the next", async (t) => {
  const h = harness(t);
  h.deny("expires", {}, 1_000);
  for (const name of ["b", "c"]) h.deny(name);
  h.text();
  await h.tick(999);
  h.mouse("press", ALLOW);
  await h.tick(1);
  h.mouse("click", ALLOW); // The next call is current but not drawn yet.
  h.mouse("press", ALLOW);
  h.text();
  h.mouse("click", ALLOW);
  await flush();
  assert.deepEqual(h.outcomes, { expires: false });

  h.mouse("press", ALLOW);
  h.mouse("click", ALLOW);
  h.text();
  h.mouse("press", ALLOW);
  h.mouse("click", ALLOW);
  await flush();
  assert.deepEqual(h.outcomes, { expires: false, b: true }, "a double-click answers one call");
  assert.match(h.text(), /│ c /);
  await h.tick(499);
  h.mouse("press", ALLOW);
  h.mouse("click", ALLOW);
  await flush();
  assert.deepEqual(h.outcomes, { expires: false, b: true });
  await h.tick(1);
  h.mouse("press", ALLOW);
  h.mouse("click", ALLOW);
  await flush();
  assert.deepEqual(h.outcomes, { expires: false, b: true, c: true });
});

test("an intervening expiry does not let a double-click answer a third call", async t => {
  const h = harness(t);
  h.deny("a");
  h.deny("short", {}, 100);
  h.deny("c");
  h.text();
  h.mouse("press", ALLOW);
  h.mouse("click", ALLOW);
  await h.tick(200);
  assert.match(h.text(), /│ c /);
  h.mouse("press", ALLOW);
  h.mouse("click", ALLOW);
  await flush();
  assert.deepEqual(h.outcomes, { a: true, short: false });
  h.mouse("press", BLOCK);
  h.mouse("click", BLOCK);
  await flush();
  assert.deepEqual(h.outcomes, { a: true, short: false, c: false });
});

test("Enter or a click dispatched ahead of an already-due expiry cannot allow the call", async (t) => {
  const h = harness(t);
  for (const [name, answer] of [
    ["enter", () => h.press(UP, ENTER)],
    ["click", () => h.mouse("click", ALLOW)],
  ] as const) {
    const deadline = Date.now() + TIMEOUT_MS;
    h.deny(name);
    h.text();
    h.mouse("press", ALLOW);
    t.mock.timers.setTime(deadline);
    answer();
    await flush();
    assert.equal(h.outcomes[name], false);
  }
});

test("a key dispatched ahead of an already-due expiry cannot allow the call", async (t) => {
  const h = harness(t);
  h.deny("a");
  t.mock.timers.setTime(TIMEOUT_MS);
  h.press(CTRL_X, "o");
  await flush();
  assert.deepEqual(h.outcomes, { a: false });
});

test("refresh retires elapsed deadlines after a clock jump without waiting on old timers", async t => {
  const h = harness(t);
  h.deny("a");
  h.deny("b");
  t.mock.timers.setTime(TIMEOUT_MS + 500);
  h.deny("c");
  await flush();
  assert.deepEqual(h.outcomes, { a: false, b: false });
  assert.match(h.text(), /1 of 1 {4}30s/);
});

test("aborting the held call advances to the next without approving either", async t => {
  const h = harness(t);
  const turn = new AbortController();
  const held = h.queue.request(h.ctx, { toolName: "read", input: {}, reason: "no", auditorError: false }, TIMEOUT_MS, turn.signal);
  h.deny("b");
  h.press(CTRL_X);
  turn.abort();
  h.press("o");
  assert.equal(await held, false);
  assert.match(h.text(), /│ b /);
  assert.deepEqual(h.outcomes, {});
});

test("showing a waiting call does not restart its deadline", async (t) => {
  const h = harness(t);
  h.deny("a");
  await h.tick(2_000);
  h.deny("b");
  await h.tick(8_000);
  h.press(ESCAPE);
  assert.match(h.text(), /1 of 1 {4}22s/);
  await h.tick(21_999);
  assert.deepEqual(h.outcomes, { a: false });
  await h.tick(1);
  assert.deepEqual(h.outcomes, { a: false, b: false });
});

test("unattended calls expire at their own deadlines", async (t) => {
  const h = harness(t);
  h.deny("a");
  await h.tick(2_000);
  h.deny("b");
  await h.tick(28_000);
  assert.deepEqual(h.outcomes, { a: false });
  assert.match(h.text(), /1 of 1 {4}2s/);
  await h.tick(2_000);
  assert.deepEqual(h.outcomes, { a: false, b: false });
  assert.deepEqual(h.prompts, ["start", "end"]);
});

test("a call that was never displayed still expires", async (t) => {
  const h = harness(t);
  h.deny("a");
  h.deny("hidden", {}, 5_000);
  await h.tick(5_000);
  assert.deepEqual(h.outcomes, { hidden: false });
  assert.match(h.text(), /│ a /);
  assert.match(h.text(), /1 of 1 {4}25s/);
});

test("simultaneous denials expire together", async (t) => {
  const h = harness(t);
  for (const name of ["a", "b", "c"]) h.deny(name);
  await h.tick(29_999);
  assert.deepEqual(h.outcomes, {});
  await h.tick(1);
  assert.deepEqual(h.outcomes, { a: false, b: false, c: false });
  assert.equal(h.isOpen(), false);
});

test("serialized denials each get a full window from their own denial", async (t) => {
  const h = harness(t);
  h.deny("a");
  await h.tick(30_000);
  assert.deepEqual(h.outcomes, { a: false });
  h.deny("b");
  assert.match(h.text(), /1 of 1 {4}30s/);
  await h.tick(29_999);
  assert.deepEqual(h.outcomes, { a: false });
  await h.tick(1);
  assert.deepEqual(h.outcomes, { a: false, b: false });
  assert.deepEqual(h.prompts, ["start", "end", "start", "end"]);
});

for (const ending of ["clear", "host close", "host dispose"] as const) {
  test(`${ending} blocks every pending call and leaves the queue usable`, async (t) => {
    const h = harness(t);
    h.deny("a");
    h.deny("b");
    if (ending === "clear") h.queue.clear();
    else if (ending === "host close") h.closeHost();
    else h.modal().dispose();
    await flush();
    assert.deepEqual(h.outcomes, { a: false, b: false });
    assert.equal(h.isOpen(), false);
    const renders = h.renders();
    await h.tick(TIMEOUT_MS);
    assert.equal(h.renders(), renders, "no countdown outlives the modal");
    h.deny("c");
    h.press(CTRL_X, "o");
    await flush();
    assert.deepEqual(h.outcomes, { a: false, b: false, c: true });
  });
}

test("a host that cannot present the modal denies immediately", async () => {
  const proposal = { toolName: "bash", input: {}, reason: "no", auditorError: false };
  const contexts: unknown[] = [
    undefined,
    {},
    { ui: {} },
    { get ui() { throw new Error("stale"); } },
    { ui: { custom() { throw new Error("stale"); } } },
    { ui: { async custom() { throw new Error("failed"); } } },
    { ui: { async custom() { return undefined; } } }, // Pi's RPC and print modes.
  ];
  const queue = new ToolProtectionOverrideQueue();
  for (const ctx of contexts) assert.equal(await queue.request(ctx, proposal, TIMEOUT_MS), false);
});

test("untrusted text cannot drive the terminal or disguise the operation", (t) => {
  const h = harness(t);
  h.deny("", {
    toolName: "ba\x1b[2Jsh",
    input: { command: "echo \u202etxt.exe\u200b\r\x1b]0;x\x07", timeout: 5, env: { A: "1" } },
    reason: "bad\x1b[31m",
  });
  const text = h.text();
  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e\u200b]/u);
  assert.match(text, /command: echo \\u\{202e\}txt\.exe\\u\{200b\}\\r\\u001b\]0;x\\u0007/);
  assert.match(text, /timeout: 5/);
  assert.match(text, /env: \{"A":"1"\}/);
});

test("long calls disclose truncation, keep every field and fit the terminal", (t) => {
  const h = harness(t);
  h.deny("", {
    input: { content: "界 long line\n".repeat(50_000), path: "src/a.ts" },
    reason: "because ".repeat(500),
  });
  for (const [width, rows] of [[72, 36], [72, 14], [40, 12], [30, 10]] as const) {
    h.terminal.rows = rows;
    const lines = h.modal().render(width);
    assert.ok(lines.length <= rows, `${lines.length} rows fit ${rows}`);
    for (const line of lines) assert.equal(visibleWidth(line), width, line);
    const text = lines.join("\n");
    assert.match(text, /truncated/);
    assert.match(text, /\[Allow once\] +Ctrl\+X O/);
    assert.match(text, /→ \[Keep blocked\] +Esc/);
    if (rows >= 14) assert.match(text, /path: src\/a\.ts/);
  }
});
