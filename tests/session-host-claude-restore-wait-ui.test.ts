/**
 * #953: the LEFT-roster presentation of the ONE automatic Claude restoration
 * that is waiting for Claude to close the conversation it still reports open.
 *
 * Everything here is frontend only: no process, PTY, filesystem, provider, or
 * Git work. Main is the authority that marks the one waiting row
 * (`restoreWaiting`); the sidebar only draws it.
 *
 * Pinned behaviour:
 * - the waiting card keeps its own title and says `waiting to restore` on its
 *   status line — never `error`, never `(unavailable)` — with the fixed
 *   explanation `Claude still reports it open` as the row directly under it;
 * - both rows are complete at the production card widths (35 columns, and the
 *   34 the scrollbar lane leaves) and stay drawn when the card is collapsed;
 * - the card is exactly one row taller than the same row not waiting, expanded
 *   and collapsed, so the hit map and the height fence stay in step;
 * - a flag on a Pi row, on a Codex row, or on a Claude row this host reports as
 *   live or already settled changes nothing at all;
 * - a waiting row never offers the dedicated Retry, and Enter on it never
 *   dispatches one.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "pi-session-host-tui";
import {
  SIDEBAR_GENERATED_SGR_ALLOWLIST,
  SidebarController,
  type SidebarAction,
  type SidebarControllerOptions,
  type SidebarItem,
} from "../src/session-host/sidebar";

const SGR = /\x1b\[[0-9;]*m/g;
const ALT_LEFT = "\x1b[1;3D";
const SPACE = " ";
const ENTER = "\r";

const WAITING_STATUS = "waiting to restore";
const WAITING_DETAIL = "Claude still reports it open";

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

/** One restored Claude row whose launch is still preparing. */
function claudeStarting(overrides: Partial<SidebarItem> & { id: string }): SidebarItem {
  return makeItem({
    backend: "claude",
    lifecycle: "starting",
    hasLiveProcess: false,
    busy: null,
    pendingInput: null,
    nativeSession: null,
    activity: [],
    ...overrides,
  });
}

/** The same row Main marked as the one restoration it is waiting on. */
function waitingClaude(overrides: Partial<SidebarItem> & { id: string }): SidebarItem {
  return claudeStarting({ restoreWaiting: true, ...overrides });
}

interface Harness {
  controller: SidebarController;
  actions: SidebarAction[];
  baseline: number;
  send(data: string): void;
  focused(): SidebarAction[];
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
    focused: () => actions.slice(harness.baseline).filter((action) => action.type !== "forward"),
  };
  return harness;
}

function assertPaneSafe(lines: string[], cols: number): string[] {
  for (const line of lines) {
    for (const sgr of line.match(SGR) ?? []) {
      assert.ok(SIDEBAR_GENERATED_SGR_ALLOWLIST.has(sgr.slice(2, -1)),
        `unexpected generated SGR ${JSON.stringify(sgr)} in ${JSON.stringify(line)}`);
    }
    const text = line.replace(SGR, "");
    assert.ok(!text.includes("\x1b"), `raw ESC outside generated SGR: ${JSON.stringify(line)}`);
    assert.ok(visibleWidth(text) <= cols, `row wider than pane: ${visibleWidth(text)} > ${cols}`);
  }
  return lines;
}

function view(harness: Harness, cols = 40, rows = 30): string[] {
  return assertPaneSafe(harness.controller.render(cols, rows).lines, cols).map((line) => line.replace(SGR, ""));
}

function cardLines(harness: Harness, cols = 80, rows = 30): string[] {
  const lines = view(harness, cols, rows);
  const header = lines.findIndex((line) => line.includes("Sessions ("));
  const footer = lines.findIndex((line) => line.includes("enter open"));
  assert.ok(header >= 0 && footer > header, `expected a drawn roster between header and footer: ${lines.join("|")}`);
  return lines.slice(header + 1, footer).filter((line) => line.trim() !== "");
}

/** One card row without its two-cell selection marker or padding. */
function row(line: string): string {
  return line.replace(/^[> ] /u, "").trim();
}

function shown(items: SidebarItem[], options: SidebarControllerOptions = {}): Harness {
  const harness = makeController({ initialVisible: false, ...options });
  harness.controller.updateItems(items);
  harness.send(ALT_LEFT); // hidden -> show and focus the roster
  assert.equal(harness.controller.focus, "sidebar");
  harness.controller.select(items[0]!.id);
  view(harness); // draw the cards so a deliberate key acts on what was shown
  harness.baseline = harness.actions.length;
  return harness;
}

test("#953 the waiting row says waiting to restore, not error, with its reason on the next row", () => {
  const harness = shown([waitingClaude({ id: "wait" })]);
  const lines = cardLines(harness);
  const status = lines.findIndex((line) => line.includes(WAITING_STATUS));
  assert.ok(status >= 0, `the status row says so: ${lines.join("|")}`);
  assert.equal(row(lines[status] ?? ""), WAITING_STATUS, "the status row carries nothing else");
  assert.equal(row(lines[status + 1] ?? ""), WAITING_DETAIL, "the fixed explanation is the row directly under it");
  const joined = lines.join("|");
  assert.ok(!joined.includes("error"), `a waiting row is never an error: ${joined}`);
  assert.ok(!joined.includes("(unavailable)"), `a waiting row keeps its own title: ${joined}`);
  assert.ok(!joined.includes("starting"), `the waiting row replaces the lifecycle word: ${joined}`);
  assert.ok(!joined.includes("Retry"), "a waiting row offers no Retry affordance");
});

