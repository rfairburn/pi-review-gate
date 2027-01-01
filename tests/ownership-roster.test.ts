/**
 * Roster ownership tests: the left roster's interaction owner and the smaller
 * owners it is made of, each driven through the capabilities the Sidebar lends.
 *
 * Every frame a gesture or key acts on is one the owner really drew, so a stale
 * frame here is an earlier frame kept across a later change. The last part
 * drives the public Sidebar, where a frozen target meets a changed roster.
 * Everything is an in-memory DTO: no process, network, clock, or platform path
 * is involved.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import { SidebarController, type SidebarAction } from "../src/session-host/sidebar";
import {
  RosterInteraction,
  drawnRosterIdentity,
  type PaneHit,
  type RosterScene,
} from "../src/session-host/sidebar-roster-interaction";
import { RosterMove } from "../src/session-host/sidebar-roster-move";
import {
  REMOTE_EDIT_NO_NATIVE_NOTICE,
  REMOTE_EDIT_NO_RUN_NOTICE,
  REMOTE_EDIT_STALE_NOTICE,
  REMOTE_EDIT_TARGET_CHANGED_NOTICE,
  REMOTE_EDIT_UNSUPPORTED_NOTICE,
  isRemotePiNameTargetCurrent,
  remoteNameRefusal,
  remotePiNameTarget,
} from "../src/session-host/sidebar-roster-names";
import { RosterRecovery } from "../src/session-host/sidebar-roster-recovery";
import {
  projectRoster,
  readSessionOrder,
  remoteRosterEntryKey,
  sessionCardId,
  type RosterEntry,
} from "../src/session-host/sidebar-roster-rows";
import type {
  SidebarItem,
  SidebarRemoteRosterRow,
  SidebarRosterAction,
} from "../src/session-host/sidebar-roster-types";
import { RosterViewport, type DrawnRoster } from "../src/session-host/sidebar-roster-viewport";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const HELD_ENTER = "\x1b[13;1:2u";
const ESC = "\x1b";
const COLS = 60;
const TALL = 60;

function item(id: string, overrides: Partial<SidebarItem> = {}): SidebarItem {
  return {
    id, label: `title ${id}`, workspace: `ws-${id}`, agentDir: "agents", lifecycle: "alive", hasLiveProcess: true,
    busy: false, pendingInput: false, inputSurface: false, activity: [], backgroundTasks: 0, backgroundShells: 0,
    ...overrides,
  };
}

/** A row Main marked as reopenable: it holds no process and offers Retry. */
function retryable(id: string, overrides: Partial<SidebarItem> = {}): SidebarItem {
  return item(id, { lifecycle: "error", hasLiveProcess: false, unavailable: true, retryNativeRestore: true, ...overrides });
}

function remoteRow(id: string, overrides: Partial<SidebarRemoteRosterRow> = {}): SidebarRemoteRosterRow {
  return {
    id, label: `remote ${id}`, workspace: "owner-ws", lifecycle: "alive", hasLiveProcess: true, busy: false,
    pendingInput: false, inputSurface: false, activity: [], nativeSession: { sessionId: `native-${id}`, epoch: 1, name: "n" },
    backgroundTasks: 0, backgroundShells: 0, activeTasks: 0, activeShells: 0, ...overrides,
  } as SidebarRemoteRosterRow;
}

function peerHost(rows: readonly SidebarRemoteRosterRow[], overrides: Partial<PeerUiHost> = {}): PeerUiHost {
  return {
    id: "h1", label: "studio", host: "192.0.2.5", port: 8443, state: "connected", fingerprint: "SHA256:h1", message: null,
    reconnectSuppressed: false, previouslyConnected: true, renameSupported: true,
    roster: { state: "current", rows, hostRunId: "run-1" }, ...overrides,
  };
}

/** One roster owner with recorded effects, in the exact order they happened. */
function roster(rows: readonly SidebarItem[] = [], start: { readonly hosts?: readonly PeerUiHost[]; readonly order?: () => unknown } = {}) {
  const log: string[] = [];
  const actions: SidebarRosterAction[] = [];
  const state = { hosts: start.hosts ?? [], focus: "sidebar" as RosterScene["focus"], visible: true, besidePane: false };
  let requests = 0;
  let onEmit: ((action: SidebarRosterAction) => void) | undefined;
  const owner = new RosterInteraction({
    emit: (action) => {
      actions.push(action);
      log.push(`emit ${action.type} from ${state.focus}`);
      onEmit?.(action);
    },
    invalidate: () => log.push("invalidate"),
    transition: (next) => {
      log.push(`to ${next.to}${"id" in next ? ` ${next.id}` : ""}`);
      if (next.to === "main") state.focus = "main";
      if (next.to === "roster" || next.to === "vacated") state.focus = "sidebar";
    },
    nextRequestId: () => ++requests,
    hosts: () => state.hosts,
    settingsOffered: () => false,
    rowsAccepted: (accepted) => log.push(`accepted ${accepted.map(({ id }) => id).join()}`),
    sessionOrder: start.order,
    paint: () => "",
    renderTooSmall: () => ({ lines: ["too small"] }),
  });
  const scene = (): RosterScene => ({ visible: state.visible, focus: state.focus, besidePane: state.besidePane });
  const draw = (size: { readonly cols?: number; readonly rows?: number } = {}): { readonly shown: DrawnRoster; readonly text: string } => {
    const { lines } = owner.render({
      cols: size.cols ?? COLS, rows: size.rows ?? TALL, focus: state.focus, mainOwner: undefined,
      toggleLabel: "Alt+Left", returnLabel: "Alt+Right", alert: () => [],
    });
    const shown = owner.drawn;
    assert.ok(shown, "a render records what it drew");
    return { shown, text: lines.join("\n") };
  };
  owner.replaceItems(rows);
  log.length = 0;
  return {
    owner, state, actions, log, scene, draw,
    highlighted: (): string | undefined => owner.highlightedItem?.id,
    onEmit: (handler: (action: SidebarRosterAction) => void) => { onEmit = handler; },
    /** Chooses one local row and draws it, as the operator would see it. */
    standOn: (id: string) => { owner.choose(id); return draw(); },
    press: (shown: DrawnRoster, at: PaneHit, latest = false): boolean => {
      const press = owner.pressAt(shown, at, scene(), latest);
      return press !== undefined && owner.activate(press.target);
    },
    drag: (shown: DrawnRoster, at: PaneHit) => owner.dragPress(shown, at, scene()),
    begin: (shown: DrawnRoster, at: PaneHit) => owner.beginPress(shown, at, scene()),
    finish: (shown: DrawnRoster, at: PaneHit) => owner.finishPress(shown, at, scene()),
  };
}

function at(shown: DrawnRoster, row: number, column = 2): PaneHit {
  return { column, row, cols: shown.cols, rows: shown.rows };
}

/** A point on one drawn entry: its first row, or another row of the same card. */
function on(shown: DrawnRoster, key: string, offset = 0): PaneHit {
  const drawn = shown.entries.get(key);
  assert.ok(drawn, `${key} is drawn`);
  return at(shown, drawn.row + offset);
}

