/**
 * Pure frontend regressions for the dedicated exact-Claude-restore Retry
 * (#912) in SidebarController. Main is the authority that a row is a genuine
 * exact restore whose attempt settled unavailable or stopped, and it marks that
 * one row with `retryNativeRestore`. Everything here is frontend only: no
 * process, PTY, filesystem, config, or Git work.
 *
 * Pinned behaviour:
 * - a flagged unavailable/stopped Claude card visibly offers Retry, and Enter
 *   emits exactly one dedicated `retry-native-row` for that row while the row,
 *   the highlight, the failure reason, and this pane's input ownership all stay
 *   where they were;
 * - an unflagged row, a Pi row, and a Codex row are byte-for-byte unchanged,
 *   even when they carry the flag or the same lifecycle;
 * - one recovery request is outstanding at a time, a second deliberate Enter is
 *   refused rather than stacked, and every ordinary route (navigation, hide,
 *   removal, shutdown) cancels through the retry family's own action;
 * - a failure keeps the row and its affordance, so the operator can retry;
 * - Main's `noteRowReplacement(oldId)` before its in-slot create keeps the
 *   outstanding request alive across the roster update in which the placeholder
 *   briefly leaves its old id, and the existing `completeRowResume` /
 *   `failRowResume` settle it.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  isKittyProtocolActive,
  setKittyProtocolActive,
  visibleWidth,
} from "pi-session-host-tui";
import {
  SIDEBAR_GENERATED_SGR_ALLOWLIST,
  SidebarController,
  type SidebarAction,
  type SidebarControllerOptions,
  type SidebarItem,
} from "../src/session-host/sidebar";

const SGR = /\x1b\[[0-9;]*m/g;
const ALT_LEFT = "\x1b[1;3D";
const ALT_RIGHT = "\x1b[1;3C";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const SPACE = " ";
const KITTY_ENTER_REPEAT = "\x1b[13;1:2u";
const KITTY_ENTER_RELEASE = "\x1b[13;1:3u";

/** The bounded failure reason Main already puts on the row it flags. */
const RESTORE_REASON = "This Claude conversation could not be restored; it was not replaced";

interface Harness {
  controller: SidebarController;
  actions: SidebarAction[];
  baseline: number;
  send(data: string): void;
  since(): SidebarAction[];
  focused(): SidebarAction[];
}

function makeItem(overrides: Partial<SidebarItem> & { id: string }): SidebarItem {
  return {
    label: `label-${overrides.id}`,
    workspace: `/ws/${overrides.id}`,
    agentDir: `/agents/${overrides.id}`,
    lifecycle: "alive",
    busy: false,
    pendingInput: false,
    inputSurface: false,
    activity: [],
    ...overrides,
  };
}

/** One exact Claude restore whose attempt settled unavailable. */
function claudeRestore(overrides: Partial<SidebarItem> & { id: string }): SidebarItem {
  return makeItem({
    backend: "claude",
    lifecycle: "error",
    unavailable: true,
    hasLiveProcess: false,
    busy: null,
    pendingInput: null,
    nativeSession: null,
    activity: [RESTORE_REASON],
    ...overrides,
  });
}

/** The same row Main flagged as its one retriable exact restore. */
function flaggedRestore(overrides: Partial<SidebarItem> & { id: string }): SidebarItem {
  return claudeRestore({ retryNativeRestore: true, ...overrides });
}

function makeController(options: SidebarControllerOptions = {}): Harness {
  const actions: SidebarAction[] = [];
  const controller = new SidebarController({
    ...options,
    onAction: (action: SidebarAction) => actions.push(action),
  });
  const harness: Harness = {
    controller,
    actions,
    baseline: 0,
    send: (data: string) => controller.handleInput(data),
    since: () => actions.slice(harness.baseline),
    focused: () => actions.slice(harness.baseline).filter((action) => action.type !== "forward"),
  };
  return harness;
}

function assertPaneSafe(lines: string[], cols: number): string[] {
  for (const line of lines) {
    for (const sgr of line.match(SGR) ?? []) {
      assert.ok(
        SIDEBAR_GENERATED_SGR_ALLOWLIST.has(sgr.slice(2, -1)),
        `unexpected generated SGR ${JSON.stringify(sgr)} in ${JSON.stringify(line)}`,
      );
    }
    const text = line.replace(SGR, "");
    assert.ok(!text.includes("\x1b"), `raw ESC outside generated SGR: ${JSON.stringify(line)}`);
    assert.ok(visibleWidth(text) <= cols, `row wider than pane: ${visibleWidth(text)} > ${cols}`);
  }
  return lines;
}

/** Renders the focused pane and returns sanitized text lines. */
function view(harness: Harness, cols = 40, rows = 30): string[] {
  return assertPaneSafe(harness.controller.render(cols, rows).lines, cols).map((line) => line.replace(SGR, ""));
}

/**
 * The pane's text with every padded row collapsed to single spaces, so a notice
 * or reason that word-wraps still matches one assertion. Wide on purpose: a row
 * that does not fit is truncated by the renderer instead, which is a different
 * fact the narrow-pane tests assert on purpose.
 */
function plain(harness: Harness, cols = 80, rows = 30): string {
  return view(harness, cols, rows).map((line) => line.replace(/\s+/g, " ").trim()).join(" ");
}

/** The one drawn card's rows, so a test can assert the affordance's place. */
function cardLines(harness: Harness, cols = 80, rows = 30): string[] {
  const lines = view(harness, cols, rows);
  const header = lines.findIndex((line) => line.includes("Sessions ("));
  const footer = lines.findIndex((line) => line.includes("enter open"));
  assert.ok(header >= 0 && footer > header, `expected a drawn roster between header and footer: ${lines.join("|")}`);
  return lines.slice(header + 1, footer).filter((line) => line.trim() !== "");
}

/**
 * A visible sidebar holding exactly one row, highlighted and completely drawn by
 * the last roster render, ready for a deliberate Enter. The action baseline is
 * taken after setup.
 */