test("#953 both waiting rows are complete at 35 columns and at the 34 the scrollbar lane leaves", () => {
  for (const cols of [35, 34]) {
    const harness = shown([waitingClaude({ id: "wait" })]);
    const lines = cardLines(harness, cols, 30);
    const status = lines.find((line) => line.includes(WAITING_STATUS));
    const detail = lines.find((line) => line.includes(WAITING_DETAIL));
    assert.equal(row(status ?? ""), WAITING_STATUS, `status row complete at ${cols}: ${status}`);
    assert.equal(row(detail ?? ""), WAITING_DETAIL, `reason row complete at ${cols}: ${detail}`);
    for (const line of [status ?? "", detail ?? ""]) {
      assert.ok(!line.includes("..."), `nothing is ellipsized at ${cols}: ${line}`);
      assert.ok(visibleWidth(line.trimEnd()) <= cols, `the row fits ${cols}: ${line}`);
    }
  }
});

test("#953 the waiting rows stay drawn when the card is collapsed, one row taller either way", () => {
  const waiting = shown([waitingClaude({ id: "wait" })]);
  const plain = shown([claudeStarting({ id: "wait" })]);
  const expandedWaiting = cardLines(waiting);
  const expandedPlain = cardLines(plain);
  assert.equal(expandedWaiting.length, expandedPlain.length + 1,
    `waiting adds exactly one row: ${expandedWaiting.length} vs ${expandedPlain.length}`);

  waiting.send(SPACE);
  plain.send(SPACE);
  const collapsedWaiting = cardLines(waiting);
  const collapsedPlain = cardLines(plain);
  assert.equal(collapsedWaiting.length, collapsedPlain.length + 1,
    `and collapsed too: ${collapsedWaiting.length} vs ${collapsedPlain.length}`);
  assert.ok(collapsedWaiting.some((line) => line.includes(WAITING_STATUS)),
    `the status row survives a collapse: ${collapsedWaiting.join("|")}`);
  assert.ok(collapsedWaiting.some((line) => line.includes(WAITING_DETAIL)),
    `the reason row survives a collapse: ${collapsedWaiting.join("|")}`);
  assert.ok(!collapsedPlain.some((line) => line.includes(WAITING_DETAIL)),
    "an unmarked row draws neither row");
});

test("#953 the flag changes only the one exact Claude row it belongs to", () => {
  const cases: { readonly name: string; readonly item: SidebarItem; readonly waiting: boolean }[] = [
    { name: "claude starting", item: waitingClaude({ id: "claude" }), waiting: true },
    { name: "claude unflagged", item: claudeStarting({ id: "claude" }), waiting: false },
    { name: "codex flagged", item: waitingClaude({ id: "codex", backend: "codex" }), waiting: false },
    { name: "pi flagged", item: waitingClaude({ id: "pi", backend: undefined }), waiting: false },
    { name: "claude alive flagged", item: waitingClaude({ id: "claude", lifecycle: "alive", busy: false, pendingInput: false }), waiting: false },
    { name: "claude live-process flagged", item: waitingClaude({ id: "claude", hasLiveProcess: true }), waiting: false },
    { name: "claude settled flagged", item: waitingClaude({ id: "claude", lifecycle: "exited" }), waiting: false },
  ];
  for (const testCase of cases) {
    const flagged = cardLines(shown([testCase.item]));
    const baseline = cardLines(shown([{ ...testCase.item, restoreWaiting: undefined }]));
    if (testCase.waiting) {
      assert.equal(flagged.length, baseline.length + 1, `${testCase.name} adds exactly one row`);
      assert.ok(baseline.some((line) => line.includes("starting | input unknown")),
        `the same row without the flag keeps its ordinary card: ${baseline.join("|")}`);
    } else {
      assert.deepEqual(flagged, baseline, `${testCase.name} is unchanged`);
    }
    assert.equal(flagged.some((line) => line.includes(WAITING_DETAIL)), testCase.waiting, testCase.name);
  }
});

test("#953 a waiting row never offers or dispatches the dedicated Retry", () => {
  const harness = shown([waitingClaude({
    id: "wait",
    activity: ["Claude still reports this conversation open; it was not restarted."],
  })]);
  assert.deepEqual(harness.focused(), [], "merely drawing the row dispatches nothing");
  harness.send(ENTER);
  assert.deepEqual(harness.focused().filter((action) => action.type === "retry-native-row"), [],
    "a waiting row is never a Retry target");
});

test("#953 two waiting rows and a later Codex row each draw their own card", () => {
  const harness = shown([
    waitingClaude({ id: "a" }),
    waitingClaude({ id: "b" }),
    claudeStarting({ id: "codex", backend: "codex" }),
  ]);
  const lines = cardLines(harness, 35, 40);
  assert.equal(lines.filter((line) => line.includes(WAITING_STATUS)).length, 2,
    `both waiting rows state it: ${lines.join("|")}`);
  assert.equal(lines.filter((line) => line.includes(WAITING_DETAIL)).length, 2);
  assert.equal(lines.filter((line) => line.includes("starting")).length, 1,
    "the Codex row keeps its ordinary starting card");
});
