/**
 * Saved picker and Network ownership tests.
 *
 * The first part pins the Saved workflow through the public Sidebar contract:
 * the exact action order, what a synchronous action callback can observe, remote
 * paging and eviction, run and policy changes, written receipts, and late
 * replies. The second part drives each Saved owner on its own, through the same
 * capabilities the Sidebar gives it. The Network part does the same for the
 * Network drafts, confirmations, drawn rows, and the interaction that joins them,
 * and then checks where the Sidebar has put the keyboard when an action arrives.
 * Everything is an in-memory DTO: no file, process, network, clock, or platform
 * path is involved.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import type { OwnerSavedEntry } from "../src/session-host/network/peer-saved";
import type { PeerUiAction, PeerUiConsent, PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import { LocalSavedList } from "../src/session-host/sidebar-local-saved";
import { PeerConsentReview } from "../src/session-host/sidebar-peer-consent-review";
import { PeerDrafts } from "../src/session-host/sidebar-peer-drafts";
import { PeerInteraction, type PeerFrameFamily, type PeerScene } from "../src/session-host/sidebar-peer-interaction";
import type { PeerRowPointer } from "../src/session-host/sidebar-peer-row-list";
import {
  openQueryInput,
  queryInputKeyHint,
  queryInputMatches,
  renderQueryInputLine,
} from "../src/session-host/sidebar-query-input";
import { RemoteSavedAuthority, type RemoteSavedFacts } from "../src/session-host/sidebar-remote-saved-authority";
import { RemoteSavedResult } from "../src/session-host/sidebar-remote-saved-result";
import {
  isUsableSavedHost,
  SavedHostChoice,
  unusableSavedHostText,
  type SavedDestination,
} from "../src/session-host/sidebar-saved-host";
import { SavedPicker, type SavedPickerHost } from "../src/session-host/sidebar-saved-picker";
import {
  REMOTE_SAVED_DELETE_OFF_NOTICE,
  REMOTE_SAVED_HOST_CHANGED_NOTICE,
  REMOTE_SAVED_DISCONNECTED_NOTICE,
  REMOTE_SAVED_NO_RUN_NOTICE,
  REMOTE_SAVED_OTHER_RUN_NOTICE,
  REMOTE_SAVED_UNSUPPORTED_NOTICE,
  SidebarController,
  type SidebarAction,
  type SidebarRemoteSavedWindowFacts,
  type SidebarSavedQueryInput,
  type SidebarSavedRow,
} from "../src/session-host/sidebar";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";
const SHIFT_TAB = "\x1b[Z";
const CTRL_D = "\x04";
const TOGGLE = "\x1b[1;3D";
const COLS = 70;
const ROWS = 30;
const ROW_TEXT = /\x1b\[[0-9;]*m/g;

const LOCAL_ROWS: readonly SidebarSavedRow[] = [
  { id: "one", file: "/saved/one.jsonl", caption: "First" },
  { id: "two", file: "/saved/two.jsonl", caption: "Second" },
];

function peerHost(id: string, overrides: Partial<PeerUiHost> = {}): PeerUiHost {
  return {
    id,
    label: `host-${id}`,
    host: "10.0.0.5",
    port: 8443,
    state: "connected",
    fingerprint: `SHA256:${id}`,
    message: null,
    reconnectSuppressed: false,
    previouslyConnected: true,
    roster: { state: "current", rows: [], hostRunId: `run-${id}` },
    saved: { supported: true, deleteExposed: true },
    ...overrides,
  };
}

function peerSnapshot(...hosts: readonly PeerUiHost[]): PeerUiSnapshot {
  return {
    revision: 1,
    status: "ready",
    settings: {
      hostingEnabled: false, bindHost: "127.0.0.1", bindPort: 8443, autoReconnect: false, bellEnabled: true,
      viewerNativeInputEnabled: true, remoteHistoryDeleteEnabled: true,
    },
    identityFingerprint: "SHA256:local",
    listener: { state: "off", host: null, port: null, message: null },
    hosts,
    trustedPeers: [],
    consents: [],
    notice: null,
  };
}

function ownerEntry(index: number): OwnerSavedEntry {
  return {
    entryId: `e-${index}`, sessionId: `s-${index}`, file: `/owner/${index}.jsonl`,
    caption: `caption ${index}`, cwd: `/ws/${index}`,
  };
}

function ownerWindow(
  offset: number,
  count: number,
  total: number,
  overrides: Partial<SidebarRemoteSavedWindowFacts> = {},
): SidebarRemoteSavedWindowFacts {
  const entries: OwnerSavedEntry[] = [];
  for (let index = offset; index < Math.min(total, offset + count); index += 1) entries.push(ownerEntry(index));
  return {
    kind: "window", hostRunId: "run-A", catalogId: "cat-1", resultId: "res-1",
    total, issueCount: 0, offset, entries, ...overrides,
  };
}

/** A minimal native-like query Input that records its own lifetime. */
function scriptedInput(log: string[], name: string, onRender?: () => void): SidebarSavedQueryInput {
  let value = "";
  const keys: Record<string, string> = {
    "tui.select.up": UP, "tui.select.down": DOWN, "tui.select.confirm": ENTER,
    "tui.select.cancel": ESC, "app.session.delete": CTRL_D,
  };
  return {
    getValue: () => value,
    handleInput: (data) => { value += data; },
    render: () => { onRender?.(); return [`> ${value}`]; },
    matches: (data, action) => keys[action] === data,
    dispose: () => { log.push(`dispose ${name}`); },
  };
}

interface Seen {
  readonly action: SidebarAction;
  readonly focus: string;
  readonly picker: number | undefined;
}

class Workflow {
  readonly seen: Seen[] = [];
  readonly log: string[] = [];
  onAction: ((action: SidebarAction) => void) | undefined;
  onInputRender: (() => void) | undefined;
  readonly controller: SidebarController;
  private inputs = 0;

  constructor(...hosts: readonly PeerUiHost[]) {
    this.controller = new SidebarController({
      initialVisible: false,
      onAction: (action) => {
        this.seen.push({ action, focus: this.controller.focus, picker: this.controller.savedPickerRequestId });
        this.log.push(action.type);
        this.onAction?.(action);
      },
      createSavedQueryInput: () => {
        this.inputs += 1;
        return scriptedInput(this.log, `input-${this.inputs}`, () => this.onInputRender?.());
      },
    });
    if (hosts.length > 0) this.controller.setPeerUiSnapshot(peerSnapshot(...hosts));
  }

  send(...chunks: readonly string[]): void {
    for (const data of chunks) this.controller.handleInput(data);
  }

  clear(): void {
    this.seen.length = 0;
    this.log.length = 0;
  }

  actions(): SidebarAction[] {
    return this.seen.map(({ action }) => action);
  }

  last<T extends SidebarAction["type"]>(type: T): Extract<SidebarAction, { type: T }> {
    const found = [...this.seen].reverse().find(({ action }) => action.type === type)?.action;
    assert.ok(found !== undefined, `expected a ${type} action`);
    return found as Extract<SidebarAction, { type: T }>;
  }

  draw(cols = COLS, rows = ROWS): string {
    return this.controller.renderForm(cols, rows).lines.map((line) => line.replace(ROW_TEXT, "")).join(" ")
      .replace(/\s+/g, " ");
  }

  open(): number {
    if (!this.controller.visible) this.send(TOGGLE);
    for (let step = 0; step < 8; step += 1) {
      const roster = this.controller.render(60, 30).lines.map((line) => line.replace(ROW_TEXT, ""));
      if (roster.some((line) => line.startsWith("> Saved conversations"))) break;
      this.send(UP);
    }
    this.clear();
    this.send(ENTER);
    return this.last("saved-list").requestId;
  }

  openLocal(): number {
    const picker = this.open();
    assert.equal(this.controller.completeSavedList(picker, LOCAL_ROWS, 0), true);
    this.draw();
    return picker;
  }

  /** Opens the first remote Host and answers its listing. */
  openRemote(total: number, first = 32): number {
    this.open();
    this.send(SHIFT_TAB, DOWN, SHIFT_TAB);
    const list = this.last("saved-remote-list");
    assert.equal(this.controller.completeRemoteSavedWindow(list.requestId, ownerWindow(0, first, total)), true);
    return list.pickerId;
  }

  /** Draws the picker and reports that frame as actually written. */
  write(cols = COLS, rows = ROWS): number {
    this.draw(cols, rows);
    const token = this.controller.captureSavedPickerPresentation()?.renderToken;
    assert.ok(token !== undefined, "a complete remote frame was drawn");
    assert.equal(this.controller.settleSavedPickerRender(token), true);
    return token;
  }

  writeDialog(): number {
    this.controller.renderSavedDeleteConfirmation(COLS, ROWS);
    const token = this.controller.savedDeleteConfirmationRenderTokenNumber;
    assert.ok(token !== undefined, "a complete dialog was drawn");
    assert.equal(this.controller.settleSavedDeleteConfirmationRender(token), true);
    return token;
  }

  selected(): number | undefined {
    return this.controller.savedRemoteContext()?.selectedIndex;
  }
}

// --- The public Saved workflow. --------------------------------------------