function rowHarness(item: SidebarItem, options: SidebarControllerOptions = {}): Harness {
  const harness = makeController({ initialVisible: false, ...options });
  harness.controller.updateItems([item]);
  harness.send(ALT_LEFT); // hidden -> show and focus the roster
  assert.equal(harness.controller.focus, "sidebar");
  // Action rows are last, so walking up from New session lands on the one card.
  harness.send(UP); // New session -> Saved conversations
  harness.send(UP); // Saved conversations -> the row
  assert.equal(harness.controller.selectedId, item.id);
  view(harness); // draw the whole card so Enter is allowed
  harness.baseline = harness.actions.length;
  return harness;
}

function retryRequest(harness: Harness): { requestId: number; id: string } {
  const action = harness.focused().find((candidate) => candidate.type === "retry-native-row");
  assert.ok(action !== undefined && action.type === "retry-native-row",
    `expected retry-native-row, got ${JSON.stringify(harness.focused())}`);
  return { requestId: action.requestId, id: action.id };
}

/**
 * One deliberate pointer activation on the drawn card whose title contains the
 * row's label, at a geometry the last render actually recorded.
 */
function clickCard(harness: Harness, id: string, cols = 60, rows = 30): boolean {
  const lines = view(harness, cols, rows);
  const title = lines.findIndex((line) => line.includes(`label-${id}`));
  assert.ok(title >= 0, `the ${id} card must be completely drawn: ${lines.join("|")}`);
  return harness.controller.activateRosterAt(2, title, cols, rows);
}

/** A visible roster with Main owning input, holding exactly these rows. */
function mainFocusedHarness(items: SidebarItem[], selectedId: string): Harness {
  const harness = makeController({ initialVisible: true });
  harness.controller.updateItems(items);
  harness.controller.select(selectedId);
  view(harness, 60, 30); // the roster must be completely drawn before a return
  harness.send(ALT_RIGHT); // the roster-only return: Main owns input, pane stays open
  assert.equal(harness.controller.focus, "main");
  assert.equal(harness.controller.visible, true, "the roster stays visible under Main focus");
  assert.equal(harness.controller.selectedId, selectedId);
  view(harness, 60, 30);
  harness.baseline = harness.actions.length;
  return harness;
}

// ---------------------------------------------------------------------------
// The flagged row visibly offers Retry, and Enter asks for exactly one action
// ---------------------------------------------------------------------------

test("a flagged unavailable Claude card draws a literal Retry affordance", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  const card = cardLines(harness);
  assert.ok(card.some((line) => line.includes("Retry (enter to retry)")),
    `the card must draw the actionable affordance: ${card.join("|")}`);
  // The failure reason Main already put on the row stays drawn with it.
  assert.ok(card.some((line) => line.includes("could not be restored")),
    `the bounded failure reason stays on the row: ${card.join("|")}`);
});

test("Enter on a flagged unavailable Claude card emits one retry-native-row and changes nothing else", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  assert.equal(request.id, "old");
  assert.deepEqual(harness.focused(), [{ type: "retry-native-row", requestId: request.requestId, id: "old" }],
    "exactly one dedicated retry action, never a select, resume-row, remove, or create");
  assert.equal(harness.controller.focus, "sidebar", "no focus theft: this pane keeps input ownership");
  assert.equal(harness.controller.visible, true);
  assert.equal(harness.controller.selectedId, "old", "the highlighted row is untouched");
  assert.deepEqual(harness.controller.items.map((item) => item.id), ["old"],
    "selecting Retry never makes the original row disappear");
  assert.ok(plain(harness).includes("Retrying this conversation"), "a truthful bounded notice is shown");
  const card = cardLines(harness);
  assert.ok(card.some((line) => line.includes("Retry (enter to retry)")),
    `the affordance is still drawn while the request is outstanding: ${card.join("|")}`);
  assert.ok(card.some((line) => line.includes("could not be restored")),
    `the failure reason is still drawn while the request is outstanding: ${card.join("|")}`);
});

test("Enter on a flagged stopped (exited) Claude card also emits the dedicated action", () => {
  const harness = rowHarness(flaggedRestore({
    id: "stopped",
    lifecycle: "exited",
    unavailable: undefined,
    activity: [],
    nativeSession: { sessionId: "session-stopped", epoch: 1, name: "Stopped" },
  }));
  // A proved stopped row is attached again, so the row says Resume while the
  // action, its pending state, and its settlement stay the dedicated family.
  assert.ok(cardLines(harness).some((line) => line.includes("Resume (enter to resume)")),
    `a proved stopped row offers Resume: ${cardLines(harness).join("|")}`);
  assert.ok(!cardLines(harness).some((line) => line.includes("Retry (")),
    "the unavailable wording is not used on a stopped row");
  harness.send(ENTER);
  const request = retryRequest(harness);
  assert.deepEqual(harness.focused(), [{ type: "retry-native-row", requestId: request.requestId, id: "stopped" }],
    "a flagged stopped row is retriable too, and still through the dedicated action only");
  assert.ok(plain(harness).includes("Opening this conversation"), "a truthful bounded notice is shown");
  assert.equal(harness.controller.focus, "sidebar", "no focus theft while the attach is prepared");
});

test("a flagged Claude row that still owns a live PTY is never offered", () => {
  const harness = rowHarness(flaggedRestore({
    id: "live-pty",
    lifecycle: "exited",
    unavailable: undefined,
    hasLiveProcess: true,
    activity: [],
  }));
  assert.ok(!cardLines(harness).some((line) => line.includes("Retry") || line.includes("Resume (")),
    "a row with an owned process is never drawn as retriable or resumable");
  harness.send(ENTER);
  assert.deepEqual(harness.focused(), [], "the dedicated action is never aimed at an owned process");
  assert.ok(plain(harness).includes("A Claude row cannot be resumed; open New to start one"),
    "the existing exited-Claude refusal is unchanged");
});