const local = (id: string): string => `item:${id}`;
const drawnKeys = (shown: DrawnRoster): string[] => [...shown.entries.keys()].filter((key) => /^(item|remote):/.test(key));

// --- Stale input: a drawn row is the only thing input may act on. ------------

test("a row replaced after it was drawn refuses the click, the frozen target, and Enter", () => {
  const h = roster([item("a"), item("b")]);
  const { shown } = h.standOn("a");
  const press = h.owner.pressAt(shown, on(shown, local("a")), h.scene(), false);
  assert.ok(press);
  assert.equal(h.owner.stillNames(press.target), true);

  // The same id now names a stopped conversation at the same height and order.
  h.owner.replaceItems([item("a", { lifecycle: "exited", hasLiveProcess: false }), item("b")]);
  assert.equal(h.owner.pressAt(shown, on(shown, local("a")), h.scene(), false), undefined);
  assert.equal(h.owner.stillNames(press.target), false);
  assert.equal(h.owner.activate(press.target), false);
  assert.deepEqual(h.actions, [], "nothing was opened or resumed");

  // A different row that took the slot is not what was pressed either.
  h.owner.replaceItems([item("c"), item("b")]);
  assert.equal(h.owner.pressAt(shown, on(shown, local("a")), h.scene(), false), undefined);
  assert.equal(h.owner.activate(press.target), false);
  assert.deepEqual(h.actions, []);
  assert.equal(h.highlighted(), undefined, "no neighbour inherits the highlight");
});

test("each fact that decides what a press means makes a drawn row stale, and mere status does not", () => {
  const before = item("a");
  const changes: ReadonlyArray<readonly [Partial<SidebarItem>, boolean]> = [
    [{ lifecycle: "error" }, false],
    [{ hasLiveProcess: false }, false],
    [{ unavailable: true }, false],
    [{ busy: true, label: "renamed", activity: ["new"] }, true],
  ];
  for (const [change, same] of changes) {
    const h = roster([before]);
    const { shown } = h.draw();
    h.owner.replaceItems([item("a", change)]);
    assert.equal(h.press(shown, on(shown, local("a"))), same, JSON.stringify(change));
  }
});

test("a paired row pressed earlier is the same target only while the order stands", () => {
  const h = roster([item("a"), item("b")], { hosts: [peerHost([remoteRow("r")])] });
  const { shown } = h.draw();
  const target = (key: string) => h.owner.pressAt(shown, on(shown, key), h.scene(), false)?.target;
  const paired = target(remoteRosterEntryKey("h1", "r"));
  const own = target(local("a"));
  assert.ok(paired && own);
  h.owner.replaceItems([item("b"), item("a")]);
  assert.deepEqual([h.owner.stillNames(paired), h.owner.stillNames(own)], [false, true]);
});

test("a key acts only on a highlight the last frame drew whole, in the current order and height", () => {
  const h = roster([item("a"), item("b")]);
  h.owner.choose("a");
  h.owner.handleKey(ENTER);
  assert.deepEqual(h.actions, [], "nothing was drawn yet");

  h.draw();
  h.owner.replaceItems([item("b"), item("a")]);
  for (const key of [ENTER, "d", "e", "m"]) h.owner.handleKey(key);
  assert.deepEqual(h.actions, [], "the drawn order is gone");
  assert.equal(h.owner.moving, false);

  h.draw();
  h.owner.handleKey(" ");
  h.owner.handleKey("d");
  assert.deepEqual(h.actions, [], "the card collapsed since it was drawn");

  h.draw();
  h.owner.handleKey(HELD_ENTER);
  assert.deepEqual(h.actions, [], "a held key opens nothing");
  h.owner.handleKey(ENTER);
  assert.deepEqual(h.actions, [{ type: "select", id: "a" }]);
});

test("a captured frame still opens a local card after a reorder, but never a paired host's card", () => {
  const h = roster([item("a"), item("b")], { hosts: [peerHost([remoteRow("a")])] });
  const { shown } = h.draw();
  const key = remoteRosterEntryKey("h1", "a");
  h.owner.replaceItems([item("b"), item("a")]);
  assert.equal(h.press(shown, on(shown, key)), false);
  assert.equal(h.press(shown, on(shown, local("a")), true), false, "the current-frame route wants the current order");
  assert.equal(h.press(shown, on(shown, local("a"))), true);
  assert.deepEqual(h.actions, [{ type: "select", id: "a" }]);
  // Colliding ids are two cards: the paired one opens its owner's row.
  h.state.focus = "sidebar";
  const fresh = h.draw().shown;
  assert.equal(h.press(fresh, on(fresh, key)), true);
  assert.deepEqual(h.actions[1], { type: "select-remote", hostId: "h1", hostRunId: "run-1", rowId: "a" });
});

test("a press reports whether the drawn highlight is under it, elsewhere, or has moved on", () => {
  const h = roster([item("a"), item("b")]);
  const { shown } = h.standOn("a");
  h.state.focus = "form";
  assert.equal(h.owner.pressAt(shown, on(shown, local("a")), h.scene(), false), undefined, "a pane covering the roster");
  h.state.besidePane = true;
  const relation = (key: string) => h.owner.pressAt(shown, on(shown, key), h.scene(), false)?.highlight;
  assert.equal(relation(local("a")), "here");
  assert.equal(relation(local("b")), "elsewhere");
  h.owner.choose("b");
  assert.equal(relation(local("a")), "moved");
  assert.equal(relation(local("b")), "moved");
  h.state.visible = false;
  assert.equal(h.owner.pressAt(shown, on(shown, local("a")), h.scene(), false), undefined);
});

test("a frame that could not show the highlight records nothing to act on", () => {
  const h = roster([item("a")]);
  const before = h.standOn("a").shown;
  const { shown, text } = h.draw({ rows: 5 });
  assert.equal(text, "too small");
  assert.equal(shown.entries.size, 0);
  assert.notDeepEqual(drawnRosterIdentity(shown), drawnRosterIdentity(before));
  h.owner.handleKey(ENTER);
  h.owner.handleKey("d");
  assert.deepEqual(h.actions, []);
  assert.equal(drawnRosterIdentity(undefined), null);
});

// --- Effects: what the Sidebar and Main see, and in which order. -------------

test("the keyboard moves before the action that explains it is announced", () => {
  const h = roster([item("a")]);
  h.standOn("a");
  h.owner.handleKey(ENTER);
  assert.deepEqual(h.log, ["to main", "emit select from main"]);
});

test("an update Main makes inside an announced action meets a settled roster", () => {
  const h = roster([item("a"), item("b"), item("c")]);
  h.standOn("a");
  h.onEmit((action) => {
    if (action.type !== "reorder-session") return;
    h.owner.replaceItems([item("b"), item("a"), item("c")]);
  });
  h.owner.handleKey("m");
  h.owner.handleKey(DOWN);
  h.log.length = 0;
  h.owner.handleKey(ENTER);
  // The accepted order arrives while the move is being announced; the mode ends once.
  assert.deepEqual(h.log, ["emit reorder-session from sidebar", "accepted b,a,c", "invalidate"]);
  assert.equal(h.owner.moving, false);
  assert.equal(h.highlighted(), "a");
  assert.deepEqual(drawnKeys(h.draw().shown), [local("b"), local("a"), local("c")]);
});