test("a completed local open dismisses, disposes, selects, and focuses Main in that order", () => {
  const flow = new Workflow();
  const picker = flow.openLocal();
  flow.clear();
  flow.send(DOWN);
  flow.draw();
  flow.send(ENTER);
  const open = flow.last("saved-open");
  assert.deepEqual(open, { type: "saved-open", requestId: open.requestId, file: "/saved/two.jsonl", sessionId: "two" });
  flow.clear();
  flow.controller.completeSavedOpen(open.requestId + 1, "stale");
  assert.deepEqual(flow.seen, [], "another request settles nothing");
  flow.controller.completeSavedOpen(open.requestId, "row");
  assert.deepEqual(flow.seen, [
    { action: { type: "saved-dismiss", pickerId: picker }, focus: "form", picker },
    { action: { type: "select", id: "row" }, focus: "main", picker: undefined },
  ]);
  assert.deepEqual(flow.log, ["saved-dismiss", "dispose input-1", "select"]);
});

test("dismissal announces the picker before cancelling its listing, while both still own the pane", () => {
  const flow = new Workflow();
  const picker = flow.open();
  flow.clear();
  flow.send(ESC);
  assert.deepEqual(flow.seen, [
    { action: { type: "saved-dismiss", pickerId: picker }, focus: "form", picker },
    { action: { type: "saved-cancel", requestId: picker }, focus: "form", picker },
  ]);
  assert.deepEqual(flow.log, ["saved-dismiss", "saved-cancel", "dispose input-1"]);
  assert.equal(flow.controller.focus, "sidebar");
  assert.equal(flow.controller.completeSavedList(picker, LOCAL_ROWS, 0), false, "a late listing is refused");
});

test("a listing answered inside its own emit is accepted, because the request is recorded first", () => {
  const flow = new Workflow();
  let accepted: boolean | undefined;
  flow.onAction = (action) => {
    if (action.type === "saved-list") accepted = flow.controller.completeSavedList(action.requestId, LOCAL_ROWS, 0);
  };
  flow.open();
  assert.equal(accepted, true);
  assert.match(flow.draw(), /> First/);
});

test("a Host change retires the old picker, replaces its query input, then lists the new choice", () => {
  const flow = new Workflow(peerHost("A"));
  const local = flow.open();
  flow.clear();
  flow.send(SHIFT_TAB, DOWN);
  const remote = flow.last("saved-remote-list");
  assert.deepEqual(flow.actions(), [
    { type: "saved-dismiss", pickerId: local },
    { type: "saved-cancel", requestId: local },
    {
      type: "saved-remote-list", pickerId: remote.pickerId, requestId: remote.requestId, revision: 0,
      hostId: "A", hostRunId: "run-A", query: "", offset: 0, count: 32,
    },
  ]);
  assert.deepEqual(flow.log, ["saved-dismiss", "saved-cancel", "dispose input-1", "saved-remote-list"]);
  assert.equal(flow.seen[0]?.picker, local, "the old identity is announced while it still owns the pane");
  assert.equal(flow.seen[2]?.picker, remote.pickerId, "the new identity owns the pane before it lists");

  flow.clear();
  flow.send(DOWN);
  const back = flow.last("saved-list");
  assert.deepEqual(flow.actions(), [
    { type: "saved-remote-dismiss", pickerId: remote.pickerId, hostId: "A" },
    { type: "saved-list", requestId: back.requestId },
  ]);
  assert.equal(flow.controller.completeRemoteSavedWindow(remote.requestId, ownerWindow(0, 5, 5)), false,
    "the old Host's late reply reaches nothing");
  assert.equal(flow.controller.savedRemoteContext(), undefined);
});

test("remote paging reads one aligned window, wraps absolutely, and keeps at most three windows", () => {
  const flow = new Workflow(peerHost("A"));
  const picker = flow.openRemote(320);
  flow.write();
  flow.clear();
  flow.send(UP);
  const tail = flow.last("saved-remote-window");
  assert.deepEqual(flow.actions(), [{
    type: "saved-remote-window", pickerId: picker, requestId: tail.requestId, revision: 0, hostId: "A",
    hostRunId: "run-A", catalogId: "cat-1", resultId: "res-1", offset: 288, count: 32,
  }]);
  assert.equal(flow.selected(), 319);
  flow.send(DOWN, UP);
  assert.equal(flow.actions().length, 1, "an outstanding window is never requested twice");
  assert.equal(flow.controller.completeRemoteSavedWindow(tail.requestId, ownerWindow(288, 32, 320)), true);

  // Walk up across two more window boundaries; each answers before the next.
  for (let step = 0; step < 70; step += 1) {
    flow.send(UP);
    for (const requestId of flow.controller.savedRemoteContext()?.pendingReads ?? []) {
      const read = flow.actions().find((action) => action.type === "saved-remote-window" && action.requestId === requestId);
      assert.ok(read?.type === "saved-remote-window");
      assert.equal(flow.controller.completeRemoteSavedWindow(requestId, ownerWindow(read.offset, read.count, 320)), true);
    }
    flow.draw();
  }
  const windows = flow.controller.savedRemoteContext()?.windows ?? [];
  assert.equal(windows.length, 3);
  assert.ok(!windows.some(({ offset }) => offset === 0), "the window farthest from the selection was evicted");
  assert.ok(windows.some(({ offset, length }) => offset <= 249 && offset + length > 249));
  assert.equal(flow.selected(), 249);
});

test("a shorter owner window is continued from the wanted row instead of being read again", () => {
  const flow = new Workflow(peerHost("A"));
  flow.openRemote(40, 4);
  const next = flow.last("saved-remote-window");
  assert.equal(next.offset, 4, "the aligned start is already retained");
  assert.equal(flow.controller.completeRemoteSavedWindow(next.requestId, ownerWindow(4, 36, 40)), true);
  flow.draw();
  assert.deepEqual(flow.controller.savedRemoteContext()?.pendingReads, []);
});

test("a run that changes and returns clears the list, asks nothing, and revives no receipt", () => {
  const flow = new Workflow(peerHost("A"));
  flow.openRemote(5, 5);
  const token = flow.write();
  flow.send(ENTER);
  const resume = flow.last("saved-remote-resume");
  assert.equal(flow.controller.remoteSavedIntentStillCurrent(resume), true);
  flow.clear();
  flow.controller.setPeerUiSnapshot(peerSnapshot(peerHost("A", { roster: { state: "current", rows: [], hostRunId: "run-B" } })));
  flow.controller.setPeerUiSnapshot(peerSnapshot(peerHost("A")));
  assert.deepEqual(flow.actions(), [], "nothing is relisted or retried");
  assert.ok(flow.draw().includes(REMOTE_SAVED_HOST_CHANGED_NOTICE));
  assert.equal(flow.controller.settleSavedPickerRender(token), false);
  assert.equal(flow.controller.remoteSavedIntentStillCurrent(resume), false);
  assert.equal(flow.controller.remoteSavedAdmittedIntentStillOwned(resume), false);
  assert.equal(flow.controller.completeRemoteSavedResume(resume.requestId, { hostRunId: "run-A", rowId: "r" }), false);
  assert.equal(flow.controller.focus, "form", "the late Resume selects nothing");
  assert.deepEqual(flow.actions(), []);
});

test("an unusable remote reply retires its request with a notice and changes nothing else", () => {
  for (const [reply, notice] of [
    [ownerWindow(0, 5, 5, { hostRunId: "run-B" }), REMOTE_SAVED_OTHER_RUN_NOTICE],
    [{ ...ownerWindow(0, 5, 5), total: -1 }, "The remote Saved list reply was not usable; nothing was changed"],
  ] as const) {
    const flow = new Workflow(peerHost("A"));
    flow.open();
    flow.send(SHIFT_TAB, DOWN);
    const { requestId } = flow.last("saved-remote-list");
    assert.equal(flow.controller.completeRemoteSavedWindow(requestId, reply), false);
    assert.deepEqual(flow.controller.savedRemoteContext()?.pendingReads, []);
    assert.equal(flow.controller.savedRemoteContext()?.resultId, undefined);
    assert.ok(flow.draw().includes(notice));
    assert.equal(flow.controller.completeRemoteSavedWindow(requestId, ownerWindow(0, 5, 5)), false, "it is answered once");
  }
});

test("an identical picker redraw keeps its receipt, while every dialog redraw needs a new one", () => {
  const flow = new Workflow(peerHost("A"));
  flow.openRemote(5, 5);
  const token = flow.write();
  flow.draw();
  assert.equal(flow.controller.captureSavedPickerPresentation()?.renderToken, token);
  flow.clear();
  flow.send(CTRL_D);
  const prepare = flow.last("saved-remote-delete-prepare");
  assert.equal(prepare.renderToken, token, "the redraw did not revoke the earned receipt");
  assert.equal(flow.controller.completeRemoteSavedDeletePrepare(prepare.requestId, true), true);

  const first = flow.writeDialog();
  flow.controller.renderSavedDeleteConfirmation(COLS, ROWS);
  const second = flow.controller.savedDeleteConfirmationRenderTokenNumber;
  assert.ok(second !== undefined && second > first);
  flow.send(ENTER);
  assert.equal(flow.actions().length, 1, "the redrawn dialog is not written yet");
  assert.equal(flow.controller.settleSavedDeleteConfirmationRender(first), false);
  assert.equal(flow.controller.settleSavedDeleteConfirmationRender(second), true);
  flow.send(ENTER);
  const remove = flow.last("saved-remote-delete");
  assert.equal(remove.renderToken, second);
  assert.equal(flow.controller.remoteSavedIntentStillCurrent(remove), true);
  flow.controller.renderSavedDeleteConfirmation(COLS, ROWS);
  assert.equal(flow.controller.remoteSavedIntentStillCurrent(remove), false, "admission needs the written dialog");
  assert.equal(flow.controller.remoteSavedAdmittedIntentStillOwned(remove), true, "an admitted delete survives a repaint");

  flow.clear();
  assert.equal(flow.controller.completeRemoteSavedDelete(remove.requestId, "Deleted", true), true);
  assert.equal(flow.seen[0]?.action.type, "saved-remote-list", "a deletion relists the owner's catalog");
  assert.equal(flow.seen[0]?.focus, "form", "the picker owns the pane again before it relists");
  assert.match(flow.draw(), /! Deleted/);
});