test("a collapsed flagged card gives the failure reason its own row", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(SPACE); // collapse the card
  view(harness);
  const collapsed = cardLines(harness);
  const affordance = collapsed.findIndex((line) => line.includes("Retry (enter to retry)"));
  const reason = collapsed.findIndex((line) => line.includes("This Claude conversation could not be restored"));
  assert.ok(affordance >= 0, `the affordance row is drawn: ${collapsed.join("|")}`);
  assert.ok(reason >= 0, `the reason keeps its own row: ${collapsed.join("|")}`);
  assert.ok(collapsed[reason] !== undefined && !collapsed[reason].includes("Retry"),
    "the action label can never consume the reason");
  harness.send(SPACE); // expand again
  view(harness);
  const expanded = cardLines(harness);
  assert.equal(expanded.filter((line) => line.includes("could not be restored")).length, 1,
    "the reason is stated exactly once when the activity rows are drawn");
});

test("a narrow flagged card keeps the diagnostic words in both expansion states", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  // Expanded: the failure reason lives in the card's first activity row.
  const expanded = cardLines(harness, 24, 30);
  assert.ok(expanded.some((line) => line.includes("Retry")),
    `the action stays visible at 24 columns: ${expanded.join("|")}`);
  assert.ok(expanded.some((line) => line.includes("could not be restored")),
    `the diagnostic words stay visible at 24 columns: ${expanded.join("|")}`);
  harness.send(SPACE); // collapsed: the reason has its own row under the action
  const collapsed = cardLines(harness, 24, 30);
  assert.ok(collapsed.some((line) => line.includes("Retry")),
    `the action stays visible when collapsed: ${collapsed.join("|")}`);
  const reason = collapsed.find((line) => line.includes("could not be restored"));
  assert.ok(reason !== undefined,
    `the diagnostic words stay visible when collapsed: ${collapsed.join("|")}`);
  assert.ok(!reason.includes("Retry"),
    "the reason row is its own bounded space, not the tail of the action label");
});

test("a flagged card that fits its full reason keeps that text unchanged", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  const expanded = cardLines(harness, 80, 30);
  assert.ok(expanded.some((line) => line.trim() === RESTORE_REASON),
    `a wide card states the operator's reason verbatim: ${expanded.join("|")}`);
});

test("Enter never acts on a Retry offer the last draw did not show", () => {
  // A degraded-callback line and the Retry line are each one extra row, so the
  // card keeps the SAME key and the SAME expanded height while the offer itself
  // appears. Equal height is not proof that the same action was drawn.
  const harness = rowHarness(claudeRestore({
    id: "old",
    callbackDelivery: { state: "degraded", undelivered: 1 },
  }));
  harness.controller.updateItems([flaggedRestore({ id: "old" })]); // no render between
  harness.send(ENTER);
  harness.send(ENTER);
  assert.deepEqual(harness.focused(), [], "an offer the operator never saw never dispatches");
  view(harness); // a fresh draw shows the offer
  harness.send(ENTER);
  assert.equal(retryRequest(harness).id, "old", "and it acts once it has been drawn");
});

test("a withdrawn Retry offer never falls through to ordinary activation", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  // Same drawn height: the Retry line is replaced by the callback line.
  harness.controller.updateItems([claudeRestore({
    id: "old",
    callbackDelivery: { state: "degraded", undelivered: 1 },
  })]); // offer withdrawn, no render between
  harness.send(ENTER);
  assert.deepEqual(harness.focused(), [],
    "a card whose drawn offer vanished activates nothing at all");
});

// ---------------------------------------------------------------------------
// An explicit return to Main retires the Retry
// ---------------------------------------------------------------------------

test("Alt+Right after a keyboard Retry cancels it and a later completion emits nothing", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.send(ALT_RIGHT); // the operator returns to the current conversation
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"),
    [{ type: "retry-native-row-cancel", requestId: request.requestId }],
    "exactly one cancel for the explicit return");
  assert.equal(harness.controller.focus, "main");
  harness.controller.updateItems([
    flaggedRestore({ id: "old" }),
    makeItem({ id: "new", backend: "claude", lifecycle: "alive", hasLiveProcess: true }),
  ]);
  view(harness, 60, 30);
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), false,
    "a request the operator walked away from never settles");
  assert.deepEqual(harness.focused().filter((action) => action.type === "select"), [],
    "and it never redirects the input the operator just returned");
  harness.send("x");
  assert.deepEqual(harness.since().at(-1), { type: "forward", data: "x" });
});

test("a native-pane return cancels the outstanding Retry the same way", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  assert.equal(harness.controller.focusMainFromNativeClick(), true);
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"),
    [{ type: "retry-native-row-cancel", requestId: request.requestId }]);
  assert.equal(harness.controller.focus, "main");
  harness.controller.updateItems([
    flaggedRestore({ id: "old" }),
    makeItem({ id: "new", backend: "claude", lifecycle: "alive", hasLiveProcess: true }),
  ]);
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), false);
  assert.deepEqual(harness.focused().filter((action) => action.type === "select"), []);
});

test("the Pi exited-row resume path survives an explicit return to Main", () => {
  const harness = rowHarness(makeItem({
    id: "old",
    lifecycle: "exited",
    hasLiveProcess: false,
    busy: null,
    pendingInput: null,
    nativeSession: { sessionId: "session-old", epoch: 1, name: "Old" },
  }));
  harness.send(ENTER);
  const resume = harness.focused().find((action) => action.type === "resume-row");
  assert.ok(resume !== undefined && resume.type === "resume-row");
  harness.send(ALT_RIGHT);
  assert.deepEqual(harness.focused().filter((action) => action.type === "resume-row-cancel"), [],
    "the Pi resume request is left alone, exactly as before");
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"), []);
  harness.controller.updateItems([
    makeItem({
      id: "old",
      lifecycle: "exited",
      hasLiveProcess: false,
      busy: null,
      pendingInput: null,
      nativeSession: { sessionId: "session-old", epoch: 1, name: "Old" },
    }),
    makeItem({ id: "new", lifecycle: "alive", hasLiveProcess: true }),
  ]);
  assert.equal(harness.controller.completeRowResume(resume.requestId, "old", "new"), false,
    "Pi settlement still requires this pane's own focus");
  assert.deepEqual(harness.focused().filter((action) => action.type === "select"), []);
});