test("Main's order is read once per rebuild and never by drawing, keys, or gestures", () => {
  let reads = 0;
  let order: unknown = [{ kind: "local", id: "b" }, { kind: "local", id: "gone" }, { kind: "local" }, null];
  const h = roster([item("a"), item("b")], { order: () => { reads += 1; return order; } });
  assert.equal(reads, 1);
  const { shown } = h.standOn("a");
  assert.deepEqual(drawnKeys(shown), [local("b"), local("a")], "named cards first, nothing invented");
  for (const key of [UP, DOWN, "m", UP, ESC, " "]) h.owner.handleKey(key);
  h.begin(shown, on(shown, local("b")));
  h.drag(shown, on(shown, local("a"), 4));
  h.owner.cancelPress();
  assert.equal(reads, 1);
  order = [{ kind: "local", id: "a" }];
  h.owner.refresh();
  assert.equal(reads, 2);
  assert.deepEqual(drawnKeys(h.draw().shown), [local("a"), local("b")]);
  assert.deepEqual(readSessionOrder(() => { throw new Error("no view"); }), []);
  assert.deepEqual(readSessionOrder(undefined), []);
});

test("rows are copied in, and Main's own objects never change the roster later", () => {
  const source = { ...item("a"), activity: ["first"] };
  const h = roster([source]);
  h.standOn("a");
  source.activity.push("second");
  (source as { lifecycle: string }).lifecycle = "exited";
  assert.deepEqual(h.owner.item("a")?.activity, ["first"]);
  h.owner.handleKey(ENTER);
  assert.deepEqual(h.actions, [{ type: "select", id: "a" }]);
});

// --- The highlight across updates. -------------------------------------------

test("a vanished highlight calls the keyboard back; an announced replacement does not", () => {
  const h = roster([item("a", { lifecycle: "exited", hasLiveProcess: false }), item("b")]);
  h.standOn("a");
  h.owner.noteRowReplacement("a");
  h.owner.replaceItems([item("b")]);
  assert.deepEqual(h.log, ["accepted b"]);
  assert.equal(h.highlighted(), undefined);
  h.owner.followReplacement("b");
  assert.equal(h.highlighted(), "b");

  // The announcement was spent: the next disappearance is an ordinary one.
  h.owner.replaceItems([item("a"), item("b")]);
  h.owner.choose("a");
  h.log.length = 0;
  h.owner.replaceItems([item("b")]);
  assert.deepEqual(h.log, ["accepted b", "to vacated"]);

  // A withdrawn announcement excuses nothing.
  h.owner.choose("b");
  h.owner.noteRowReplacement("b");
  h.owner.clearRowReplacement("b");
  h.log.length = 0;
  h.owner.replaceItems([]);
  assert.deepEqual(h.log, ["accepted ", "to vacated"]);
});

test("a chosen row that is not listed yet takes the highlight when it arrives, and only then", () => {
  const h = roster([item("a")]);
  h.owner.choose("later");
  h.owner.followReplacement("a");
  assert.equal(h.highlighted(), undefined, "someone is already waiting for a row");
  h.owner.replaceItems([item("a"), item("b")]);
  assert.equal(h.highlighted(), undefined, "no index guess");
  h.owner.replaceItems([item("a"), item("later")]);
  assert.equal(h.highlighted(), "later");
  h.owner.choose("");
  assert.equal(h.highlighted(), "later");
});

test("a paired card or warning that vanishes loses the highlight without moving the keyboard", () => {
  const h = roster([item("a")], { hosts: [peerHost([remoteRow("r")])] });
  const { shown } = h.draw();
  h.state.focus = "main";
  h.press(shown, on(shown, remoteRosterEntryKey("h1", "r")));
  assert.equal(h.owner.highlightedRemote?.row.id, "r");
  h.log.length = 0;
  h.state.hosts = [];
  h.owner.refresh();
  assert.equal(h.owner.highlightedRemote, undefined);
  assert.equal(h.owner.remote("h1", "r"), undefined);
  assert.deepEqual(h.log, []);
});

test("a reopened paired session keeps the highlight of its slot, and two claimants keep neither", () => {
  const stopped = { lifecycle: "exited", hasLiveProcess: false, rosterSlotId: "slot" } as const;
  const h = roster([], { hosts: [peerHost([remoteRow("old", stopped)])] });
  const { shown } = h.draw();
  h.press(shown, on(shown, remoteRosterEntryKey("h1", "old")));
  h.state.hosts = [peerHost([remoteRow("new", stopped)])];
  h.owner.refresh();
  assert.equal(h.owner.highlightedRemote?.row.id, "new");
  h.state.hosts = [peerHost([remoteRow("x", stopped), remoteRow("y", stopped)])];
  h.owner.refresh();
  assert.equal(h.owner.highlightedRemote, undefined);
});

test("the displayed warning is what gets cleared, never a newer one", () => {
  const h = roster([]);
  const warning = (throughCount: number) => ({ count: 1, throughCount, logStatus: "ok", failureNotice: false }) as
    Parameters<RosterInteraction["setDiagnostics"]>[0];
  h.owner.setDiagnostics(warning(4));
  const { shown } = h.draw();
  const key = [...shown.entries.values()].find(({ entry }) => entry.kind === "diagnostics")?.entry.key;
  assert.ok(key);
  h.owner.setDiagnostics(warning(9));
  assert.equal(h.press(shown, on(shown, key)), true);
  assert.deepEqual(h.actions, [{ type: "terminal-diagnostics-clear", throughCount: 4, failureShown: false }]);
  assert.equal(h.owner.diagnostics?.throughCount, 9);
});

// --- Stopping, removing, and editing. ----------------------------------------

test("d removes what ended, stops what is idle, and asks first about everything else", () => {
  const cases: ReadonlyArray<readonly [SidebarItem, readonly string[]]> = [
    [item("x", { lifecycle: "exited", hasLiveProcess: false }), ["emit remove from sidebar"]],
    [item("x", { lifecycle: "error", hasLiveProcess: false }), ["emit remove from sidebar"]],
    [item("x"), ["emit stop-remove from sidebar"]],
    [item("x", { busy: true }), ["to stop-confirmation x"]],
    [item("x", { backgroundTasks: null }), ["to stop-confirmation x"]],
    [item("x", { lifecycle: "starting", hasLiveProcess: false }), []],
  ];
  for (const [row, expected] of cases) {
    const h = roster([row]);
    h.standOn("x");
    h.owner.handleKey("d");
    assert.deepEqual(h.log, expected, JSON.stringify(row));
    for (const action of h.actions) {
      if (action.type === "stop-remove") assert.equal(action.confirmed, false);
    }
  }
});