test("a completed remote Resume dismisses while the picker owns the pane, then selects from Main", () => {
  const flow = new Workflow(peerHost("A"));
  const picker = flow.openRemote(5, 5);
  flow.write();
  flow.send(ENTER);
  const { requestId } = flow.last("saved-remote-resume");
  flow.clear();
  assert.equal(flow.controller.completeRemoteSavedResume(requestId, { hostRunId: "run-A", rowId: "row-9" }), true);
  assert.deepEqual(flow.seen, [
    { action: { type: "saved-remote-dismiss", pickerId: picker, hostId: "A" }, focus: "form", picker },
    { action: { type: "select-remote", hostId: "A", hostRunId: "run-A", rowId: "row-9" }, focus: "main", picker: undefined },
  ]);
  assert.deepEqual(flow.log, ["saved-remote-dismiss", "dispose input-2", "select-remote"]);
});

test("a live policy fact rules deletion until a snapshot reports a concrete exposure", () => {
  const flow = new Workflow(peerHost("A"));
  flow.openRemote(5, 5);
  flow.write();
  assert.equal(flow.controller.updateRemoteSavedDeleteExposure("B", "run-B", false), false, "another Host is not this picker's");
  assert.equal(flow.controller.updateRemoteSavedDeleteExposure("A", "run-A", false), true);
  flow.write();
  flow.clear();
  flow.send(CTRL_D);
  assert.deepEqual(flow.actions(), []);
  assert.ok(flow.draw().includes(REMOTE_SAVED_DELETE_OFF_NOTICE));

  flow.controller.setPeerUiSnapshot(peerSnapshot(peerHost("A", { saved: { supported: true, deleteExposed: null } })));
  assert.equal(flow.controller.savedPickerHost.kind === "remote" && flow.controller.savedPickerHost.deleteExposed, false,
    "an unknown exposure does not replace the live fact");
  flow.controller.setPeerUiSnapshot(peerSnapshot(peerHost("A")));
  flow.write();
  flow.send(CTRL_D);
  assert.deepEqual(flow.actions().map(({ type }) => type), ["saved-remote-delete-prepare"]);
});

test("a run change closes an unconfirmed delete dialog but leaves an emitted delete its answer", () => {
  for (const confirmed of [false, true]) {
    const flow = new Workflow(peerHost("A"));
    flow.openRemote(5, 5);
    flow.write();
    flow.send(CTRL_D);
    assert.equal(flow.controller.completeRemoteSavedDeletePrepare(flow.last("saved-remote-delete-prepare").requestId, true), true);
    flow.writeDialog();
    if (confirmed) flow.send(ENTER);
    flow.controller.setPeerUiSnapshot(peerSnapshot(peerHost("A", { roster: { state: "current", rows: [], hostRunId: "run-B" } })));
    assert.equal(flow.controller.focus, confirmed ? "confirm" : "form");
    if (confirmed) {
      const { requestId } = flow.last("saved-remote-delete");
      assert.equal(flow.controller.completeRemoteSavedDelete(requestId, "Outcome unknown", false), true);
      assert.equal(flow.controller.focus, "form");
    }
  }
});

test("another pane that takes over releases only the pending open", () => {
  const flow = new Workflow(peerHost("A"));
  flow.openLocal();
  flow.send(ENTER);
  const { requestId } = flow.last("saved-open");
  flow.controller.openPeerMenu();
  flow.clear();
  flow.controller.completeSavedOpen(requestId, "late");
  assert.deepEqual(flow.actions(), []);
  assert.equal(flow.controller.focus, "form");
  assert.equal(flow.controller.savedPickerRequestId, undefined);
});

test("a render that re-enters through the query input cannot authorize the picker it replaced", () => {
  const flow = new Workflow(peerHost("A"));
  flow.openRemote(5, 5);
  flow.write();
  flow.onInputRender = () => {
    flow.onInputRender = undefined;
    flow.send(SHIFT_TAB, DOWN);
  };
  flow.draw();
  assert.equal(flow.controller.savedPickerHost.kind, "local");
  assert.equal(flow.controller.captureSavedPickerPresentation(), undefined);
  flow.clear();
  flow.send(SHIFT_TAB, ENTER);
  assert.deepEqual(flow.actions(), []);
});

// --- Remote result windows. ------------------------------------------------

const VIEW = { selectedIndex: 0, listTop: 0, listRows: 10 };

/** A result of `total` rows bound to run-A, with its first window retained. */
function remoteResult(total: number, first = 32): RemoteSavedResult {
  const result = new RemoteSavedResult();
  result.restart({ requestId: 1, revision: 0, hostRunId: "run-A", listRows: 10, relist: true });
  const reply = result.accept(1, ownerWindow(0, first, total), { revision: 0, hostRunId: "run-A", view: VIEW });
  assert.equal(reply.kind, "accepted");
  return result;
}

test("remote result: a query searches only the bound catalog of the same run, and otherwise lists", () => {
  const ask = { requestId: 2, revision: 1, hostRunId: "run-A", listRows: 50, relist: false };
  assert.equal(new RemoteSavedResult().restart(ask).kind, "list", "nothing is bound yet");

  const bound = remoteResult(40);
  const search = bound.restart(ask);
  assert.deepEqual(search, {
    requestId: 2, revision: 1, hostRunId: "run-A", offset: 0, count: 50, kind: "search", catalogId: "cat-1",
  });
  assert.equal(bound.loading, true);
  assert.equal(bound.rowAt(0), undefined, "the superseded rows are gone at once");
  assert.deepEqual(bound.awaited, [2]);

  assert.equal(remoteResult(40).restart({ ...ask, relist: true }).kind, "list");
  const moved = remoteResult(40);
  assert.equal(moved.restart({ ...ask, hostRunId: "run-B" }).kind, "list");
  assert.equal(moved.boundRun, "run-B", "the other run's catalog is not kept");
  const unbound = remoteResult(40);
  unbound.unbind();
  assert.equal(unbound.boundRun, undefined);
  assert.equal(unbound.restart(ask).kind, "list");
});

test("remote result: one window per need, and no request id is spent when none is needed", () => {
  const result = remoteResult(200);
  let id = 10;
  const cover = (selectedIndex: number, hostRunId = "run-A") => result.cover({
    view: { ...VIEW, selectedIndex, listTop: selectedIndex }, revision: 0, hostRunId, nextRequestId: () => id++,
  });
  assert.equal(cover(5), undefined, "everything drawn is retained");
  assert.equal(cover(100, "run-B"), undefined, "another run is never asked with these handles");
  assert.equal(id, 10);
  assert.deepEqual(cover(100), {
    requestId: 10, kind: "window", revision: 0, hostRunId: "run-A", catalogId: "cat-1", resultId: "res-1",
    offset: 96, count: 32,
  });
  assert.equal(cover(101), undefined, "the same window is already awaited");
  assert.equal(id, 11);
  assert.equal(result.retire(10), true);
  assert.equal(result.retire(10), false);
  assert.equal(cover(101)?.requestId, 11, "a read that was never sent can be asked for again");

  const short = remoteResult(40, 4);
  assert.equal(short.cover({ view: VIEW, revision: 0, hostRunId: "run-A", nextRequestId: () => 1 })?.offset, 4);
});

test("remote result: a reply is answered once and refused without changing a retained row", () => {
  const request = { revision: 0, hostRunId: "run-A", view: { ...VIEW, selectedIndex: 40, listTop: 40 } };
  for (const [reply, facts, reason] of [
    [{ kind: "window" }, request, "malformed"],
    [ownerWindow(32, 32, 100, { hostRunId: "run-B" }), request, "other-run"],
    [ownerWindow(32, 32, 100, { resultId: "res-2" }), request, "superseded"],
    [ownerWindow(32, 32, 99), request, "superseded"],
    [ownerWindow(32, 32, 100), { ...request, hostRunId: undefined }, "superseded"],
  ] as const) {
    const result = remoteResult(100);
    result.cover({ view: request.view, revision: 0, hostRunId: "run-A", nextRequestId: () => 7 });
    assert.deepEqual(result.accept(8, reply, facts), { kind: "unknown" });
    assert.deepEqual(result.accept(7, reply, { ...facts, revision: 1 }), { kind: "unknown" });
    assert.deepEqual(result.awaited, [7], "neither of those answered the read");
    assert.deepEqual(result.accept(7, reply, facts), { kind: "refused", reason });
    assert.deepEqual(result.awaited, []);
    assert.deepEqual(result.retained, [{ offset: 0, length: 32 }]);
    assert.deepEqual(result.accept(7, ownerWindow(32, 32, 100), request), { kind: "unknown" });
  }
});