test("an automatic in-slot replacement keeps the clicked highlight and leaves a pending Pi resume alone", () => {
  const pi = makeItem({ id: "pi", lifecycle: "exited", hasLiveProcess: false, busy: null, pendingInput: null,
    nativeSession: { sessionId: "session-pi", epoch: 1, name: "Pi" } });
  const harness = rowHarness(pi);
  harness.controller.updateItems([pi, flaggedRestore({ id: "claude" })]);
  view(harness, 60, 30);
  harness.send(ENTER);
  const resume = harness.focused().find((action) => action.type === "resume-row");
  assert.ok(resume !== undefined && resume.type === "resume-row");
  clickCard(harness, "claude", 60, 30);
  assert.equal(harness.controller.selectedId, "claude");
  // Main's automatic Retry fences, replaces the row in its slot, and hands the highlight on.
  harness.controller.noteRowReplacement("claude");
  harness.controller.updateItems([pi, flaggedRestore({ id: "claude-2" })]);
  harness.controller.followRowReplacement("claude-2");
  assert.equal(harness.controller.selectedId, "claude-2");
  assert.deepEqual(harness.focused().filter((action) => action.type === "resume-row-cancel"
    || action.type === "select"), [], "the Pi resume stays pending and nothing is activated");
});

test("a narrow flagged card is still activatable at its drawn height", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }), {});
  harness.send(SPACE); // collapse, so the card is the taller affordance+reason shape
  assert.ok(clickCard(harness, "old", 24, 30), "the drawn card is a valid pointer target");
  const request = retryRequest(harness);
  assert.equal(request.id, "old");
});

// ---------------------------------------------------------------------------
// Unflagged, Pi, and Codex rows are unchanged, even when they carry the flag
// ---------------------------------------------------------------------------

test("an unflagged unavailable Claude row offers nothing and emits nothing", () => {
  const harness = rowHarness(claudeRestore({ id: "old" }));
  assert.ok(!cardLines(harness).some((line) => line.includes("Retry")),
    "an unflagged row advertises an affordance it would refuse");
  harness.send(ENTER);
  assert.deepEqual(harness.focused(), [], "the existing refusal still emits no action");
  assert.ok(plain(harness).includes("This Claude conversation is unavailable; remove it to forget it"),
    "the existing refusal notice is unchanged");
});

test("a flagged Codex row keeps its existing behavior on both states", () => {
  const unavailable = rowHarness(flaggedRestore({ id: "codex", backend: "codex" }));
  assert.ok(!cardLines(unavailable).some((line) => line.includes("Retry")),
    "a Codex row is never a Retry target");
  unavailable.send(ENTER);
  assert.deepEqual(unavailable.focused(), []);
  assert.ok(plain(unavailable).includes("This Codex conversation is unavailable; remove it to forget it"),
    "the existing Codex refusal is unchanged");

  const stopped = rowHarness(flaggedRestore({
    id: "codex-exited",
    backend: "codex",
    lifecycle: "exited",
    unavailable: undefined,
    activity: [],
  }));
  assert.ok(!cardLines(stopped).some((line) => line.includes("Retry")));
  stopped.send(ENTER);
  assert.deepEqual(stopped.focused(), [], "a flagged Codex row never emits the dedicated action");
  assert.ok(plain(stopped).includes("A Codex row cannot be resumed; open New to start one"),
    "the existing exited-Codex refusal is unchanged");
});

test("a flagged Pi row keeps the existing Pi exited-row resume path exactly", () => {
  const harness = rowHarness(flaggedRestore({
    id: "pi",
    backend: undefined,
    lifecycle: "exited",
    unavailable: undefined,
    activity: [],
    nativeSession: { sessionId: "session-pi", epoch: 1, name: "Pi row" },
  }));
  assert.ok(!cardLines(harness).some((line) => line.includes("Retry")),
    "a Pi row never draws the native Retry affordance");
  harness.send(ENTER);
  assert.deepEqual(harness.focused().filter((action) => action.type === "resume-row").length, 1,
    "the Pi exited-row resume request is unchanged");
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row"), [],
    "the flag alone never turns a Pi row into a retry target");
});

test("a flagged but live Claude row is unchanged and still just selects", () => {
  const harness = rowHarness(makeItem({
    id: "live",
    backend: "claude",
    hasLiveProcess: true,
    retryNativeRestore: true,
  }));
  assert.ok(!cardLines(harness).some((line) => line.includes("Retry")),
    "a live row is never drawn as retriable");
  harness.send(ENTER);
  assert.deepEqual(harness.focused(), [{ type: "select", id: "live" }],
    "a live row keeps its ordinary select and focus transfer");
  assert.equal(harness.controller.focus, "main");
});

test("Enter on a flagged card the last render could not show is refused", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  // The flagged card is one row taller, so a pane that cannot show it whole
  // must refuse instead of acting on something the operator cannot see.
  assert.ok(view(harness, 40, 8).some((line) => line.includes("too small")));
  harness.send(ENTER);
  harness.send(ENTER);
  assert.deepEqual(harness.focused(), [], "an invisible flagged card is never retried");
});

test("a held or released Enter on a flagged card emits nothing", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  const previous = isKittyProtocolActive();
  setKittyProtocolActive(true);
  try {
    harness.send(KITTY_ENTER_REPEAT);
    harness.send(KITTY_ENTER_RELEASE);
  } finally {
    setKittyProtocolActive(previous);
  }
  assert.deepEqual(harness.focused(), [], "repeat/release never starts a retry");
});

// ---------------------------------------------------------------------------
// One outstanding request: de-duplication and the retry family's own cancel
// ---------------------------------------------------------------------------