test("d and e on a paired card ask its owner, even when a local row has the same id", () => {
  const h = roster([item("a", { nativeSession: { sessionId: "s", epoch: 1, name: "n" } })], { hosts: [peerHost([remoteRow("a")])] });
  h.standOn("a");
  h.owner.handleKey(DOWN);
  const { shown } = h.draw();
  assert.equal(h.owner.remoteCloseRow(shown)?.rowId, "a");
  h.owner.handleKey("d");
  h.owner.handleKey("e");
  assert.deepEqual(h.actions, [
    { type: "remote-close-request", hostId: "h1", hostRunId: "run-1", rowId: "a" },
    { type: "edit-remote", hostId: "h1", hostRunId: "run-1", rowId: "a", nativeSessionId: "native-a", nativeSessionEpoch: 1 },
  ]);
  // Another highlight makes that frame no proof of a paired target any more.
  h.owner.handleKey(UP);
  assert.equal(h.owner.drawnWithHighlight(), undefined);
  assert.equal(h.owner.remoteCloseRow(h.owner.drawnWithHighlight()), undefined);
});

test("a paired name target needs one exact run, row, and conversation, and says what is missing", () => {
  const row = remoteRow("r");
  const entry = (host: PeerUiHost) => projectRoster({
    items: [], hosts: [host], warning: undefined, readOrder: () => [], settingsOffered: () => false,
  }).find(({ kind }) => kind === "remote")?.remote;
  const host = peerHost([row]);
  const remote = entry(host);
  assert.ok(remote);
  const target = remotePiNameTarget([host], remote);
  assert.ok(target);
  assert.equal(isRemotePiNameTargetCurrent([host], target), true);
  assert.ok(row.nativeSession);
  for (const bad of [{ sessionId: "" }, { epoch: 0 }, { epoch: Number.MAX_SAFE_INTEGER + 1 }]) {
    const malformed: SidebarRemoteRosterRow = { ...row, nativeSession: { ...row.nativeSession, ...bad } };
    assert.equal(remotePiNameTarget([host], { ...remote, row: malformed }), undefined);
  }
  const moved: readonly PeerUiHost[] = [
    peerHost([row], { roster: { state: "current", rows: [row], hostRunId: "run-2" } }),
    peerHost([remoteRow("r", { nativeSession: { sessionId: "native-r", epoch: 2, name: "n" } } as Partial<SidebarRemoteRosterRow>)]),
    peerHost([remoteRow("sibling")]),
    peerHost([row], { state: "disconnected" }),
    peerHost([row], { id: "h2" }),
  ];
  for (const now of moved) assert.equal(isRemotePiNameTargetCurrent([now], target), false);

  assert.equal(remoteNameRefusal([peerHost([row], { renameSupported: false })], remote), REMOTE_EDIT_UNSUPPORTED_NOTICE);
  assert.equal(remoteNameRefusal(moved.slice(0, 1), remote), REMOTE_EDIT_TARGET_CHANGED_NOTICE);
  assert.equal(remoteNameRefusal([], remote), REMOTE_EDIT_TARGET_CHANGED_NOTICE);
  assert.equal(remoteNameRefusal([host], { ...remote, rosterState: "stale", hostRunId: null }), REMOTE_EDIT_STALE_NOTICE);
  assert.equal(remoteNameRefusal([host], { ...remote, hostRunId: null }), REMOTE_EDIT_NO_RUN_NOTICE);
  assert.equal(remoteNameRefusal([host], { ...remote, row: { ...row, nativeSession: null } }), REMOTE_EDIT_NO_NATIVE_NOTICE);
});

// --- Moving a card. ----------------------------------------------------------

function entries(items: readonly SidebarItem[], hosts: readonly PeerUiHost[] = []): readonly RosterEntry[] {
  return projectRoster({ items, hosts, warning: undefined, readOrder: () => [], settingsOffered: () => false });
}

test("a move stops at both ends of the session cards and never lands on a host row", () => {
  const list = entries([item("a"), item("b")]);
  const move = new RosterMove();
  assert.equal(move.beginKeyboard(list.find(({ kind }) => kind === "new"), list), false);
  assert.equal(move.beginKeyboard(list[0], list), true);
  assert.equal(move.step(-1, list), false);
  assert.equal(move.step(1, list), true);
  assert.equal(move.step(1, list), false, "the next row belongs to the host");
  assert.deepEqual(move.project(list).slice(0, 2).map(({ key }) => key), [local("b"), local("a")]);
  assert.deepEqual(list.slice(0, 2).map(({ key }) => key), [local("a"), local("b")], "the committed list is untouched");
  // Stepping back onto the start is a move to where the card already was.
  assert.equal(move.step(-1, list), true);
  assert.deepEqual(move.project(list).map(({ key }) => key), list.map(({ key }) => key));
});

test("a changed set of cards or owner runs ends a move; changed status does not", () => {
  const hosts = [peerHost([remoteRow("r")])];
  const list = entries([item("a"), item("b")], hosts);
  const begin = (): RosterMove => {
    const move = new RosterMove();
    move.beginKeyboard(list[0], list);
    move.step(1, list);
    return move;
  };
  const unchanged = begin();
  assert.equal(unchanged.reconcile(entries([item("b", { busy: true }), item("a", { label: "new" })], hosts)), false);
  assert.equal(unchanged.take(list)?.placement, "after");
  assert.equal(unchanged.take(list), undefined, "one move commits once");

  const rerun = [peerHost([remoteRow("r")], { roster: { state: "current", rows: [remoteRow("r")], hostRunId: "run-2" } })];
  for (const next of [entries([item("a")], hosts), entries([item("a"), item("b"), item("c")], hosts), entries([item("a"), item("b")], rerun)]) {
    const move = begin();
    move.reconcile(next);
    assert.equal(move.active, false);
    assert.equal(move.take(next), undefined);
  }

  const source = sessionCardId(list[0]);
  assert.ok(source);
  const pressed = new RosterMove();
  pressed.beginPress(source, 1, list);
  assert.equal(pressed.beginKeyboard(list[1], list), false, "a held press keeps the roster");
  assert.equal(pressed.reconcile(entries([item("a")])), true, "an abandoned press needs a redraw");
  assert.equal(pressed.release(), undefined);
});

test("while a card is carried every other key is consumed, and only Enter commits, once", () => {
  const h = roster([item("a"), item("b"), item("c")]);
  h.standOn("a");
  h.owner.handleKey("m");
  assert.equal(h.owner.moving, true);
  h.draw();
  for (const key of ["d", "e", "q", "n", " ", "x", HELD_ENTER]) h.owner.handleKey(key);
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.log, ["invalidate"], "no key asked for anything");
  h.owner.handleKey(DOWN);
  h.owner.handleKey(DOWN);
  h.owner.handleKey(DOWN);
  assert.deepEqual(drawnKeys(h.draw().shown), [local("b"), local("c"), local("a")]);
  h.owner.handleKey(ENTER);
  assert.deepEqual(h.actions, [{
    type: "reorder-session", source: { kind: "local", id: "a" }, target: { kind: "local", id: "c" }, placement: "after",
  }]);
  assert.equal(h.owner.moving, false);
  assert.deepEqual(drawnKeys(h.draw().shown), [local("a"), local("b"), local("c")], "Main alone keeps the order");

  h.owner.handleKey("m");
  h.owner.handleKey(DOWN);
  h.owner.handleKey(ESC);
  assert.equal(h.owner.moving, false);
  h.draw();
  h.owner.handleKey("m");
  h.owner.handleKey(ENTER);
  assert.equal(h.actions.length, 1, "neither a cancel nor an unmoved card reorders");
});