test("remote result: a shorter result clamps the selection, and eviction reports a lost selected row", () => {
  const shorter = remoteResult(100);
  shorter.restart({ requestId: 2, revision: 1, hostRunId: "run-A", listRows: 10, relist: false });
  const clamped = shorter.accept(2, ownerWindow(0, 32, 3, { resultId: "res-2" }), {
    revision: 1, hostRunId: "run-A", view: { ...VIEW, selectedIndex: 50 },
  });
  assert.deepEqual(clamped, { kind: "accepted", replaced: true, selectedIndex: 2, selectionLost: false, rows: 3 });

  const result = remoteResult(400);
  let id = 10;
  const read = (selectedIndex: number, offset: number) => {
    const view = { ...VIEW, selectedIndex, listTop: selectedIndex };
    const asked = result.cover({ view, revision: 0, hostRunId: "run-A", nextRequestId: () => id++ });
    assert.equal(asked?.offset, offset);
    return (drawnAt: number) => result.accept(asked.requestId, ownerWindow(offset, 32, 400), {
      revision: 0, hostRunId: "run-A", view: { ...VIEW, selectedIndex: drawnAt, listTop: drawnAt },
    });
  };
  read(200, 192)(200);
  read(100, 96)(100);
  assert.equal(result.retained.length, 3);
  const last = read(300, 288)(100);
  assert.ok(last.kind === "accepted" && !last.replaced && !last.selectionLost, "the drawn selection is kept");
  assert.deepEqual(result.retained.map(({ offset }) => offset), [288, 96, 0],
    "the window farthest from the selection went, although it was not the oldest");
});

// --- Remote authority. -----------------------------------------------------

function remoteFacts(overrides: Partial<RemoteSavedFacts> = {}): RemoteSavedFacts {
  return {
    pickerId: 1, revision: 0, selectedIndex: 0, hostId: "A", hostLabel: "host-A", hostRunId: "run-A",
    deleteExposed: true, result: remoteResult(3), ...overrides,
  };
}

function drawAuthority(authority: RemoteSavedAuthority, facts: RemoteSavedFacts, cols = 70): number {
  return authority.drawFrame({
    pickerId: facts.pickerId, revision: facts.revision, hostId: facts.hostId, hostRunId: "run-A",
    catalogId: "cat-1", resultId: "res-1", total: 3, selectedIndex: facts.selectedIndex,
    selectedEntryId: `e-${facts.selectedIndex}`, deleteExposed: facts.deleteExposed, cols, rows: 30,
    drawn: [0, 1].map((index) => ({ paneRow: index + 2, index, entryId: `e-${index}` })),
  }, authority.beginFrame());
}

test("remote authority: nothing is frozen before the exact frame is written, and no request id is spent", () => {
  const authority = new RemoteSavedAuthority();
  const facts = remoteFacts();
  const unused = (): number => assert.fail("no request id may be taken");
  assert.equal(authority.freeze(0, facts, unused), "unwritten");
  const token = drawAuthority(authority, facts);
  assert.equal(authority.freeze(0, facts, unused), "unwritten", "drawing is not writing");
  assert.equal(authority.settleFrame(facts, token + 1), false);
  assert.equal(authority.settleFrame(undefined, token), false, "the picker is not the focused surface");
  assert.equal(authority.settleFrame(facts, token), true);
  assert.equal(authority.freeze(2, facts, unused), "loading", "a retained row that was not drawn cannot act");
  assert.equal(authority.freeze(9, facts, unused), "loading", "a placeholder cannot act");
  const operation = authority.freeze(1, facts, () => 5);
  assert.ok(typeof operation !== "string");
  assert.deepEqual([operation.requestId, operation.entryId, operation.index, operation.selectedIndex, operation.renderToken],
    [5, "e-1", 1, 0, token]);
});

test("remote authority: an identical redraw keeps its receipt and any other draw starts unwritten", () => {
  const authority = new RemoteSavedAuthority();
  const facts = remoteFacts();
  const token = drawAuthority(authority, facts);
  authority.settleFrame(facts, token);
  assert.equal(drawAuthority(authority, facts), token);
  assert.ok(authority.writtenFrame(facts, token) !== undefined);
  const resized = drawAuthority(authority, facts, 71);
  assert.notEqual(resized, token);
  assert.equal(authority.writtenFrame(facts), undefined);
  authority.settleFrame(facts, resized);
  for (const change of [
    { pickerId: 2 }, { revision: 1 }, { selectedIndex: 1 }, { hostId: "B" }, { hostRunId: undefined },
    { deleteExposed: false }, { result: new RemoteSavedResult() },
  ]) assert.equal(authority.currentFrame({ ...facts, ...change }), undefined, JSON.stringify(Object.keys(change)));
  assert.ok(authority.writtenFrame(facts) !== undefined);
  authority.beginFrame();
  assert.equal(authority.currentFrame(facts), undefined, "a render that drew no list leaves no frame");
});

test("remote authority: a view that changed and changed back revives neither frame nor operation", () => {
  const authority = new RemoteSavedAuthority();
  const facts = remoteFacts();
  const token = drawAuthority(authority, facts);
  authority.settleFrame(facts, token);
  const resume = authority.freeze(0, facts, () => 5);
  const prepare = authority.freeze(0, facts, () => 6);
  assert.ok(typeof resume !== "string" && typeof prepare !== "string");
  authority.beginResume(resume);
  authority.beginPrepare(prepare);
  assert.equal(authority.owns(resume, facts), true);
  authority.retireView();
  assert.equal(authority.owns(resume, facts), false);
  assert.equal(authority.preparing, false);
  assert.equal(authority.resuming, true, "the accepted Resume still fences a duplicate");
  assert.notEqual(drawAuthority(authority, facts), token);
  assert.equal(authority.owns(resume, facts), false);
  assert.equal(authority.settlePrepare(6), undefined);
  assert.equal(authority.settleResume(6), undefined);
  assert.equal(authority.settleResume(5), resume);
  assert.equal(authority.settleResume(5), undefined, "a request is settled once");
});

test("remote authority: a confirmed Delete is its frozen target under a new request and dialog token", () => {
  const authority = new RemoteSavedAuthority();
  const facts = remoteFacts();
  authority.settleFrame(facts, drawAuthority(authority, facts));
  const target = authority.freeze(0, facts, () => 5);
  assert.ok(typeof target !== "string");
  authority.openDelete(target);
  assert.deepEqual([authority.deleting, authority.busy], [false, true]);
  const confirmed = authority.confirmDelete(target, 8, 99);
  assert.deepEqual([confirmed.requestId, confirmed.renderToken, confirmed.entryId], [8, 99, "e-0"]);
  assert.equal(authority.confirms(confirmed), true);
  assert.equal(authority.confirms({ ...confirmed, entryId: "e-1" }), false);
  assert.equal(authority.confirmedDelete(5), undefined, "the prepare's id cannot complete the Delete");
  assert.equal(authority.confirmedDelete(8), confirmed);
  const intent = {
    type: "saved-remote-delete", pickerId: 1, requestId: 8, revision: 0, hostId: "A", hostRunId: "run-A",
    catalogId: "cat-1", resultId: "res-1", entryId: "e-0", renderToken: 99,
  } as const;
  assert.equal(authority.pending(intent), confirmed);
  assert.equal(authority.pending({ ...intent, renderToken: 98 }), undefined);
  assert.equal(authority.pending({ ...intent, type: "saved-remote-delete-prepare" }), undefined);
  authority.closeDelete();
  assert.equal(authority.busy, false);
});

test("remote authority: a frame loses its rows to eviction only when it drew them", () => {
  const authority = new RemoteSavedAuthority();
  const facts = remoteFacts();
  const token = drawAuthority(authority, facts);
  authority.settleFrame(facts, token);
  assert.equal(authority.dropEvictedFrame(facts.result), false);
  assert.equal(authority.dropEvictedFrame(new RemoteSavedResult()), true);
  assert.equal(authority.currentFrame(facts), undefined, "the rows coming back does not restore the frame");
  assert.equal(authority.dropEvictedFrame(new RemoteSavedResult()), false);
});

// --- Local list. -----------------------------------------------------------

test("local list: only the newest request settles, and clearing keeps its fences", () => {
  const list = new LocalSavedList();
  list.beginListing(1);
  list.beginListing(2);
  assert.deepEqual([list.awaitsListing(1), list.awaitsListing(2), list.canStartDelete], [false, true, false]);
  list.acceptListing([...LOCAL_ROWS, { id: "", file: "/x", caption: "no id" }, { id: "x", file: "", caption: "no file" }], -3);
  assert.deepEqual(list.rows.map(({ id }) => id), ["one", "two"]);
  assert.equal(list.issueCount, 0);
  list.beginOpen(3);
  assert.equal(list.settleOpen(2), false);
  list.clear();
  assert.equal(list.opening, true);
  assert.equal(list.settleOpen(3), true);
  assert.equal(list.settleOpen(3), false);
  list.beginOpen(4);
  list.releaseOpen();
  assert.equal(list.settleOpen(4), false, "a released open selects nothing later");
});