test("a second Enter while the retry is outstanding is refused, and navigation cancels it", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.send(ENTER);
  harness.send(ENTER);
  assert.deepEqual(harness.focused(), [{ type: "retry-native-row", requestId: request.requestId, id: "old" }],
    "no retry storm: three deliberate Enters still produce exactly one request");
  assert.ok(plain(harness).includes("already starting"), "the refusal is a bounded notice");
  harness.send(DOWN); // navigate away
  assert.deepEqual(harness.focused().at(-1), { type: "retry-native-row-cancel", requestId: request.requestId },
    "the retry family cancels through its own action, never resume-row-cancel");
});

test("hiding the roster cancels the outstanding retry with its own action", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.send(ALT_LEFT); // visible sidebar focus -> hide, return to main
  assert.deepEqual(harness.focused().find((action) => action.type === "retry-native-row-cancel"),
    { type: "retry-native-row-cancel", requestId: request.requestId });
  assert.deepEqual(harness.focused().filter((action) => action.type === "resume-row-cancel"), [],
    "hiding never cancels through the resume family's action");
  assert.equal(harness.controller.visible, false);
  assert.equal(harness.controller.focus, "main");
});

test("a deliberate removal of the flagged row cancels the outstanding retry first", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.baseline = harness.actions.length;
  harness.send("d");
  assert.deepEqual(harness.focused()[0], { type: "retry-native-row-cancel", requestId: request.requestId },
    "the outstanding retry is cancelled first");
  assert.equal(harness.focused().at(-1)?.type, "remove",
    "the existing removal path still runs, after the cancellation");
});

test("a backend selection supersedes the outstanding retry", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.select("somewhere-else");
  assert.deepEqual(harness.focused().at(-1), { type: "retry-native-row-cancel", requestId: request.requestId });
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), false);
  assert.equal(harness.controller.focus, "sidebar", "a cancelled retry never transfers focus");
});

// ---------------------------------------------------------------------------
// Failure keeps the row and the affordance, so the operator can retry
// ---------------------------------------------------------------------------

test("failRowResume keeps the flagged row and its affordance so the failure can be retried", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.failRowResume(request.requestId + 1, "stale failure");
  assert.ok(!plain(harness).includes("stale failure"), "a stale failure is fenced");
  harness.controller.failRowResume(request.requestId, "That conversation could not be restored again; the row was kept.");
  assert.deepEqual(harness.controller.items.map((item) => item.id), ["old"], "the placeholder is kept");
  assert.equal(harness.controller.focus, "sidebar", "a failure never moves focus");
  assert.ok(plain(harness).includes("could not be restored again"), "the failure is stated");
  const card = cardLines(harness);
  assert.ok(card.some((line) => line.includes("Retry (enter to retry)")),
    `the affordance survives the failure so the row is retriable: ${card.join("|")}`);
  harness.baseline = harness.actions.length;
  harness.send(ENTER);
  const second = retryRequest(harness);
  assert.notEqual(second.requestId, request.requestId, "a retried request is a fresh request id");
  assert.deepEqual(harness.focused(), [{ type: "retry-native-row", requestId: second.requestId, id: "old" }]);
});

test("an unfenced retry cancels once its row really leaves the roster", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.updateItems([]);
  assert.deepEqual(harness.focused().at(-1), { type: "retry-native-row-cancel", requestId: request.requestId },
    "without Main's fence, the vanished placeholder retires the request");
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), false);
});

// ---------------------------------------------------------------------------
// Main's in-slot replacement window: noteRowReplacement before the create
// ---------------------------------------------------------------------------

test("noteRowReplacement before Main's create keeps the outstanding Retry alive across the placeholder leaving", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.noteRowReplacement("old");
  // The manager update in which the placeholder briefly leaves its old id.
  harness.controller.updateItems([]);
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"), [],
    "Main's own fence means this roster update is its replacement window, not a cancel");
  assert.equal(harness.controller.focus, "sidebar", "the fenced disappearance never steals focus");
  assert.equal(harness.controller.visible, true);
  // The ready notification arrives with the live replacement.
  harness.controller.updateItems([makeItem({
    id: "new",
    backend: "claude",
    lifecycle: "alive",
    hasLiveProcess: true,
  })]);
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"), [],
    "the request stays outstanding until Main settles it");
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), true);
  assert.equal(harness.controller.focus, "main");
  assert.equal(harness.controller.selectedId, "new");
  assert.deepEqual(harness.focused().at(-1), { type: "select", id: "new" });
});

test("the fence holds across several interim roster updates of one create", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.noteRowReplacement("old");
  harness.controller.updateItems([]);
  harness.controller.updateItems([makeItem({
    id: "old",
    backend: "claude",
    lifecycle: "starting",
    unavailable: undefined,
    hasLiveProcess: false,
    busy: null,
    pendingInput: null,
    activity: [],
  })]);
  harness.controller.updateItems([]);
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"), [],
    "no interim update of the fenced create retires the request");
  harness.controller.updateItems([makeItem({
    id: "new",
    backend: "claude",
    lifecycle: "alive",
    hasLiveProcess: true,
  })]);
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), true);
});

test("clearRowReplacement returns the fenced retry to the ordinary rule", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.noteRowReplacement("old");
  harness.controller.clearRowReplacement("old");
  harness.controller.updateItems([]);
  assert.deepEqual(harness.focused().at(-1), { type: "retry-native-row-cancel", requestId: request.requestId },
    "a withdrawn fence means the replacement did not happen");
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), false);
});

test("a fenced retry still requires an actual live child and its own request id", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.noteRowReplacement("old");
  harness.controller.updateItems([]);
  assert.equal(harness.controller.completeRowResume(request.requestId + 999, "old", "new"), false,
    "a stale request id never settles the fenced request");
  assert.equal(harness.controller.completeRowResume(request.requestId, "other", "new"), false,
    "a mismatched old id never settles the fenced request");
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "ghost"), false,
    "a replacement that is not a listed live child never settles it");
  assert.deepEqual(harness.focused().filter((action) => action.type === "select"), [],
    "a refused settlement emits no select");
  assert.equal(harness.controller.focus, "sidebar", "a refused settlement never transfers focus");
  harness.controller.failRowResume(request.requestId, "That conversation could not be restored again.");
  assert.deepEqual(harness.focused().filter((action) => action.type === "select"), []);
  assert.deepEqual(harness.controller.items.map((item) => item.id), [],
    "a failed fenced retry removes nothing");
});