test("a card that leaves mid-move ends the mode, so the next Enter moves nothing", () => {
  const h = roster([item("a"), item("b"), item("c")]);
  h.standOn("a");
  h.owner.handleKey("m");
  h.owner.handleKey(DOWN);
  h.owner.replaceItems([item("a"), item("c")]);
  assert.equal(h.owner.moving, false);
  h.owner.handleKey(ENTER);
  assert.deepEqual(h.actions, [], "the list was not drawn again yet either");
});

test("a dragged card commits one reorder, only when released on its own preview", () => {
  const h = roster([item("a"), item("b"), item("c")]);
  const first = h.draw().shown;
  assert.equal(h.begin(first, on(first, local("a"))), true);
  assert.equal(h.begin(first, on(first, local("b"))), false, "one press at a time");
  assert.equal(h.drag(first, on(first, local("c"), 4)), true);
  assert.equal(h.owner.moving, true);
  const preview = h.draw().shown;
  assert.deepEqual(drawnKeys(preview), [local("b"), local("c"), local("a")]);
  // The carried card is under the pointer now; the established drop stands.
  const under = on(preview, local("a"));
  h.drag(preview, under);
  assert.equal(h.finish(preview, under), "reordered");
  assert.deepEqual(h.actions, [{
    type: "reorder-session", source: { kind: "local", id: "a" }, target: { kind: "local", id: "c" }, placement: "after",
  }]);
  assert.equal(h.finish(preview, under), "ended", "a release counts once");

  const again = h.draw().shown;
  h.begin(again, on(again, local("a")));
  h.drag(again, on(again, local("b"), 4));
  const moved = h.draw().shown;
  assert.equal(h.finish(moved, on(moved, local("c"))), "ended", "released elsewhere");
  assert.equal(h.owner.moving, false);
  assert.equal(h.actions.length, 1);
});

test("a press without motion is a click on its own card only, and motion ends that for good", () => {
  const h = roster([item("a"), item("b")]);
  const { shown } = h.draw();
  const first = on(shown, local("a"));
  assert.equal(h.begin(shown, at(shown, 0)), false, "the header is no card");
  h.begin(shown, first);
  assert.equal(h.finish(shown, first), "click");
  assert.equal(h.owner.pressed, false);
  assert.equal(h.finish(shown, first), "ended", "one release per press");
  h.begin(shown, first);
  assert.equal(h.finish(shown, on(shown, local("b"))), "ended");
  h.begin(shown, first);
  h.drag(shown, first);
  assert.equal(h.finish(shown, first), "ended");
  // The card was replaced between press and release.
  h.begin(shown, first);
  h.owner.replaceItems([item("b")]);
  assert.equal(h.owner.pressed, false);
  assert.equal(h.finish(shown, first), "ended");
  assert.deepEqual(h.actions, []);
});

test("the blank end of the list appends, and a host row cancels the drop", () => {
  const h = roster([item("a"), item("b")]);
  const { shown } = h.draw();
  const blank = at(shown, shown.listStart + shown.listRows - 1);
  h.begin(shown, on(shown, local("a")));
  h.drag(shown, blank);
  const preview = h.draw().shown;
  assert.deepEqual(drawnKeys(preview), [local("b"), local("a")]);
  const hostRow = [...preview.entries.values()].find(({ entry }) => entry.kind === "new");
  assert.ok(hostRow);
  h.drag(preview, at(preview, hostRow.row));
  assert.equal(h.owner.moving, false);
  const reset = h.draw().shown;
  h.drag(reset, blank);
  const end = h.draw().shown;
  assert.equal(h.finish(end, blank), "reordered");
  assert.deepEqual(h.actions, [{
    type: "reorder-session", source: { kind: "local", id: "a" }, target: { kind: "local", id: "b" }, placement: "after",
  }]);
});

test("a stale or resized frame keeps a drag alive but can neither aim nor commit it", () => {
  const h = roster([item("a"), item("b"), item("c")]);
  const { shown } = h.draw();
  h.begin(shown, on(shown, local("a")));
  const target = on(shown, local("c"), 4);
  assert.equal(h.owner.dragPress(shown, { ...target, rows: TALL - 1 }, h.scene()), true);
  assert.equal(h.owner.moving, false);
  h.owner.replaceItems([item("c"), item("b"), item("a")]);
  assert.equal(h.owner.pressed, true, "the same cards in another order keep the press");
  h.drag(shown, target);
  assert.equal(h.owner.moving, false, "the old order aims at nothing");
  assert.equal(h.finish(shown, target), "ended");
  assert.deepEqual(h.actions, []);
});

// --- The window and its scrollbar. -------------------------------------------

const MANY = ["a", "b", "c", "d", "e", "f", "g", "h"];
const SHORT = { rows: 20 };

test("the wheel moves only the window, inside its bounds, until something else needs the highlight", () => {
  const h = roster(MANY.map((id) => item(id)));
  h.owner.choose("a");
  let shown = h.draw(SHORT).shown;
  const wheel = (direction: -1 | 1) => h.owner.scrollAt(shown, at(shown, 3), direction, h.scene());
  assert.equal(shown.listTop, 0);
  assert.equal(wheel(-1), false, "already at the top");
  assert.equal(wheel(1), true);
  shown = h.draw(SHORT).shown;
  assert.equal(shown.listTop, 1);
  assert.equal(shown.entries.has(local("a")), false);
  assert.equal(h.highlighted(), "a", "the highlight stayed behind on purpose");
  h.owner.handleKey(ENTER);
  assert.deepEqual(h.actions, [], "and is not drawn, so it cannot be opened");

  let notches = 0;
  while (wheel(1)) {
    shown = h.draw(SHORT).shown;
    assert.ok(shown.entries.size > 0, "no window is ever blank");
    assert.ok((notches += 1) < 40);
  }
  assert.equal([...shown.entries.values()].at(-1)?.entry.kind, "quit", "the last notch shows the whole tail");
  h.owner.choose("b");
  assert.ok(h.draw(SHORT).shown.entries.has(local("b")), "a new highlight is followed again");
  assert.equal(wheel(1), true);
  h.owner.replaceItems(MANY.slice(0, 7).map((id) => item(id)));
  assert.equal(wheel(1), false, "a frame of another roster scrolls nothing");
});