test("local list: a deletion keeps its frozen row through check, dialog, and confirmation", () => {
  const list = new LocalSavedList();
  const row = { id: "one", file: "/saved/one.jsonl", caption: "First" };
  const check = list.beginDeleteCheck(row, { pickerId: 1, requestId: 5, revision: 2 });
  row.caption = "changed later";
  assert.equal(check.row.caption, "First");
  assert.equal(list.canStartDelete, false);
  assert.equal(list.isChecking({ ...check, file: "/saved/two.jsonl" }), false);
  assert.equal(list.isChecking(check), true);
  assert.equal(list.settleDeleteCheck(6), undefined);
  assert.equal(list.settleDeleteCheck(5), check);
  assert.equal(list.settleDeleteCheck(5), undefined);
  assert.equal(list.busy, false);
  list.openDelete(check);
  assert.equal(list.isConfirmed(check), false, "an open dialog has confirmed nothing");
  assert.equal(list.confirmedDelete(5), undefined);
  list.confirmDelete(check);
  assert.equal(list.isConfirmed(check), true);
  assert.equal(list.isConfirmed({ ...check, revision: 3 }), false);
  assert.equal(list.confirmedDelete(5), check);
  list.closeDelete();
  assert.deepEqual([list.isConfirmed(check), list.canStartDelete], [false, true]);
});

// --- Host choice. ----------------------------------------------------------

function destination(id: string, overrides: Partial<SavedDestination> = {}): SavedDestination {
  return {
    id, label: `host-${id}`, hostRunId: `run-${id}`, connected: true,
    saved: { supported: true, deleteExposed: true }, ...overrides,
  };
}

test("Host choice: offers Local and described connected owners, and keeps a chosen one that vanished", () => {
  const choice = new SavedHostChoice();
  const known = [
    destination("A"),
    destination("B", { connected: false }),
    destination("C", { saved: undefined }),
    destination("D", { saved: { supported: false, deleteExposed: true } }),
  ];
  assert.deepEqual(choice.options(known).map(({ hostId, supported, deleteExposed }) => [hostId, supported, deleteExposed]),
    [["", true, null], ["A", true, true], ["D", false, null]]);
  assert.equal(choice.offered(undefined), false);
  assert.equal(choice.offered([known[3]!]), false, "an unsupported owner alone offers nothing");
  assert.equal(choice.offered(known), true);
  assert.equal(choice.neighbour([], 1), undefined);

  const next = choice.neighbour(known, 1);
  assert.equal(next?.hostId, "A");
  choice.choose(next!);
  assert.equal(choice.neighbour(known, -1)?.kind, "local");
  const before = choice.optionsKey(known);
  const gone = choice.current([]);
  assert.deepEqual([gone?.hostId, gone?.label, gone?.connected], ["A", "host-A", false]);
  assert.equal(choice.offered([]), true, "the choice never silently becomes Local");
  assert.notEqual(choice.optionsKey([]), before);
  choice.reset();
  assert.equal(choice.chosen.kind, "local");
});

test("Host choice: an unusable destination says which fact is missing", () => {
  const choice = new SavedHostChoice();
  choice.choose(choice.options([destination("A")])[1]!);
  for (const [change, notice] of [
    [{}, undefined],
    [{ connected: false }, REMOTE_SAVED_DISCONNECTED_NOTICE],
    [{ saved: { supported: false } }, REMOTE_SAVED_UNSUPPORTED_NOTICE],
    [{ hostRunId: null }, REMOTE_SAVED_NO_RUN_NOTICE],
  ] as const) {
    const option = choice.current([destination("A", change)]);
    assert.equal(unusableSavedHostText(option), notice);
    assert.equal(isUsableSavedHost(option), notice === undefined);
  }
});

test("Host choice: a live policy fact binds one host and run until a snapshot states its own", () => {
  const choice = new SavedHostChoice();
  const exposed = (...known: SavedDestination[]) => choice.current(known)?.deleteExposed;
  assert.equal(choice.reportPolicy("A", "run-A", false), false, "Local has no owner policy");
  choice.choose(choice.options([destination("A")])[1]!);
  assert.equal(choice.reportPolicy("B", "run-B", false), false);
  assert.equal(choice.reportPolicy("A", "", false), false);
  assert.equal(choice.reportPolicy("A", "run-A", false), true);
  assert.equal(exposed(destination("A")), false);
  assert.equal(exposed(destination("A", { hostRunId: "run-2" })), true, "another run is not described by it");
  choice.supersedePolicy([destination("A", { saved: { supported: true, deleteExposed: null } })]);
  assert.equal(exposed(destination("A")), false, "an unknown exposure supersedes nothing");
  choice.supersedePolicy([destination("A")]);
  assert.equal(exposed(destination("A")), true);
});

// --- Query input. ----------------------------------------------------------

test("query input: a failing host factory falls back to Pi's input with a notice", () => {
  const { input, notice } = openQueryInput(() => { throw new Error("private detail"); });
  assert.equal(notice, "Native query input is unavailable; using Pi's default keys");
  input.handleInput("ab");
  assert.equal(input.getValue(), "ab");
  assert.equal(queryInputMatches(input, ENTER, "tui.select.confirm"), true);
  input.dispose();
  assert.equal(input.getValue(), "", "private query text is discarded");

  const own = scriptedInput([], "own");
  assert.equal(openQueryInput(() => ({ ...own, notice: "native notice" })).notice, "native notice");
});

test("query input: a throwing matcher, hint, or render costs only that key, hint, or row", () => {
  const fail = (): never => { throw new Error("broken"); };
  const broken: SidebarSavedQueryInput = { ...scriptedInput([], "broken"), matches: fail, keys: fail, render: fail };
  assert.equal(queryInputMatches(broken, ENTER, "tui.select.confirm"), false);
  assert.equal(queryInputKeyHint(broken, "tui.select.confirm", "enter"), "enter");
  assert.equal(renderQueryInputLine(broken, 20, 1).mouseSource, undefined);
  assert.equal(queryInputMatches(undefined, ESC, "tui.select.cancel"), true, "without an input Pi's defaults apply");
});

// --- The picker against a recorded host. -----------------------------------

class PickerHarness {
  readonly log: string[] = [];
  surface: "picker" | "delete" | "other" = "other";
  destinations: readonly SavedDestination[] | undefined;
  /** When set, the host consumes every key as the reserved toggle would. */
  reserved = false;
  paste = false;
  private nextId = 1;
  readonly picker: SavedPicker;

  constructor(...destinations: readonly SavedDestination[]) {
    this.destinations = destinations;
    const host: SavedPickerHost = {
      surface: () => this.surface,
      ownsPane: () => this.surface !== "other",
      isOpen: () => this.surface !== "other",
      destinations: () => this.destinations,
      nextRequestId: () => this.nextId++,
      pasteInProgress: () => this.paste,
      routeBracketedPaste: () => this.paste,
      dropPasteCarry: () => { this.log.push("drop-carry"); },
      consumeReservedInput: (_data, beforeToggle) => {
        if (this.reserved) beforeToggle();
        return this.reserved;
      },
      claimHeldAction: () => { this.log.push("claim-held"); },
      claimSubmit: () => { this.log.push("claim-submit"); },
      claimEscape: () => { this.log.push("claim-escape"); },
      transition: (next) => {
        this.log.push(`to ${next.to}`);
        this.surface = next.to === "delete" ? "delete" : next.to === "picker" || next.to === "list" ? "picker" : "other";
      },
      emit: (action) => { this.log.push(action.type); },
      invalidate: () => {},
      toggleLabel: () => "alt+left",
      paint: () => "",
      confirmFrame: (header, body, hints) => [header, ...body, ...hints],
      renderTooSmall: () => ({ lines: ["too small"] }),
    };
    this.picker = new SavedPicker(host, () => scriptedInput(this.log, "input"));
  }

  take(): string[] {
    return this.log.splice(0);
  }

  openLocal(): void {
    this.picker.open();
    const id = this.picker.openPickerId;
    assert.ok(id !== undefined && this.picker.completeListing(id, LOCAL_ROWS, 0, id));
    this.picker.render(COLS, ROWS);
    this.take();
  }
}

test("picker: opening takes the pane first, and the toggle dismisses before the pane hides", () => {
  const harness = new PickerHarness();
  harness.picker.open();
  assert.deepEqual(harness.take(), ["to picker", "saved-list"]);
  harness.reserved = true;
  harness.picker.handleInput(TOGGLE);
  assert.deepEqual(harness.take(), ["saved-dismiss", "saved-cancel", "dispose input", "to roster"]);
  assert.equal(harness.picker.openPickerId, undefined);
});

test("picker: an open fences its key before it is announced, and only a drawn row can open", () => {
  const harness = new PickerHarness();
  harness.openLocal();
  harness.picker.beginPaneFrame();
  harness.picker.handleInput(ENTER);
  assert.deepEqual(harness.take(), [], "no row is drawn");
  harness.picker.render(COLS, ROWS);
  harness.picker.handleInput(ENTER);
  assert.deepEqual(harness.take(), ["claim-submit", "claim-held", "saved-open"]);
  harness.picker.handleInput(ENTER);
  assert.deepEqual(harness.take(), [], "a pending open is not sent twice");
  assert.ok(harness.picker.render(COLS, ROWS).lines.some((line) => line.includes("already starting")));
});

test("picker: pasted keys edit the query, and edit nothing while the Host line owns focus", () => {
  const harness = new PickerHarness(destination("A"));
  harness.openLocal();
  harness.paste = true;
  harness.picker.handleInput(ENTER);
  assert.deepEqual(harness.take(), ["saved-search"]);
  assert.equal(harness.picker.queryText, ENTER);
  harness.paste = false;
  harness.picker.handleInput(SHIFT_TAB);
  harness.paste = true;
  harness.picker.handleInput("text");
  assert.equal(harness.picker.queryText, ENTER);
  harness.paste = false;
  harness.picker.handleInput(ESC);
  assert.deepEqual(harness.take(), ["claim-escape", "drop-carry"], "Escape leaves the Host line, not the picker");
  harness.picker.handleInput(ESC);
  assert.deepEqual(harness.take(), ["claim-held", "claim-escape", "saved-dismiss", "dispose input", "to roster"]);
});