test("the Pi exited-row resume path is unchanged by the retry fence", () => {
  const harness = rowHarness(makeItem({
    id: "old",
    lifecycle: "exited",
    hasLiveProcess: false,
    busy: null,
    pendingInput: null,
    nativeSession: { sessionId: "session-old", epoch: 1, name: "Old" },
  }));
  harness.send(ENTER);
  const resume = harness.focused().find((action) => action.type === "resume-row");
  assert.ok(resume !== undefined && resume.type === "resume-row", "the Pi resume request is unchanged");
  // The unfenced placeholder vanishing still retires the pending resume exactly
  // as before, and never through the retry family's action.
  harness.controller.updateItems([]);
  assert.deepEqual(harness.focused().at(-1), { type: "resume-row-cancel", requestId: resume.requestId });
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"), []);
});

// ---------------------------------------------------------------------------
// The operator's highlight survives Main's replacement gap
// ---------------------------------------------------------------------------

test("a fenced gap keeps the highlight so a restored placeholder is retriable without navigation", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.noteRowReplacement("old");
  harness.controller.updateItems([]); // the placeholder briefly leaves its old id
  assert.equal(harness.controller.focus, "sidebar", "the gap never moves focus");
  assert.equal(harness.controller.visible, true);
  // Main restores the SAME failed placeholder under the same id.
  harness.controller.updateItems([flaggedRestore({ id: "old" })]);
  assert.equal(harness.controller.selectedId, "old",
    "the original card is highlighted again with no navigation");
  harness.controller.failRowResume(request.requestId, "That conversation could not be restored again.");
  assert.equal(harness.controller.selectedId, "old", "the failure keeps that highlight");
  assert.ok(cardLines(harness).some((line) => line.includes("Retry (enter to retry)")),
    "and the row is still offered");
  harness.baseline = harness.actions.length;
  view(harness); // draw the restored card before a deliberate Enter may act
  harness.send(ENTER);
  const second = retryRequest(harness);
  assert.notEqual(second.requestId, request.requestId, "a retried request is a fresh request id");
  assert.deepEqual(harness.focused(), [{ type: "retry-native-row", requestId: second.requestId, id: "old" }]);
});

test("navigation during the gap supersedes the gap highlight", () => {
  const harness = makeController({ initialVisible: false });
  harness.controller.updateItems([flaggedRestore({ id: "old" }), claudeRestore({ id: "other" })]);
  harness.send(ALT_LEFT);
  harness.send(UP);
  harness.send(UP);
  harness.send(UP);
  assert.equal(harness.controller.selectedId, "old");
  view(harness, 60, 30);
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.noteRowReplacement("old");
  harness.controller.updateItems([claudeRestore({ id: "other" })]);
  harness.send(DOWN); // the operator chooses another card inside the gap
  harness.controller.updateItems([
    claudeRestore({ id: "other" }),
    flaggedRestore({ id: "old" }),
  ]);
  assert.notEqual(harness.controller.selectedId, "old",
    "a restored placeholder never yanks the highlight back over the operator's choice");
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), false,
    "the superseded request never settles");
});

// ---------------------------------------------------------------------------
// A newer pointer choice retires the outstanding request
// ---------------------------------------------------------------------------

test("clicking another card during the gap retires the retry so a late completion emits nothing", () => {
  const harness = makeController({ initialVisible: false });
  harness.controller.updateItems([flaggedRestore({ id: "old" }), claudeRestore({ id: "other" })]);
  harness.send(ALT_LEFT);
  harness.send(UP);
  harness.send(UP);
  harness.send(UP);
  assert.equal(harness.controller.selectedId, "old");
  view(harness, 60, 30);
  harness.baseline = harness.actions.length;
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.noteRowReplacement("old");
  harness.controller.updateItems([claudeRestore({ id: "other" })]);
  assert.equal(clickCard(harness, "other", 60, 30), true, "the other card is a valid pointer target");
  assert.deepEqual(harness.focused().find((action) => action.type === "retry-native-row-cancel"),
    { type: "retry-native-row-cancel", requestId: request.requestId },
    "a click on another card supersedes the request even though that card activates nothing");
  assert.equal(harness.controller.selectedId, "other", "the newer choice stays highlighted");
  assert.equal(harness.controller.focus, "sidebar");
  // The replacement now becomes ready under a new id: the late completion is refused.
  harness.controller.updateItems([
    claudeRestore({ id: "other" }),
    makeItem({ id: "new", backend: "claude", lifecycle: "alive", hasLiveProcess: true }),
  ]);
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), false);
  assert.deepEqual(harness.focused().filter((action) => action.type === "select"), [],
    "a retired request never selects over the operator's newer choice");
  assert.equal(harness.controller.focus, "sidebar", "and never transfers focus to Main");
});

// ---------------------------------------------------------------------------
// A pointer-started Retry never takes Main's input
// ---------------------------------------------------------------------------

test("a pointer Retry keeps Main's input while it is outstanding and on failure", () => {
  const harness = mainFocusedHarness([flaggedRestore({ id: "old" })], "old");
  assert.equal(clickCard(harness, "old", 60, 30), true);
  const request = retryRequest(harness);
  assert.equal(harness.controller.focus, "main",
    "selecting Retry with the pointer never takes input from the active conversation");
  harness.send("x");
  assert.deepEqual(harness.since().at(-1), { type: "forward", data: "x" },
    "input still goes to Main while the request is outstanding");
  harness.controller.failRowResume(request.requestId, "That conversation could not be restored again.");
  assert.equal(harness.controller.focus, "main", "a failed Retry leaves focus with Main");
  assert.ok(plain(harness, 60, 30).includes("could not be restored again"),
    "the failure is still stated on the visible roster");
  harness.send("y");
  assert.deepEqual(harness.since().at(-1), { type: "forward", data: "y" },
    "input still goes to Main after the failure");
});

