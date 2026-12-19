/** Queue timing and modal behavior for tool-protection overrides (#1129). */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { visibleWidth } from "pi-session-host-tui";
import { routeForegroundEscape } from "../src/foreground-escape";
import { ToolProtectionOverrideQueue } from "../src/tool-protection/override";
import type { ToolProtectionOverrideProposal } from "../src/tool-protection/coordinator";

const CTRL_X = "\x18";
const ESCAPE = "\x1b";
const TIMEOUT_MS = 30_000;

interface Modal {
  render(width: number): string[];
  handleInput(data: string): void;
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
    `│ [Ctrl+X O] Allow once    [Esc] Keep blocked${" ".repeat(26)}│`,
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
    assert.match(text, /Ctrl\+X O.*Allow once/);
    assert.match(text, /\[Esc\] Keep blocked/);
    if (rows >= 14) assert.match(text, /path: src\/a\.ts/);
  }
});