test("picker: a local delete needs a check, a written dialog, and one fresh key", () => {
  const harness = new PickerHarness();
  harness.openLocal();
  harness.picker.handleInput(CTRL_D);
  assert.deepEqual(harness.take(), ["claim-held", "saved-delete-prepare"]);
  assert.equal(harness.picker.completeDeleteCheck(2, true), true);
  assert.deepEqual(harness.take(), ["to delete"]);

  harness.picker.handleDeleteInput(ENTER);
  const dialog = harness.picker.renderDelete(COLS, ROWS).lines;
  assert.ok(dialog.includes("Saved file: /saved/one.jsonl"));
  harness.picker.handleDeleteInput(ENTER);
  assert.deepEqual(harness.take(), [], "neither an undrawn nor an unwritten dialog confirms");
  const token = harness.picker.deleteRenderToken;
  assert.ok(token !== undefined && harness.picker.settleDeleteRender(token));
  harness.picker.handleDeleteInput(ENTER);
  assert.deepEqual(harness.take(), ["claim-held", "saved-delete"]);
  assert.equal(harness.picker.completeDelete(2, "Deleted", true), true);
  assert.deepEqual(harness.take(), ["to list", "saved-refresh"]);
  assert.equal(harness.picker.completeDelete(2, "Deleted", true), false);
});

test("picker: a dialog that cannot show the whole file path gives no token to confirm", () => {
  const harness = new PickerHarness();
  harness.openLocal();
  harness.picker.handleInput(CTRL_D);
  harness.picker.completeDeleteCheck(2, true);
  harness.picker.renderDelete(COLS, ROWS);
  const token = harness.picker.deleteRenderToken;
  assert.deepEqual(harness.picker.renderDelete(COLS, 5).lines, ["too small"]);
  assert.equal(harness.picker.deleteRenderToken, undefined);
  assert.ok(token !== undefined);
  assert.equal(harness.picker.settleDeleteRender(token), false, "the earlier drawing no longer counts");
});

test("picker: a pointer map acts only on the picker, geometry, and Host list that drew it", () => {
  const harness = new PickerHarness(destination("A"));
  harness.openLocal();
  const { rows, host, query } = harness.picker.pointerMap;
  assert.ok(rows !== undefined && host !== undefined && query !== undefined);
  const second = rows.entries[1]!;
  assert.equal(harness.picker.activateRowAt(rows, 2, second.paneRow, COLS - 1, ROWS), false);
  assert.equal(harness.picker.placeCaretAt(query, 2, query.region.top, COLS, ROWS), false, "this input has no pointer support");
  harness.destinations = [destination("A"), destination("B")];
  assert.equal(harness.picker.activateHostAt(host, host.valueStart, host.row, COLS, ROWS), false);
  harness.destinations = [destination("A")];
  assert.equal(harness.picker.activateHostAt(host, host.valueStart, host.row, COLS, ROWS), true);
  assert.deepEqual(harness.take(), ["saved-dismiss", "dispose input", "saved-remote-list"]);
  assert.equal(harness.picker.chosenHost.kind, "remote");
  assert.equal(harness.picker.activateRowAt(rows, 2, second.paneRow, COLS, ROWS), false, "a local row never acts in a remote picker");
  assert.deepEqual(harness.take(), []);
});

test("Saved modules reach the sidebar only through the interface they are given", () => {
  const sourceRoot = join(__dirname, "..", "..", "src", "session-host");
  for (const name of [
    "sidebar-local-saved", "sidebar-query-input", "sidebar-remote-saved-authority", "sidebar-remote-saved-result",
    "sidebar-saved-host", "sidebar-saved-picker", "sidebar-saved-types", "sidebar-saved-view",
  ]) {
    const path = join(sourceRoot, `${name}.ts`);
    assert.ok(existsSync(path), `${name} source must be readable`);
    const imports = [...readFileSync(path, "utf8").matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]!);
    for (const specifier of imports) {
      assert.ok(!specifier.startsWith("node:") && !["./sidebar", "./main", "./instances", "./terminal-surface"].includes(specifier),
        `${name} must not import ${specifier}`);
    }
  }
});

// --- Network: drafts and the consent review on their own. ------------------

/** Fixed origin of the injected clock; nothing here reads the real one. */
const NOW = 1_700_000_000_000;

function pendingConsent(id: string, overrides: Partial<PeerUiConsent> = {}): PeerUiConsent {
  return {
    id, kind: "incoming", label: `peer-${id}`, fingerprint: `SHA256:${id}`, endpoint: "192.0.2.10:51234",
    requestedAt: NOW, expiresAt: NOW + 120_000, ...overrides,
  };
}

function offeredRepair(generation: number): NonNullable<PeerUiSnapshot["storage"]> {
  return {
    platform: "posix",
    problems: [{ store: "settings", reason: "unsafe-permissions", object: "session-host" }],
    repair: {
      state: "offered", generation,
      targets: [{ target: "session-host", status: "repairable", reason: "unsafe-permissions" }],
    },
  };
}

test("Network drafts: saved listen settings never overwrite an unsaved edit until they equal it", () => {
  const drafts = new PeerDrafts();
  const settings = peerSnapshot().settings!;
  drafts.observeSettings(settings);
  assert.deepEqual(drafts.values.listen, { host: "127.0.0.1", port: "8443", unsaved: false });
  assert.equal(drafts.keep("bind-port", "http"), "Listen port must be a whole number");
  assert.equal(drafts.values.listen.unsaved, false, "a refused value is not kept");
  assert.equal(drafts.keep("bind-port", "9000"), undefined);
  for (const other of [{ ...settings, bindHost: "10.0.0.1", bindPort: 1 }, null]) {
    drafts.observeSettings(other);
    assert.deepEqual(drafts.values.listen, { host: "127.0.0.1", port: "9000", unsaved: true });
  }
  drafts.observeSettings({ ...settings, bindPort: 9000 });
  assert.equal(drafts.values.listen.unsaved, false, "the coordinator now reports exactly the draft");
  drafts.observeSettings(null);
  assert.deepEqual(drafts.values.listen, { host: "", port: "", unsaved: false });
  assert.ok("error" in drafts.listenRequest(), "unknown settings suggest no address to request");
});

test("Network drafts: an Add draft leaves once and whole, and an address edit keeps its frozen endpoint", () => {
  const drafts = new PeerDrafts();
  drafts.keep("add-label", "Lab");
  drafts.keep("add-host", "lab.example");
  assert.ok("error" in drafts.takeAddRequest());
  assert.equal(drafts.text("add-host"), "lab.example", "a refused draft is kept for correction");
  drafts.keep("add-port", "22");
  assert.deepEqual(drafts.takeAddRequest(), { request: { label: "Lab", host: "lab.example", port: "22" } });
  assert.ok("error" in drafts.takeAddRequest(), "the same draft cannot be requested twice");

  assert.ok("error" in drafts.editRequest());
  drafts.beginEdit(peerHost("A"));
  assert.equal(drafts.text("edit-host"), "10.0.0.5");
  drafts.keep("edit-host", "10.0.0.9");
  assert.deepEqual(drafts.editRequest(), {
    request: { target: { hostId: "A", label: "host-A", host: "10.0.0.5", port: 8443 }, host: "10.0.0.9" },
  });
  drafts.endEdit();
  assert.ok("error" in drafts.editRequest());
});

test("Network consent: only the written frame of the current choice decides, and the countdown keeps its receipt", () => {
  let now = NOW;
  const review = new PeerConsentReview(() => now);
  const request = pendingConsent("A");
  const pending = [request];
  const draw = (): number => {
    review.beginFrame();
    assert.ok(review.render(COLS, ROWS, pending, () => "") !== undefined);
    const token = review.capture(pending)?.renderToken;
    assert.ok(token !== undefined);
    return token;
  };
  review.open(request);
  const unwritten = draw();
  assert.equal(review.decide(pending), undefined, "drawing alone authorizes nothing");
  const deny = draw();
  assert.notEqual(deny, unwritten, "the refusal notice made a different frame");
  review.recordWritten(deny);
  now += 5_000;
  assert.equal(draw(), deny, "the live countdown is not identity");
  const decision = review.decide(pending);
  assert.equal(decision?.decision, "deny");
  assert.equal(decision?.renderToken, deny);

  assert.equal(review.toggle(), true);
  assert.equal(review.decide(pending), undefined);
  assert.equal(review.choose("deny"), true);
  assert.notEqual(draw(), deny);
  assert.equal(review.decide(pending), undefined, "changing the choice and back revives no receipt");

  const last = draw();
  review.recordWritten(last);
  now = request.expiresAt;
  assert.equal(review.isCurrent(last, pending), false);
  assert.equal(review.decide(pending), undefined, "the approval window ended");
  review.beginFrame();
  assert.ok(review.render(COLS, ROWS, pending, () => "") !== undefined);
  assert.equal(review.capture(pending), undefined, "an ended request is still shown but names no token");
});