test("a held thumb follows the pointer past both ends and dies with the range it was pressed on", () => {
  const h = roster(MANY.map((id) => item(id)));
  h.owner.choose("a");
  const { shown } = h.draw(SHORT);
  const lane = shown.scrollbar;
  assert.ok(lane);
  const grab = at(shown, lane.thumbTop, lane.column);
  assert.equal(h.owner.grabThumb(shown, { ...grab, column: lane.column - 1 }, h.scene()), false);
  assert.equal(h.owner.jumpLane(shown, grab, h.scene()), false, "a thumb press is no jump");
  assert.equal(h.owner.grabThumb(shown, grab, h.scene()), true);
  assert.equal(h.owner.dragThumb(shown, { ...grab, row: 500, column: 900 }, h.scene()), true);
  const bottom = h.draw(SHORT).shown;
  assert.ok(bottom.listTop > 0);
  assert.equal(h.owner.dragThumb(bottom, { ...grab, row: -5 }, h.scene()), true);
  assert.equal(h.draw(SHORT).shown.listTop, 0);
  assert.equal(h.owner.thumbHeld, true, "an ordinary repaint keeps the hold");

  h.owner.replaceItems([...MANY.map((id) => item(id)), item("i")]);
  h.draw(SHORT);
  assert.equal(h.owner.thumbHeld, false, "the frame that shows another range ends it");
  assert.equal(h.owner.releaseThumb(), false);
  assert.deepEqual(h.actions, []);
});

test("a card that changed height retires a held thumb even before the next frame", () => {
  const h = roster(MANY.map((id) => item(id)));
  h.owner.choose("a");
  const { shown } = h.draw(SHORT);
  const lane = shown.scrollbar;
  assert.ok(lane);
  const grab = at(shown, lane.thumbTop, lane.column);
  assert.equal(h.owner.grabThumb(shown, grab, h.scene()), true);
  h.owner.handleKey(" ");
  assert.equal(h.owner.dragThumb(shown, { ...grab, row: 15 }, h.scene()), false);
  assert.equal(h.owner.thumbHeld, false);
  assert.equal(h.draw(SHORT).shown.listTop, 0, "the refused packet moved nothing");
});

test("no scroll, jump, or thumb stops at a card taller than the window", () => {
  const heights = [1, 9, 1, 1, 1, 1];
  const list = heights.map((height, index) => ({ entry: entries([item(`v${index}`)])[0]!, height }));
  const viewport = new RosterViewport();
  const frame = { cols: 20, rows: 6, listStart: 1, listRows: 4, signature: "s", selectedIndex: -1 };
  const still = { ownsWindow: false, keyboardTargetKey: undefined };
  const settle = (): DrawnRoster => {
    const { top, scrollbar } = viewport.settle(list, frame, still);
    const first = list[top]!;
    const drawn: DrawnRoster = {
      ...frame, focus: "sidebar", selectedKey: undefined, listTop: top, scrollbar,
      entries: new Map([[first.entry.key, { row: 1, height: first.height, entry: first.entry }]]),
    };
    viewport.record(drawn);
    return drawn;
  };
  const shown = settle();
  assert.equal(shown.listTop, 0);
  assert.equal(viewport.scrollBy(1, shown, list), false);
  const lane = shown.scrollbar;
  assert.ok(lane);
  for (let row = lane.trackTop; row < lane.trackTop + lane.trackHeight; row += 1) {
    viewport.jumpTo(lane, row, list);
    assert.ok(list[settle().listTop]!.height <= frame.listRows, `track row ${row}`);
  }
});

test("a lane is pressed only in the frame that painted it beside at least one card", () => {
  const h = roster(MANY.map((id) => item(id)));
  h.owner.choose("unlisted");
  const { shown } = h.draw(SHORT);
  const lane = shown.scrollbar;
  assert.ok(lane);
  const bare = at(shown, lane.trackTop + lane.trackHeight - 1, lane.column);
  assert.equal(h.owner.jumpLane({ ...shown, entries: new Map() }, bare, h.scene()), false);
  h.state.focus = "main";
  assert.equal(h.owner.jumpLane(shown, bare, h.scene()), false, "it was drawn under another focus");
  h.state.focus = "sidebar";
  assert.equal(h.owner.jumpLane(shown, bare, h.scene()), true);
  assert.ok(h.draw(SHORT).shown.listTop > 0);
});

test("a drag held at the list's edge scrolls one step per written frame", () => {
  const h = roster(MANY.map((id) => item(id)));
  h.owner.choose("a");
  const first = h.draw(SHORT).shown;
  assert.equal(h.owner.tickPressEdge(first, h.scene()), false, "nothing is dragged");
  const edge = at(first, first.listStart + first.listRows - 1);
  h.begin(first, on(first, local("a")));
  assert.equal(h.drag(first, edge), true);
  assert.equal(h.owner.tickPressEdge(first, h.scene()), false, "the scrolled window was not written yet");
  const second = h.draw(SHORT).shown;
  assert.equal(second.listTop, 1);
  assert.equal(h.owner.tickPressEdge(second, h.scene()), true);
  assert.equal(h.draw(SHORT).shown.listTop, 2);
  h.owner.cancelPress();
  h.owner.choose("b");
  assert.ok(h.draw(SHORT).shown.entries.has(local("b")), "without a drag the window follows the highlight again");
  assert.deepEqual(h.actions, []);
});

test("a roster that leaves the screen takes its request, move, press, and hold with it", () => {
  const h = roster([retryable("r"), ...MANY.map((id) => item(id))]);
  h.owner.choose("r");
  let shown = h.draw(SHORT).shown;
  h.owner.handleKey(ENTER);
  const lane = shown.scrollbar;
  assert.ok(lane);
  h.owner.grabThumb(shown, at(shown, lane.thumbTop, lane.column), h.scene());
  h.begin(shown, on(shown, local("r")));
  h.log.length = 0;
  h.owner.forgetDrawn();
  assert.deepEqual(h.log, ["emit retry-native-row-cancel from sidebar", "invalidate"]);
  assert.deepEqual([h.owner.drawn, h.owner.thumbHeld, h.owner.pressed, h.owner.moving], [undefined, false, false, false]);
  h.owner.handleKey(ENTER);
  assert.equal(h.actions.length, 2, "nothing is drawn to open");
  shown = h.draw(SHORT).shown;
  assert.ok(shown.entries.has(local("r")));
});

// --- Recovery requests. ------------------------------------------------------

test("a retry settles once, by its own id, for the row it was asked about", () => {
  const rows = [retryable("old"), item("new")];
  const standing = { selectedId: "old", awaitedId: undefined };
  const request = (): RosterRecovery => {
    const recovery = new RosterRecovery();
    recovery.beginRow({ requestId: 7, id: "old", kind: "retry" });
    return recovery;
  };
  const settled = { requestId: 7, id: "old", replacementId: "new" };
  const first = request();
  assert.equal(first.settleRow({ ...settled, requestId: 6 }, rows, standing), false);
  assert.equal(first.settleRow({ ...settled, id: "new" }, rows, standing), false);
  assert.ok(first.pendingRow, "a foreign settlement spends nothing");
  assert.equal(first.settleRow(settled, rows, standing), true);
  assert.equal(first.settleRow(settled, rows, standing), false);

  // The request is spent even when the answer no longer fits.
  for (const [items, highlight] of [
    [rows, { selectedId: "new", awaitedId: undefined }],
    [[retryable("old"), item("new", { hasLiveProcess: false })], standing],
    [[item("old"), item("new")], standing],
    [[item("new")], { selectedId: undefined, awaitedId: "old" }],
  ] as const) {
    const recovery = request();
    assert.equal(recovery.settleRow(settled, items, highlight), false);
    assert.equal(recovery.pendingRow, undefined);
  }
});

