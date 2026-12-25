/**
 * #922: Resume and Retry on a paired host's card. The card draws what its owner
 * confirmed, Enter or a click asks that owner once, and nothing else here changes
 * until the request settles.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { SidebarController, type SidebarAction, type SidebarItem } from "../src/session-host/sidebar";
import type { RemoteSessionMetadata } from "../src/session-host/network/roster-metadata";
import type { PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";

const SGR = /\x1b\[[0-9;]*m/g;
const ALT_LEFT = "\x1b[1;3D";
const ALT_RIGHT = "\x1b[1;3C";
const UP = "\x1b[A";
const ENTER = "\r";
const COLS = 40;
const ROWS = 40;

function row(id: string, overrides: Partial<RemoteSessionMetadata> = {}): RemoteSessionMetadata {
  return {
    id, rosterSlotId: "slot-1", label: `label ${id}`, workspace: "/owner/work", lifecycle: "exited", hasLiveProcess: false,
    busy: null, pendingInput: null, inputSurface: false, activity: ["why it stopped"], nativeSession: null,
    backgroundTasks: null, backgroundShells: null, activeTasks: null, activeShells: null, ...overrides,
  };
}

function snapshot(rows: readonly RemoteSessionMetadata[], state: "current" | "stale" = "current"): PeerUiSnapshot {
  return {
    revision: 1, status: "ready", identityFingerprint: null,
    settings: {
      hostingEnabled: false, bindHost: "127.0.0.1", bindPort: 8443, autoReconnect: false, bellEnabled: true,
      viewerNativeInputEnabled: true, remoteHistoryDeleteEnabled: true,
    },
    listener: { state: "off", host: null, port: null, message: null },
    hosts: [{
      id: "h1", label: "studio", host: "10.0.0.5", port: 8443, state: "connected", fingerprint: null, message: null,
      reconnectSuppressed: false, previouslyConnected: true, roster: { state, rows, hostRunId: "run-1" },
    }],
    trustedPeers: [], consents: [], notice: null,
  };
}

function harness(rows: readonly RemoteSessionMetadata[], state?: "current" | "stale") {
  const actions: SidebarAction[] = [];
  const sidebar = new SidebarController({
    workspaceBasePath: "/prg-remote-recovery-test-missing-workspace", initialVisible: false,
    onAction: (action) => { actions.push(action); },
  });
  sidebar.updateItems([]);
  sidebar.setPeerUiSnapshot(snapshot(rows, state));
  sidebar.handleInput(ALT_LEFT);
  const draw = (): string[] => sidebar.renderRoster(COLS, ROWS).lines.map((line) => line.replace(SGR, "").trimEnd());
  const press = (data: string): void => { draw(); sidebar.handleInput(data); };
  const highlight = (label: string): void => {
    for (let i = 0; i < 12; i += 1) {
      const lines = draw();
      const at = lines.findIndex((line) => line.includes(label));
      if (at >= 0 && lines.slice(at, at + 4).some((line) => line.startsWith("> "))) return;
      sidebar.handleInput(UP);
    }
    assert.fail(`no highlighted card for ${label}`);
  };
  highlight(rows[0]!.label);
  actions.length = 0;
  return { actions, sidebar, draw, press, highlight };
}

const RECOVER = { type: "recover-remote", hostId: "h1", hostRunId: "run-1", rowId: "row-1" } as const;

for (const [recovery, words] of [["resume", "Resume (enter to resume)"], ["retry", "Retry (enter to retry)"]] as const) {
  test(`a card its owner marked ${recovery} offers it, asks once, and opens the reopened row`, () => {
    const h = harness([row("row-1", { recovery })]);
    assert.ok(h.draw().some((line) => line.includes(words)));
    h.press(ENTER);
    const request = h.actions[0];
    assert.ok(request?.type === "recover-remote");
    assert.deepEqual(h.actions, [{ ...RECOVER, requestId: request.requestId }]);
    assert.equal(h.sidebar.focus, "sidebar");
    h.press(ENTER);
    assert.equal(h.actions.length, 1, "a second Enter never sends a second request");
    // The owner replaced the row in its slot; the highlight stays on that card.
    h.sidebar.setPeerUiSnapshot(snapshot([row("row-2", { lifecycle: "alive", hasLiveProcess: true })]));
    h.sidebar.settleRemoteRecovery(request.requestId, "row-2");
    assert.deepEqual(h.actions.at(-1), { type: "select-remote", hostId: "h1", hostRunId: "run-1", rowId: "row-2" });
    assert.equal(h.sidebar.focus, "main");
  });
}

test("a failed request says so, keeps the card and its offer, and opens nothing", () => {
  const h = harness([row("row-1", { recovery: "retry" })]);
  h.press(ENTER);
  const request = h.actions[0];
  assert.ok(request?.type === "recover-remote");
  h.sidebar.settleRemoteRecovery(request.requestId, undefined, "Its host could not reopen it");
  assert.ok(h.draw().join("\n").includes("Its host could not reopen it"));
  assert.ok(h.draw().some((line) => line.includes("Retry (enter to retry)")));
  assert.equal(h.actions.length, 1);
  h.press(ENTER);
  assert.equal(h.actions.length, 2, "and it can be asked for again");
});

test("leaving the roster retires the claim, so a late answer takes no focus", () => {
  const h = harness([row("row-1", { recovery: "resume" })]);
  h.press(ENTER);
  const request = h.actions[0];
  assert.ok(request?.type === "recover-remote");
  h.sidebar.handleInput(ALT_RIGHT);
  h.sidebar.settleRemoteRecovery(request.requestId, "row-2");
  assert.deepEqual(h.actions.map((action) => action.type), ["recover-remote"]);
});

test("an unmarked, live, or stale card offers nothing and just opens", () => {
  for (const [value, state] of [
    [row("row-1"), "current"],
    [row("row-1", { recovery: "resume", lifecycle: "alive", hasLiveProcess: true }), "current"],
    [row("row-1", { recovery: "resume" }), "stale"],
  ] as const) {
    const h = harness([value], state);
    assert.equal(h.draw().some((line) => line.includes("(enter to")), false);
    h.press(ENTER);
    assert.deepEqual(h.actions.map((action) => action.type), ["select-remote"]);
  }
});

test("an offer that appeared or went away since the drawn card never acts", () => {
  const h = harness([row("row-1")]);
  h.draw();
  h.sidebar.setPeerUiSnapshot(snapshot([row("row-1", { recovery: "retry" })]));
  h.sidebar.handleInput(ENTER);
  assert.deepEqual(h.actions, []);
});

test("the highlight follows its slot when the owner's own retry replaces the row, and never an ambiguous slot", () => {
  const h = harness([row("row-1", { recovery: "retry" })]);
  h.sidebar.setPeerUiSnapshot(snapshot([row("row-5", { recovery: "retry" })]));
  h.press(ENTER);
  assert.ok(h.actions[0]?.type === "recover-remote" && h.actions[0].rowId === "row-5");
  const twice = harness([row("row-1", { recovery: "retry" })]);
  twice.sidebar.setPeerUiSnapshot(snapshot([row("row-5", { recovery: "retry" }), row("row-6", { recovery: "retry" })]));
  twice.press(ENTER);
  assert.deepEqual(twice.actions, []);
});

test("a click on another card retires an outstanding paired request, so its late answer takes nothing", () => {
  const h = harness([row("row-1", { recovery: "retry" })]);
  const local: SidebarItem = {
    id: "local", label: "local card", backend: "codex", workspace: "/srv/app", agentDir: "", lifecycle: "exited",
    hasLiveProcess: false, busy: null, pendingInput: null, inputSurface: false, activity: [], nativeSession: null,
    retryNativeRestore: true,
  };
  h.sidebar.updateItems([local]);
  h.highlight("label row-1");
  h.press(ENTER);
  const request = h.actions.at(-1);
  assert.ok(request?.type === "recover-remote");
  const frame = h.sidebar.renderRoster(COLS, ROWS);
  const at = frame.lines.findIndex((line) => line.includes("local card"));
  assert.ok(at >= 0 && h.sidebar.activateRosterAt(2, at, COLS, ROWS));
  assert.equal(h.actions.at(-1)?.type, "retry-native-row");
  const settled = h.actions.length;
  h.sidebar.settleRemoteRecovery(request.requestId, "row-2");
  assert.equal(h.actions.length, settled);
  assert.equal(h.sidebar.selectedId, "local");
});