test("Network consent: a request that changes and returns, or a frame that did not fit, needs a new receipt", () => {
  const review = new PeerConsentReview(() => NOW);
  const request = pendingConsent("A");
  const write = (): number => {
    review.beginFrame();
    review.render(COLS, ROWS, [request], () => "");
    const token = review.capture([request])?.renderToken;
    assert.ok(token !== undefined);
    review.recordWritten(token);
    return token;
  };
  review.open(request);
  const first = write();
  review.observe([pendingConsent("B", { requestedAt: NOW - 1 }), request]);
  assert.equal(review.isCurrent(first, [request]), true, "an unrelated request changes nothing");
  review.observe([{ ...request, fingerprint: "SHA256:other" }]);
  review.observe([request]);
  assert.equal(review.isCurrent(first, [request]), false);
  assert.equal(review.decide([request]), undefined);

  const second = write();
  assert.equal(review.render(COLS, 5, [request], () => ""), undefined);
  review.render(COLS, ROWS, [request], () => "");
  assert.notEqual(review.capture([request])?.renderToken, second);
  assert.equal(review.decide([request]), undefined);
});

// --- The Network interaction against a recorded host. ----------------------

class NetworkHarness {
  readonly log: string[] = [];
  readonly actions: PeerUiAction[] = [];
  surface: PeerScene["surface"] = "none";
  fieldText: string | undefined;
  fieldError: string | undefined;
  onEmit: ((action: PeerUiAction) => void) | undefined;
  readonly peer: PeerInteraction;

  constructor(public snapshot: PeerUiSnapshot) {
    this.peer = new PeerInteraction({
      now: () => NOW,
      emit: (action) => {
        this.log.push(action.type);
        this.actions.push(action);
        this.onEmit?.(action);
      },
      invalidate: () => { this.log.push("redraw"); },
      transition: (next) => {
        this.log.push(`to ${next.to}`);
        this.fieldText = "text" in next ? next.text : undefined;
        this.fieldError = next.to === "field-again" ? next.error : undefined;
        // As the Sidebar does, closing the field gives it up.
        if (next.to === "field-done") this.peer.abandonField();
        this.surface = next.to === "dialog" ? "dialog"
          : next.to === "pane" || next.to === "field-done" ? "pane" : "none";
      },
      claimHeldAction: () => { this.log.push("claim-held"); },
      claimEscape: () => { this.log.push("claim-escape"); },
      toggleLabel: () => "alt+left",
      paint: () => "",
      remoteStatus: () => "status",
    });
    this.observe(snapshot);
    this.open();
  }

  get scene(): PeerScene {
    return { snapshot: this.snapshot, surface: this.surface };
  }

  take(): string[] {
    return this.log.splice(0);
  }

  open(): void {
    this.peer.open();
    this.surface = "pane";
  }

  observe(snapshot: PeerUiSnapshot): void {
    this.snapshot = snapshot;
    this.peer.observeSettings(snapshot.settings);
    this.peer.observeRequests(snapshot);
  }

  /** One key for whichever surface holds the keyboard; returns what it caused, in order. */
  press(data: string): string[] {
    this.take();
    if (this.surface === "dialog") this.peer.handleDialogInput(data, this.scene);
    else this.peer.handlePaneInput(data, this.scene);
    return this.take();
  }

  draw(): string {
    this.peer.beginFrame();
    const frame = this.surface === "dialog"
      ? this.peer.renderDialog(100, 50, this.snapshot)
      : this.peer.renderPane(100, 50, this.snapshot);
    assert.ok(frame !== undefined, "the whole surface fits");
    return frame.lines.map((line) => line.replace(ROW_TEXT, "").trimEnd()).join("\n");
  }

  /** Draws the surface and reports that frame as actually written. */
  write(family: PeerFrameFamily): number {
    this.draw();
    const shown = family === "consent" ? this.peer.captureConsent(this.scene)
      : family === "repair" ? this.peer.captureRepair(this.scene) : this.peer.captureOptIn(this.scene);
    assert.ok(shown !== undefined, `a complete ${family} frame was drawn`);
    assert.equal(this.peer.settleFrame(family, shown.renderToken, this.scene), true);
    return shown.renderToken;
  }

  /** Moves the drawn highlight to the row that starts with `text`. */
  select(text: string): void {
    for (let step = 0; step < 40; step += 1) {
      if (this.draw().split("\n").some((line) => line.startsWith(`> ${text}`))) {
        this.take();
        return;
      }
      this.press(DOWN);
    }
    assert.fail(`network row ${text} could not be selected`);
  }

  /** Opens the highlighted field, types `value`, and submits it. */
  type(value: string): void {
    assert.deepEqual(this.press(ENTER), ["to field"]);
    this.peer.submitField(value);
  }
}

test("Network: one Add request leaves after the menu closed, and only for rows drawn with the whole draft", () => {
  const harness = new NetworkHarness(peerSnapshot());
  harness.select("Add destination");
  assert.deepEqual(harness.press(ENTER), ["redraw"]);
  harness.select("Name: (not set)");
  harness.type("  ");
  assert.deepEqual(harness.take(), ["to field-again"]);
  assert.deepEqual([harness.fieldText, harness.fieldError], ["  ", "A destination name is required"]);
  harness.peer.submitField("Lab");
  assert.deepEqual(harness.take(), ["to field-done"]);
  assert.deepEqual(harness.press(ENTER), ["redraw"], "the drawn row still shows the old draft");
  assert.match(harness.draw(), /The network pane changed; review it before acting/);

  harness.select("Add destination (enter to add)");
  assert.deepEqual(harness.press(ENTER), ["redraw"]);
  assert.match(harness.draw(), /Destination host is required/);
  harness.select("Host: (not set)");
  harness.type("lab.example");
  harness.select("Port: (not set)");
  harness.type("22");
  harness.select("Add destination (enter to add)");
  assert.deepEqual(harness.press(ENTER), ["redraw", "peer-add"]);
  assert.deepEqual(harness.actions, [{ type: "peer-add", label: "Lab", host: "lab.example", port: "22" }]);
  harness.select("Add destination");
  harness.press(ENTER);
  assert.match(harness.draw(), /> Name: \(not set\)/, "the sent draft is gone");
});

test("Network: an address edit requests the endpoint it was opened with, whatever a later snapshot says", () => {
  const harness = new NetworkHarness(peerSnapshot(peerHost("A")));
  harness.select("Edit address");
  harness.press(ENTER);
  harness.observe(peerSnapshot(peerHost("A", { host: "10.9.9.9" })));
  harness.select("Address: 10.0.0.5");
  harness.type("10.0.0.7");
  harness.select("Save address");
  assert.deepEqual(harness.press(ENTER), ["redraw", "peer-edit-host"]);
  assert.deepEqual(harness.actions, [{
    type: "peer-edit-host", hostId: "A", expectedHost: "10.0.0.5", expectedPort: 8443, host: "10.0.0.7",
  }]);
});

test("Network: Escape leaves a menu before the pane, and hiding keeps only the unsent drafts", () => {
  const harness = new NetworkHarness(peerSnapshot(peerHost("A")));
  harness.select("Add destination");
  harness.press(ENTER);
  harness.select("Name: (not set)");
  harness.type("Lab");
  assert.deepEqual(harness.press(ESC), ["claim-escape", "redraw"]);
  assert.match(harness.draw(), /^ Network/);
  assert.deepEqual(harness.press(ESC), ["claim-escape", "to origin"]);

  harness.open();
  harness.select("Edit address");
  harness.press(ENTER);
  harness.peer.release();
  harness.open();
  assert.match(harness.draw(), /^ Network/, "a hidden sidebar reopens no menu");
  harness.select("Add destination");
  harness.press(ENTER);
  assert.match(harness.draw(), /Name: Lab/);
  harness.take();
  harness.peer.dismissPane();
  assert.deepEqual(harness.take(), ["redraw", "to closed"]);
});

test("Network: a consent decision is sent while its dialog is current, and closes only that review", () => {
  const harness = new NetworkHarness({
    ...peerSnapshot(), consents: [pendingConsent("A"), pendingConsent("B", { requestedAt: NOW + 1 })],
  });
  harness.select("! peer-A");
  assert.deepEqual(harness.press(ENTER), ["to dialog"]);
  assert.deepEqual(harness.press(ENTER), ["redraw"], "nothing was drawn yet");
  const token = harness.write("consent");
  let current: boolean | undefined;
  harness.onEmit = () => { current = harness.peer.isFrameCurrent("consent", token, harness.scene); };
  assert.deepEqual(harness.press(ENTER), ["claim-held", "peer-consent", "to roster"]);
  assert.deepEqual(harness.actions, [{ type: "peer-consent", consentId: "A", decision: "deny", renderToken: token }]);
  assert.equal(current, true);
  assert.equal(harness.peer.openDialog, undefined);

  harness.open();
  harness.select("! peer-A");
  harness.press(ENTER);
  harness.write("consent");
  harness.onEmit = () => {
    harness.peer.release();
    harness.open();
    harness.select("! peer-B");
    harness.press(ENTER);
  };
  assert.deepEqual(harness.press(ENTER), [], "no transition follows the one the callback made");
  assert.equal(harness.surface, "dialog");
  assert.match(harness.draw(), /name: peer-B/, "the review the callback opened stays open");
});