test("Main's fence excuses every gap of one retry, and nothing else", () => {
  const recovery = new RosterRecovery();
  recovery.beginRow({ requestId: 1, id: "old", kind: "retry" });
  assert.equal(recovery.outlivedBy([]), true);
  recovery.fence("old", true);
  assert.equal(recovery.outlivedBy([]), false);
  assert.equal(recovery.fencesGapOf("old"), true);
  assert.equal(recovery.fencesGapOf("other"), false);
  assert.equal(recovery.takeReplaced("old"), false, "the request's own fence announces no ordinary replacement");
  recovery.unfence("old");
  assert.equal(recovery.outlivedBy([]), true);
  recovery.fence("old", true);
  recovery.beginRow({ requestId: 2, id: "old", kind: "retry" });
  assert.equal(recovery.fencesGapOf("old"), false, "a fence dies with its request");

  recovery.beginRow({ requestId: 3, id: "old", kind: "resume" });
  recovery.fence("old", true);
  recovery.fence("unlisted", false);
  assert.equal(recovery.fencesGapOf("old"), false);
  assert.equal(recovery.takeReplaced("unlisted"), false);
  assert.equal(recovery.takeReplaced("old"), true);
  assert.equal(recovery.takeReplaced("old"), false);
});

test("a collapsed row restored inside resume cancellation keeps its height", () => {
  const ended = item("r", { lifecycle: "exited", hasLiveProcess: false });
  const h = roster([ended]);
  const height = () => h.draw().shown.entries.get(local("r"))?.height;
  h.standOn("r");
  const expanded = height();
  h.owner.handleKey(" ");
  const collapsed = height();
  assert.ok(collapsed !== undefined && expanded !== undefined && collapsed < expanded);
  h.owner.handleKey(ENTER);
  h.onEmit((action) => {
    if (action.type !== "resume-row-cancel") return;
    h.owner.replaceItems([ended]);
    assert.equal(height(), collapsed);
  });
  h.owner.replaceItems([]);
  assert.equal(height(), collapsed);
  h.owner.replaceItems([]);
  h.owner.replaceItems([ended]);
  assert.equal(height(), expanded, "a lasting removal forgets the collapse");
});

test("keyboard selection of a live row retains its existing notice", () => {
  const h = roster([item("a")]);
  h.standOn("a");
  h.owner.showNotice("still here");
  h.owner.handleKey(ENTER);
  assert.deepEqual(h.actions, [{ type: "select", id: "a" }]);
  assert.match(h.draw().text, /still here/);
});

test("a fenced retry keeps request and highlight through Main's gap and then opens the new row", () => {
  const h = roster([retryable("r"), item("b")]);
  h.standOn("r");
  h.owner.handleKey(ENTER);
  h.owner.handleKey(ENTER);
  assert.deepEqual(h.actions, [{ type: "retry-native-row", requestId: 1, id: "r" }], "one request at a time");
  h.owner.noteRowReplacement("r");
  h.log.length = 0;
  h.owner.replaceItems([item("b")]);
  h.owner.replaceItems([retryable("r"), item("b")]);
  assert.equal(h.highlighted(), "r");
  h.owner.replaceItems([item("b"), item("fresh")]);
  assert.deepEqual(h.log, ["accepted b", "accepted r,b", "accepted b,fresh"], "no cancel and no lost keyboard");
  assert.equal(h.owner.completeRowResume(1, "r", "fresh", h.scene()), true);
  assert.equal(h.owner.completeRowResume(1, "r", "fresh", h.scene()), false);
});

test("a newer choice retires a retry once, and its late answer changes nothing", () => {
  const leave: ReadonlyArray<readonly [string, (h: ReturnType<typeof roster>) => void]> = [
    ["navigation", (h) => h.owner.handleKey(DOWN)],
    ["another card", (h) => { const { shown } = h.draw(); h.press(shown, on(shown, local("b"))); }],
    ["the return chord over a stale draw", (h) => {
      h.owner.replaceItems([item("b"), retryable("r")]);
      assert.equal(h.owner.leaveForMain({ drawnOnly: true }), false);
    }],
    ["its row vanishing unannounced", (h) => h.owner.replaceItems([item("b"), item("fresh")])],
  ];
  for (const [name, act] of leave) {
    const h = roster([retryable("r"), item("b")]);
    h.standOn("r");
    h.owner.handleKey(ENTER);
    act(h);
    assert.equal(h.actions.filter(({ type }) => type === "retry-native-row-cancel").length, 1, name);
    h.owner.replaceItems([retryable("r"), item("b"), item("fresh")]);
    assert.equal(h.owner.completeRowResume(1, "r", "fresh", h.scene()), false, name);
    h.owner.failRowResume(1, "late failure", h.scene());
    assert.doesNotMatch(h.draw().text, /late failure/, name);
  }
});

test("a resume takes the keyboard to settle here; a retry asks from Main and may settle there", () => {
  const ended = item("r", { lifecycle: "exited", hasLiveProcess: false });
  for (const [row, focus] of [[ended, "sidebar"], [retryable("r"), "main"]] as const) {
    const h = roster([row, item("fresh")]);
    h.state.focus = "main";
    const { shown } = h.draw();
    h.press(shown, on(shown, local("r")));
    assert.equal(h.state.focus, focus);
    h.state.focus = "main";
    assert.equal(h.owner.completeRowResume(1, "r", "fresh", h.scene()), row !== ended);
  }
});

test("only a retry's own failure gives its rows back to the card that offers it", () => {
  const long = "the saved conversation could not be reopened ".repeat(6);
  const h = roster([retryable("r")]);
  h.standOn("r");
  h.owner.handleKey(ENTER);
  h.owner.failRowResume(1, long, h.scene());
  const small = { cols: 60, rows: 12 };
  assert.ok(h.draw(small).shown.entries.has(local("r")), "the card is still offered");
  assert.match(h.draw().text, /could not be reopened/, "and a pane with room for both shows both");
  h.owner.showNotice("other");
  h.owner.updateNotice(long, undefined);
  assert.match(h.draw().text, /! other/, "an update names the notice it replaces");
  h.owner.updateNotice("other", "next");
  assert.match(h.draw().text, /! next/);
  h.owner.updateNotice("next", undefined);
  assert.doesNotMatch(h.draw().text, /! /);
});