test("a pointer Retry transfers input ownership only on a still-current successful settlement", () => {
  const harness = mainFocusedHarness([flaggedRestore({ id: "old" })], "old");
  assert.equal(clickCard(harness, "old", 60, 30), true);
  const request = retryRequest(harness);
  assert.equal(harness.controller.focus, "main");
  harness.controller.updateItems([
    flaggedRestore({ id: "old" }),
    makeItem({ id: "new", backend: "claude", lifecycle: "alive", hasLiveProcess: true }),
  ]);
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), true);
  assert.equal(harness.controller.focus, "main");
  assert.equal(harness.controller.selectedId, "new");
  assert.deepEqual(harness.focused().at(-1), { type: "select", id: "new" });
  harness.send("z");
  assert.deepEqual(harness.since().at(-1), { type: "forward", data: "z" });
});

test("a pointer Resume on a flagged stopped Claude row never takes Main's input", () => {
  const harness = mainFocusedHarness([flaggedRestore({
    id: "stopped",
    lifecycle: "exited",
    unavailable: undefined,
    activity: [],
    nativeSession: { sessionId: "session-stopped", epoch: 1, name: "Stopped" },
  })], "stopped");
  assert.equal(clickCard(harness, "stopped", 60, 30), true);
  const request = retryRequest(harness);
  assert.equal(harness.controller.focus, "main",
    "a stopped row is no different: the pointer never takes input before admission");
  harness.send("x");
  assert.deepEqual(harness.since().at(-1), { type: "forward", data: "x" });
  harness.controller.failRowResume(request.requestId, "That conversation could not be attached again.");
  assert.equal(harness.controller.focus, "main", "a failed pointer Retry leaves input with Main");
  harness.send("y");
  assert.deepEqual(harness.since().at(-1), { type: "forward", data: "y" });
});

test("a pointer Retry keeps Main's focus across every gap of one create", () => {
  const harness = mainFocusedHarness([flaggedRestore({ id: "old" })], "old");
  assert.equal(clickCard(harness, "old", 60, 30), true);
  const request = retryRequest(harness);
  harness.controller.noteRowReplacement("old");
  harness.controller.updateItems([]); // the placeholder briefly leaves its old id
  assert.equal(harness.controller.focus, "main", "the first gap never takes Main's input");
  // The row comes back mid-create in a new state, then leaves its id again.
  harness.controller.updateItems([makeItem({
    id: "old",
    backend: "claude",
    lifecycle: "starting",
    hasLiveProcess: false,
    busy: null,
    pendingInput: null,
    activity: [],
  })]);
  assert.equal(harness.controller.focus, "main", "nor does the row returning mid-create");
  // The interim `starting` card is redrawn while the request is still
  // outstanding: activating it must do nothing at all.
  const interimActions = harness.focused().length;
  assert.equal(clickCard(harness, "old", 60, 30), true, "the interim card is a valid pointer target");
  assert.equal(harness.focused().length, interimActions,
    "an interim card of the pending row never selects and never stacks a request");
  assert.equal(harness.controller.focus, "main", "and it never takes Main's input");
  assert.ok(plain(harness, 60, 30).includes("already starting"),
    "the refusal is a bounded notice");
  harness.controller.updateItems([]); // a second gap of the SAME create
  assert.equal(harness.controller.focus, "main",
    "the request-scoped fence covers every gap, not just the first disappearance");
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"), [],
    "the request stays outstanding until Main settles it");
  assert.deepEqual(harness.focused().filter((action) => action.type === "visibility"), [],
    "and no gap reshows or refocuses the pane");
  harness.controller.updateItems([
    makeItem({ id: "new", backend: "claude", lifecycle: "alive", hasLiveProcess: true }),
  ]);
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), true,
    "the fenced request still settles");
  assert.deepEqual(harness.focused().at(-1), { type: "select", id: "new" });
});

test("a pointer Retry cancels when the roster is hidden", () => {
  const harness = mainFocusedHarness([flaggedRestore({ id: "old" })], "old");
  assert.equal(clickCard(harness, "old", 60, 30), true);
  const request = retryRequest(harness);
  harness.controller.updateItems([
    flaggedRestore({ id: "old" }),
    makeItem({ id: "new", backend: "claude", lifecycle: "alive", hasLiveProcess: true }),
  ]);
  // From Main focus the toggle first brings focus back to the roster (the
  // request stays outstanding); a second toggle hides the pane.
  harness.send(ALT_LEFT);
  assert.equal(harness.controller.focus, "sidebar");
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"), [],
    "taking focus back never retires the request");
  harness.send(ALT_LEFT); // hide the roster
  assert.deepEqual(harness.focused().find((action) => action.type === "retry-native-row-cancel"),
    { type: "retry-native-row-cancel", requestId: request.requestId });
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), false,
    "a hidden roster never settles a request");
});

test("Alt+Right retires the Retry even when a stale draw blocks the focus move", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  harness.send(ENTER);
  const request = retryRequest(harness);
  // The roster changes without a redraw, so the return chord cannot move focus.
  harness.controller.updateItems([flaggedRestore({ id: "old" }), flaggedRestore({ id: "sibling" })]);
  harness.send(ALT_RIGHT);
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row-cancel"),
    [{ type: "retry-native-row-cancel", requestId: request.requestId }],
    "the explicit return still retires the request, even with a stale draw");
  assert.equal(harness.controller.focus, "sidebar", "the focus move itself stays draw-fenced");
  harness.controller.updateItems([
    flaggedRestore({ id: "old" }),
    flaggedRestore({ id: "sibling" }),
    makeItem({ id: "new", backend: "claude", lifecycle: "alive", hasLiveProcess: true }),
  ]);
  view(harness, 60, 30);
  assert.equal(harness.controller.completeRowResume(request.requestId, "old", "new"), false);
  assert.deepEqual(harness.focused().filter((action) => action.type === "select"), [],
    "and the later completion can never select over the operator's return command");
});