test("Network: a repair needs its chosen, written, still offered assessment", () => {
  const offer = (generation: number): PeerUiSnapshot => ({
    ...peerSnapshot(), status: "unavailable", settings: null, storage: offeredRepair(generation),
  });
  const harness = new NetworkHarness(offer(4));
  harness.select("Repair Network storage permissions");
  assert.deepEqual(harness.press(ENTER), ["to dialog"]);
  harness.draw();
  assert.equal(harness.peer.captureRepair(harness.scene), undefined, "Cancel is never repair authority");
  assert.deepEqual(harness.press("y"), ["redraw"]);
  const token = harness.write("repair");
  harness.observe(offer(5));
  assert.equal(harness.peer.isFrameCurrent("repair", token, harness.scene), false);
  assert.match(harness.draw(), /Network storage changed; no repair was requested/);
  assert.deepEqual(harness.press(ENTER), ["redraw"]);
  harness.observe(offer(4));
  harness.draw();
  assert.deepEqual(harness.press(ENTER), ["redraw"], "the returned offer revives no receipt");
  assert.deepEqual(harness.press(ESC), ["claim-escape", "to pane"]);
  assert.match(harness.draw(), /Repair cancelled; nothing was changed/);

  harness.select("Repair Network storage permissions");
  harness.press(ENTER);
  harness.press("y");
  const written = harness.write("repair");
  assert.deepEqual(harness.press(ENTER), ["claim-held", "peer-storage-repair", "to pane"]);
  assert.deepEqual(harness.actions, [{ type: "peer-storage-repair", generation: 4, renderToken: written }]);
});

test("Network: removal and revocation confirm a frozen target only while the whole warning is drawn", () => {
  const harness = new NetworkHarness({
    ...peerSnapshot(peerHost("A")),
    trustedPeers: [
      { id: "T", label: "trusted-T", fingerprint: "SHA256:T", hasInboundGrant: true },
      { id: "U", label: "trusted-U", fingerprint: "SHA256:U", hasInboundGrant: false },
    ],
  });
  const before = harness.snapshot;
  harness.select("host-A");
  assert.deepEqual(harness.press("v"), ["redraw"], "a destination is no receiving permission");
  harness.draw();
  assert.deepEqual(harness.press("r"), ["to dialog"]);
  assert.deepEqual(harness.press("y"), [], "nothing was drawn yet");
  harness.draw();
  harness.peer.dialogUnshowable();
  assert.deepEqual(harness.press(ENTER), []);
  harness.draw();
  assert.equal(harness.peer.renderDialog(100, 4, harness.snapshot), undefined);
  assert.deepEqual(harness.press(ENTER), [], "a partial warning cannot be confirmed");
  harness.draw();
  harness.observe(peerSnapshot());
  let surface: string | undefined;
  harness.onEmit = () => { surface = harness.surface; };
  assert.deepEqual(harness.press("y"), ["to pane", "peer-remove"]);
  assert.equal(surface, "pane", "the pane is back before the request leaves");

  harness.observe(before);
  harness.select("trusted-U");
  assert.deepEqual(harness.press("v"), ["redraw"]);
  assert.match(harness.draw(), /No receiving grant is observed for this peer/);
  harness.select("trusted-T");
  harness.press("v");
  assert.deepEqual(harness.press("n"), ["to pane"], "cancelling needs no drawn warning");
  harness.select("trusted-T");
  harness.press("v");
  harness.draw();
  assert.deepEqual(harness.press(ENTER), ["to pane", "peer-revoke"]);
  assert.deepEqual(harness.actions, [{ type: "peer-remove", hostId: "A" }, { type: "peer-revoke", peerId: "T" }]);
});

test("Network: an opt-in toggles from the keyboard only as written, and by pointer only since the last reflow", () => {
  const relay = (allowHostRelay: boolean): PeerUiSnapshot => {
    const snapshot = peerSnapshot();
    return { ...snapshot, settings: { ...snapshot.settings!, allowHostRelay } };
  };
  const harness = new NetworkHarness(relay(false));
  harness.select("Allow host relay: off");
  assert.deepEqual(harness.press(ENTER), ["redraw"]);
  assert.match(harness.draw(), /is not yet displayed; review it before acting/);
  const token = harness.write("opt-in");
  harness.draw();
  assert.equal(harness.peer.captureOptIn(harness.scene)?.renderToken, token, "an identical repaint keeps its receipt");
  assert.deepEqual(harness.press(ENTER), ["peer-allow-host-relay", "redraw"]);
  harness.write("opt-in");
  harness.observe(relay(true));
  assert.deepEqual(harness.press(ENTER), ["redraw"], "a press never flips a state that was not shown");

  harness.draw();
  const at = (kind: string): { rows: PeerRowPointer; row: number } => {
    const { rows } = harness.peer.pointerMap;
    const entry = rows.drawn?.entries.find((candidate) => candidate.row.kind === kind);
    assert.ok(entry !== undefined);
    return { rows, row: entry.paneRow };
  };
  const old = at("toggle-allow-host-relay");
  harness.peer.revokeFrame("opt-in");
  harness.draw();
  harness.take();
  assert.equal(harness.peer.pressRowAt(old.rows, 2, old.row, 100, 50, harness.scene), false);
  assert.deepEqual(harness.take(), []);
  const fresh = at("toggle-allow-host-relay");
  assert.equal(fresh.row, old.row);
  assert.equal(harness.peer.pressRowAt(fresh.rows, 2, fresh.row, 99, 50, harness.scene), false, "another geometry");
  assert.equal(harness.peer.pressRowAt(fresh.rows, 2, fresh.row, 100, 50, harness.scene), true);
  assert.deepEqual(harness.actions, [
    { type: "peer-allow-host-relay", enabled: true }, { type: "peer-allow-host-relay", enabled: false },
  ]);
});

test("Network: a press beside an open confirmation cancels consent and repair, never a removal", () => {
  const harness = new NetworkHarness({
    ...peerSnapshot(peerHost("A")), consents: [pendingConsent("A")], storage: offeredRepair(1),
  });
  for (const [row, key, closes] of [
    ["! peer-A", ENTER, ["to roster"]],
    ["Repair Network storage", ENTER, ["to closed"]],
    ["host-A", "r", []],
  ] as const) {
    harness.open();
    harness.select(row);
    assert.deepEqual(harness.press(key), ["to dialog"]);
    assert.equal(harness.peer.dismissSideDialog(), closes.length > 0);
    assert.deepEqual(harness.take(), closes);
  }
  assert.equal(harness.peer.openDialog, "remove");
  assert.deepEqual(harness.actions, []);
});

// --- Network through the public Sidebar. -----------------------------------

test("Network actions arrive with the keyboard where the request leaves it", () => {
  const seen: { type: string; focus: string; consent: boolean }[] = [];
  const controller = new SidebarController({
    initialVisible: false,
    now: () => NOW,
    onAction: ({ type }) => {
      seen.push({ type, focus: controller.focus, consent: controller.peerConsentConfirmationActive });
    },
  });
  const text = (lines: readonly string[]): string => lines.map((line) => line.replace(ROW_TEXT, "")).join("\n");
  const choose = (row: string, key: string): void => {
    for (let step = 0; step < 40; step += 1) {
      if (text(controller.renderForm(100, 50).lines).split("\n").some((line) => line.startsWith(`> ${row}`))) {
        seen.length = 0;
        controller.handleInput(key);
        return;
      }
      controller.handleInput(DOWN);
    }
    assert.fail(`network row ${row} could not be selected`);
  };
  controller.setPeerUiSnapshot({ ...peerSnapshot(peerHost("A")), consents: [pendingConsent("A")] });
  controller.handleInput(TOGGLE);
  controller.openPeerMenu();

  choose("host-A", "r");
  assert.equal(controller.focus, "confirm");
  assert.match(text(controller.render(COLS, ROWS).lines), /Remove destination\?/);
  controller.handleInput("y");
  assert.deepEqual(seen, [{ type: "peer-remove", focus: "form", consent: false }]);

  choose("host-A", "x");
  assert.deepEqual(seen, [{ type: "peer-disconnect", focus: "form", consent: false }]);

  choose("! peer-A", ENTER);
  assert.equal(controller.peerConsentConfirmationActive, true);
  controller.renderForm(100, 50);
  const token = controller.capturePeerConsentPresentation()?.renderToken;
  assert.ok(token !== undefined && controller.settlePeerConsentRender(token));
  controller.handleInput(ENTER);
  assert.deepEqual(seen, [{ type: "peer-consent", focus: "confirm", consent: true }]);
  assert.equal(controller.focus, "sidebar");
  assert.equal(controller.isPeerConsentRenderCurrent(token), false);
});

test("Network modules reach the sidebar only through the interface they are given", () => {
  const sourceRoot = join(__dirname, "..", "..", "src", "session-host");
  for (const name of [
    "sidebar-peer-consent-review", "sidebar-peer-dialog", "sidebar-peer-drafts", "sidebar-peer-form-rules",
    "sidebar-peer-interaction", "sidebar-peer-repair-pane", "sidebar-peer-row-list", "sidebar-peer-rows",
  ]) {
    const path = join(sourceRoot, `${name}.ts`);
    assert.ok(existsSync(path), `${name} source must be readable`);
    const imports = [...readFileSync(path, "utf8").matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]!);
    for (const specifier of imports) {
      assert.ok(!specifier.startsWith("node:") && !["./sidebar", "./main", "./instances", "./terminal-surface"].includes(specifier),
        `${name} must not import ${specifier}`);
    }
  }
});