test("a paired recovery opens the reopened row only while the operator still stands on it", () => {
  const stopped = remoteRow("r", { lifecycle: "exited", hasLiveProcess: false, recovery: "resume" } as Partial<SidebarRemoteRosterRow>);
  const ask = () => {
    const h = roster([item("a")], { hosts: [peerHost([stopped])] });
    const { shown } = h.draw();
    h.press(shown, on(shown, remoteRosterEntryKey("h1", "r")));
    assert.deepEqual(h.actions, [{ type: "recover-remote", requestId: 1, hostId: "h1", hostRunId: "run-1", rowId: "r" }]);
    h.state.hosts = [peerHost([stopped, remoteRow("back")])];
    h.owner.refresh();
    return h;
  };
  const stays = ask();
  stays.owner.settleRemoteRecovery(2, "back", undefined, stays.scene());
  assert.equal(stays.actions.length, 1, "another request's answer");
  stays.log.length = 0;
  stays.owner.settleRemoteRecovery(1, "back", undefined, stays.scene());
  assert.deepEqual(stays.log, ["to main", "emit select-remote from main"]);
  assert.deepEqual(stays.actions[1], { type: "select-remote", hostId: "h1", hostRunId: "run-1", rowId: "back" });
  assert.equal(stays.owner.highlightedRemote?.row.id, "back");

  const moved = ask();
  const { shown } = moved.draw();
  moved.press(shown, on(shown, local("a")));
  moved.owner.settleRemoteRecovery(1, "back", "reopened", moved.scene());
  assert.deepEqual(moved.actions.map(({ type }) => type), ["recover-remote", "select"]);
  assert.equal(moved.highlighted(), "a");
});

// --- Inside the Sidebar: one frozen target, one owner, one direction. --------

function sidebar(rows: readonly SidebarItem[]) {
  const actions: SidebarAction[] = [];
  const controller = new SidebarController({ initialWorkspace: "ws", onAction: (action) => actions.push(action) });
  controller.updateItems(rows);
  return { controller, actions };
}

test("a stop confirmation stops the row it froze, never the one highlighted since", () => {
  const { controller, actions } = sidebar([item("a", { busy: true }), item("b", { busy: true })]);
  controller.select("a");
  controller.render(COLS, TALL);
  controller.handleInput("d");
  assert.equal(controller.focus, "confirm");
  controller.select("b");
  controller.render(COLS, TALL);
  controller.handleInput("y");
  assert.deepEqual(actions, [{ type: "stop-remove", id: "a", confirmed: true }]);
  assert.equal(controller.selectedId, "b");

  for (const replaced of [[item("b")], [item("a", { lifecycle: "exited", hasLiveProcess: false }), item("b")]]) {
    const late = sidebar([item("a", { busy: true }), item("b")]);
    late.controller.select("a");
    late.controller.render(COLS, TALL);
    late.controller.handleInput("d");
    late.controller.render(COLS, TALL);
    late.controller.updateItems(replaced);
    late.controller.handleInput("y");
    assert.deepEqual(late.actions, [], "a target that is gone or ended is refused, not retargeted");
    assert.equal(late.controller.focus, "sidebar");
  }
});

test("a roster click beside an open form closes it once and then acts; the highlighted row changes nothing", () => {
  const { controller, actions } = sidebar([item("a"), item("b")]);
  controller.select("a");
  controller.render(COLS, TALL);
  controller.handleInput(UP); // Quit host
  controller.handleInput(UP); // New session
  controller.render(COLS, TALL);
  controller.handleInput(ENTER);
  assert.equal(controller.focus, "form");
  controller.select("a");
  const lines = controller.renderRoster(COLS, TALL).lines;
  const row = (title: string): number => lines.findIndex((line) => line.includes(title));
  const shown = controller.captureMousePresentation();
  assert.equal(shown.activateRosterAt(2, row("title a"), COLS, TALL), true);
  assert.equal(controller.focus, "form");
  assert.deepEqual(actions, []);
  // A frame whose highlight has moved on proves neither click.
  controller.select("b");
  assert.equal(shown.activateRosterAt(2, row("title b"), COLS, TALL), false);
  assert.equal(controller.focus, "form");
  controller.select("a");
  assert.equal(shown.activateRosterAt(2, row("title b"), COLS, TALL), true);
  assert.deepEqual(actions, [{ type: "select", id: "b" }]);
  assert.equal(controller.focus, "main");
});

test("hiding drops an unfinished drag, and the old frame cannot finish it afterwards", () => {
  const { controller, actions } = sidebar([item("a"), item("b")]);
  const lines = controller.renderRoster(COLS, TALL).lines;
  const row = (title: string): number => lines.findIndex((line) => line.includes(title));
  const shown = controller.captureMousePresentation();
  assert.equal(shown.beginSessionPointerAt(2, row("title a"), COLS, TALL), true);
  assert.equal(shown.updateSessionPointerAt(2, row("title b") + 4, COLS, TALL), true);
  assert.equal(controller.sessionMoveActive, true);
  controller.handleInput(ESC);
  assert.deepEqual([controller.visible, controller.sessionPointerActive, controller.sessionMoveActive], [false, false, false]);
  assert.equal(shown.finishSessionPointerAt(2, row("title b") + 4, COLS, TALL), false);
  assert.deepEqual(actions, [{ type: "visibility", visible: false }]);
});

test("a snapshot is read through the Sidebar's one copy, and a paired card follows it", () => {
  const { controller } = sidebar([]);
  const snapshot = (hosts: readonly PeerUiHost[]): PeerUiSnapshot => ({
    revision: 1, status: "ready",
    settings: {
      hostingEnabled: false, bindHost: "127.0.0.1", bindPort: 8443, autoReconnect: false, bellEnabled: true,
      viewerNativeInputEnabled: true, remoteHistoryDeleteEnabled: true,
    },
    identityFingerprint: "SHA256:me", listener: { state: "off", host: null, port: null, message: null },
    hosts, trustedPeers: [], consents: [], notice: null,
  });
  controller.setPeerUiSnapshot(snapshot([peerHost([remoteRow("r")])]));
  assert.match(controller.renderRoster(COLS, TALL).lines.join("\n"), /host .*studio/);
  controller.setPeerUiSnapshot(snapshot([peerHost([])]));
  assert.doesNotMatch(controller.renderRoster(COLS, TALL).lines.join("\n"), /host .*studio/);
});

test("roster modules reach the Sidebar only through the interface they are given", () => {
  const sourceRoot = join(__dirname, "..", "..", "src", "session-host");
  const names = readdirSync(sourceRoot).filter((name) => /^sidebar-roster.*\.ts$/.test(name)).sort();
  assert.ok(names.includes("sidebar-roster-interaction.ts"));
  const graph = new Map(names.map((name) => {
    const path = join(sourceRoot, name);
    assert.ok(existsSync(path));
    return [name.slice(0, -3), [...readFileSync(path, "utf8").matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]!)] as const;
  }));
  for (const [name, imports] of graph) {
    for (const specifier of imports) {
      assert.ok(!specifier.startsWith("node:") && !["./sidebar", "./main", "./instances", "./terminal-surface"].includes(specifier),
        `${name} must not import ${specifier}`);
    }
  }
  // No roster module reaches itself through the others.
  const reaches = (from: string, seen = new Set<string>()): Set<string> => {
    for (const next of graph.get(from) ?? []) {
      const name = next.slice(2);
      if (graph.has(name) && !seen.has(name)) { seen.add(name); reaches(name, seen); }
    }
    return seen;
  };
  for (const name of graph.keys()) assert.equal(reaches(name).has(name), false, `${name} is in an import cycle`);
});