test("a failure notice never hides a Retry card the pane already showed", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  view(harness, 35, 10); // this pane fits the whole expanded card
  harness.baseline = harness.actions.length;
  harness.send(ENTER);
  const request = retryRequest(harness);
  harness.controller.failRowResume(request.requestId,
    "That Claude conversation could not be restored again; the row was kept for another deliberate try.");
  // At the same geometry the complete card — affordance and reason included —
  // keeps its place; only the separate notice is deferred.
  const tight = view(harness, 35, 10);
  assert.ok(!tight.some((line) => line.includes("too small")),
    `the card the pane already fit stays drawn: ${tight.join("|")}`);
  assert.ok(tight.some((line) => line.includes("Retry")),
    `the affordance stays visible: ${tight.join("|")}`);
  // The notice is retained in state and renders as soon as there is room.
  assert.ok(plain(harness, 35, 16).includes("could not be restored again"),
    `the notice is deferred, not lost: ${plain(harness, 35, 16)}`);
  view(harness, 35, 10);
  harness.baseline = harness.actions.length;
  harness.send(ENTER);
  const second = retryRequest(harness);
  assert.notEqual(second.requestId, request.requestId,
    "the same geometry retries again, with no navigation and no resizing");
});

test("an unwrappable failure notice never hides the Retry card or its hit map", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  view(harness, 35, 10);
  harness.baseline = harness.actions.length;
  harness.send(ENTER);
  const request = retryRequest(harness);
  // 48 characters with no break opportunity: wider than this 35-column pane, so
  // the notice cannot be word-wrapped here at all.
  harness.controller.failRowResume(request.requestId,
    "unbreakablerestorationfailurereasoncodethatislng");
  const tight = view(harness, 35, 10);
  assert.ok(!tight.some((line) => line.includes("too small")),
    `the card survives an unwrappable notice: ${tight.join("|")}`);
  assert.ok(tight.some((line) => line.includes("Retry")),
    `the affordance stays visible: ${tight.join("|")}`);
  // The notice is kept in state, not dropped: a pane that can wrap it draws it.
  assert.ok(plain(harness, 60, 10).includes("unbreakablerestorationfailure"),
    "the notice renders once the pane can wrap it");
  // The drawn hit regions survive too: a pointer press on the drawn card is a
  // valid target and emits exactly one fresh request at this geometry.
  harness.baseline = harness.actions.length;
  assert.equal(clickCard(harness, "old", 35, 10), true, "the drawn card is still a pointer target");
  const second = retryRequest(harness);
  assert.notEqual(second.requestId, request.requestId, "the pointer press starts a fresh request");
  assert.equal(harness.focused().filter((action) => action.type === "retry-native-row").length, 1,
    "exactly one action for that press");
  // And the keyboard path at the same geometry, once that request is settled.
  harness.controller.failRowResume(second.requestId,
    "unbreakablerestorationfailurereasoncodethatislng");
  view(harness, 35, 10);
  harness.baseline = harness.actions.length;
  harness.send(ENTER);
  const third = retryRequest(harness);
  assert.notEqual(third.requestId, second.requestId,
    "keyboard activation still works at the same geometry");
});

test("an unrelated unwrappable notice keeps its existing fallback at the same size", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  view(harness, 35, 10);
  harness.baseline = harness.actions.length;
  harness.send(ENTER);
  const request = retryRequest(harness);
  assert.equal(request.id, "old");
  // A host notice with nothing to do with this row's Retry: the card-priority
  // exception must not silence it, so the pane keeps its previous truthful
  // fallback instead of quietly hiding the message. 48 characters with no break
  // opportunity, wider than this 35-column pane.
  harness.controller.showError("unbreakablerestorationfailurereasoncodethatislng");
  const unrelated = view(harness, 35, 10);
  assert.ok(unrelated.some((line) => line.includes("too small")),
    `the unrelated notice keeps the prior fallback: ${unrelated.join("|")}`);
  assert.ok(!unrelated.some((line) => line.includes("Retry")),
    "no card is smuggled back into a pane that fell back");
  // The same word as THIS row's own Retry failure does get the card's place back.
  harness.controller.failRowResume(request.requestId,
    "unbreakablerestorationfailurereasoncodethatislng");
  const own = view(harness, 35, 10);
  assert.ok(!own.some((line) => line.includes("too small")) && own.some((line) => line.includes("Retry")),
    `this row's own Retry failure keeps the card: ${own.join("|")}`);
  // ...but any later notice retires that tag, restoring the prior fallback.
  harness.controller.showError("unbreakablerestorationfailurereasoncodethatislng");
  const superseded = view(harness, 35, 10);
  assert.ok(superseded.some((line) => line.includes("too small")),
    `a later notice clears the tag: ${superseded.join("|")}`);
});

test("the Retry notice exception is scoped to the row whose Retry failed", () => {
  const harness = rowHarness(flaggedRestore({ id: "old" }));
  view(harness, 35, 10);
  harness.baseline = harness.actions.length;
  harness.send(ENTER);
  const request = retryRequest(harness);
  assert.equal(request.id, "old");
  harness.controller.failRowResume(request.requestId,
    "unbreakablerestorationfailurereasoncodethatislng");
  const own = view(harness, 35, 10);
  assert.ok(!own.some((line) => line.includes("too small")) && own.some((line) => line.includes("Retry")),
    `the tagged row keeps its card: ${own.join("|")}`);
  // A roster update moves the highlight off the tagged row without touching the
  // notice. The notice is still in state — a pane that can wrap it draws it —
  // but it is no longer THIS highlighted card's own Retry failure, so the pane
  // keeps its existing fallback.
  harness.controller.updateItems([flaggedRestore({ id: "other" })]);
  assert.notEqual(harness.controller.selectedId, "old",
    "the highlighted card is no longer the row whose Retry failed");
  assert.ok(plain(harness, 60, 10).includes("unbreakablerestorationfailure"),
    "the notice is still on screen");
  const otherRow = view(harness, 35, 10);
  assert.ok(otherRow.some((line) => line.includes("too small")),
    `the exception is row-scoped: ${otherRow.join("|")}`);
});
