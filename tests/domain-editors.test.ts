/**
 * Name edit ownership tests.
 *
 * The first part drives the Edit form's owner alone, through the capabilities the
 * Sidebar gives it: what opens, what a submitted name may send, what one request
 * may settle, and when a drawn remote form stops authorizing anything. The second
 * part checks the seam in the real Sidebar: where the keyboard is when an action
 * arrives, and what another pane, a synchronous reply, or a callback during the
 * open leaves behind.
 * Everything is an in-memory DTO: no file, process, network, clock, or platform
 * path is involved.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { SessionHostFieldRender, SessionHostTextField } from "../src/session-host/field-editor";
import type { NativeCodexNameEdit } from "../src/session-host/native-codex-name-edit";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import { MAX_NATIVE_DISPLAY_NAME_CHARS } from "../src/session-host/session-backend";
import {
  REMOTE_EDIT_CHANGED_NOTICE,
  REMOTE_EDIT_UNWRITTEN_NOTICE,
  SidebarController,
  type SidebarAction,
  type SidebarItem,
  type SidebarRemoteEntry,
} from "../src/session-host/sidebar";
import {
  NameEdit,
  type NameEditHost,
  type NameEditTransition,
  type SidebarNameEditAction,
} from "../src/session-host/sidebar-name-edit";

const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";
const TOGGLE = "\x1b[1;3D";
const COLS = 60;
const ROWS = 20;
const SGR = /\x1b\[[0-9;]*m/g;
const SELECTION = "11111111-1111-4111-8111-111111111111";
const OTHER_SELECTION = "22222222-2222-4222-8222-222222222222";
const NATIVE = { sessionId: "33333333-3333-4333-8333-333333333333", epoch: 4, name: "Old name" };
const CODEX_REFUSED = /Codex rename not sent; reopen Edit/;
const CODEX_UNCONFIRMED = /Codex rename unconfirmed\. Check/;

type PeerRow = NonNullable<PeerUiHost["roster"]["rows"]>[number];

function peerRow(id: string, overrides: Partial<PeerRow> = {}): PeerRow {
  return {
    id, label: `label ${id}`, workspace: `/ws/${id}`, lifecycle: "alive", hasLiveProcess: true, busy: false,
    pendingInput: false, inputSurface: false, activity: [], nativeSession: null, backgroundTasks: null,
    backgroundShells: null, activeTasks: null, activeShells: null, ...overrides,
  };
}

const PI_ROW = peerRow("pi", { nativeSession: NATIVE });
const CODEX_ROW = peerRow("codex", { backend: "codex", nativeNameSelection: SELECTION });
const CLAUDE_ROW = peerRow("claude", { backend: "claude" });

function peerHost(rows: readonly PeerRow[], overrides: Partial<PeerUiHost> = {}): PeerUiHost {
  return {
    id: "A", label: "Owner A", host: "10.0.0.5", port: 8443, state: "connected", fingerprint: "SHA256:A",
    message: null, reconnectSuppressed: false, previouslyConnected: true, renameSupported: true,
    nativeNameSupported: true, roster: { state: "current", rows, hostRunId: "run-1" }, ...overrides,
  };
}

function peerSnapshot(hosts: readonly PeerUiHost[], identityFingerprint = "SHA256:local"): PeerUiSnapshot {
  return {
    revision: 1,
    status: "ready",
    settings: {
      hostingEnabled: false, bindHost: "127.0.0.1", bindPort: 8443, autoReconnect: false, bellEnabled: true,
      viewerNativeInputEnabled: true, remoteHistoryDeleteEnabled: true,
    },
    identityFingerprint,
    listener: { state: "off", host: null, port: null, message: null },
    hosts,
    trustedPeers: [],
    consents: [],
    notice: null,
  };
}

function localItem(id: string, overrides: Partial<SidebarItem> = {}): SidebarItem {
  return {
    id, label: `label ${id}`, workspace: `/ws/${id}`, agentDir: "", lifecycle: "alive", hasLiveProcess: true,
    busy: false, pendingInput: false, inputSurface: false, activity: [], nativeSession: null, ...overrides,
  };
}

const LOCAL_TARGET = { id: "local", nativeSession: NATIVE, currentName: "Old name" };
const PI_TARGET = { hostId: "A", hostRunId: "run-1", rowId: "pi", nativeSession: NATIVE, currentName: "Old name" };
const CODEX_TARGET = {
  hostId: "A", hostRunId: "run-1", rowId: "codex", backend: "codex" as const,
  nativeNameSelection: SELECTION, currentName: "Codex title",
};

const newAdmission = (): NativeCodexNameEdit => Object.freeze({}) as NativeCodexNameEdit;
const plain = (lines: readonly string[]): string => lines.map((line) => line.replace(SGR, "").trimEnd()).join("\n");

/** One field of the form slot: its text and a three-row native-like frame. */
class Field {
  cursorVisible = true;
  constructor(public value: string) {}
  getValue(): string { return this.value; }
  render(cols: number): SessionHostFieldRender {
    const rule = "-".repeat(cols);
    return {
      lines: [rule, this.value.slice(0, cols).padEnd(cols), rule],
      cursor: { column: Math.min(this.value.length, cols - 1), row: 1, visible: this.cursorVisible },
      contentRow: 1,
    };
  }
}

/** The form slot, focus, roster, and peers the Sidebar would lend to its Edit form. */
class Slot implements NameEditHost {
  readonly log: string[] = [];
  readonly sent: SidebarNameEditAction[] = [];
  focus: "roster" | "form" | "main" = "roster";
  open = false;
  text: Field | undefined;
  errorText: string | undefined;
  notice: string | undefined;
  hosts: readonly PeerUiHost[] = [peerHost([PI_ROW, CODEX_ROW, CLAUDE_ROW])];
  remote: SidebarRemoteEntry | undefined;
  item: SidebarItem | undefined;
  /** False once: the slot cannot open its next field. */
  canOpenField = true;
  onEmit: (action: SidebarNameEditAction) => void = () => {};
  onFieldOpened: () => void = () => {};
  keybindings: NameEditHost["loadKeybindings"] = () => undefined;
  private generation = 0;
  private requests = 0;

  rosterFocused(): boolean { return this.focus === "roster"; }
  isOpen(): boolean { return this.open; }
  ownsInput(): boolean { return this.open && this.focus === "form"; }
  peers(): readonly PeerUiHost[] { return this.hosts; }
  highlightedItem(): SidebarItem | undefined { return this.item; }
  highlightedRemote(): SidebarRemoteEntry | undefined { return this.remote; }
  remoteRow(hostId: string, rowId: string): SidebarRemoteEntry | undefined {
    const host = this.hosts.find((candidate) => candidate.id === hostId);
    const row = host?.roster.rows?.find((candidate) => candidate.id === rowId);
    return host === undefined || row === undefined ? undefined : {
      hostId, hostLabel: host.label, hostRunId: host.roster.hostRunId ?? null,
      rosterState: host.roster.state === "current" ? "current" : "stale", row,
    };
  }
  highlightRemote(rowId: string): void { this.remote = this.remoteRow("A", rowId); }
  field(): Field | undefined { return this.text; }
  openField(text: string): void {
    this.log.push(`field ${JSON.stringify(text)}`);
    this.generation += 1;
    this.text = this.canOpenField ? new Field(text) : undefined;
    this.canOpenField = true;
    this.onFieldOpened();
  }
  fieldGeneration(): number { return this.generation; }
  captureField(_frame: SessionHostFieldRender, _prefix: string, width: number, top: number, rows: number): void {
    this.log.push(`caret ${width},${top}+${rows}`);
  }
  hints() { return { submit: "enter", cancel: "escape", clear: "ctrl+c", externalEditor: "ctrl+g" }; }
  fieldNotice(): string | undefined { return this.notice; }
  error(): string | undefined { return this.errorText; }
  setError(message: string | undefined): void { this.errorText = message; }
  loadKeybindings(): ReturnType<NameEditHost["loadKeybindings"]> { return this.keybindings(); }
  nextRequestId(): number { return ++this.requests; }
  transition(next: NameEditTransition): void {
    this.log.push(next.to === "form" ? `form${next.remote ? " remote" : ""}` : "roster");
    this.generation += 1;
    this.text = undefined;
    this.errorText = undefined;
    this.open = next.to === "form";
    this.focus = next.to;
  }
  emit(action: SidebarNameEditAction): void {
    this.log.push(action.type);
    this.sent.push(action);
    this.onEmit(action);
  }
  invalidate(): void { this.log.push("invalidate"); }
  paint(): string { return ""; }
  renderTooSmall(): { lines: string[] } { return { lines: ["too small"] }; }
}

class Edit {
  readonly slot = new Slot();
  readonly form = new NameEdit(this.slot);

  /** Type a complete replacement and press the native submit key. */
  submit(name: string): void {
    assert.ok(this.slot.text, "a field is open");
    this.slot.text.value = name;
    this.form.submit(name);
  }

  draw(cols = COLS, rows = ROWS): string { return plain(this.form.render(cols, rows).lines); }

  /** Draw the typed name and report that frame as actually written. */
  write(name: string, cols = COLS, rows = ROWS): number {
    assert.ok(this.slot.text, "a field is open");
    this.slot.text.value = name;
    this.draw(cols, rows);
    const token = this.form.captureFrame()?.renderToken;
    assert.ok(token !== undefined, "a complete remote form was drawn");
    assert.equal(this.form.settleFrame(token), true);
    return token;
  }

  openPi(): this {
    this.slot.highlightRemote("pi");
    assert.equal(this.form.openRemotePi(PI_TARGET), true);
    return this;
  }

  openCodex(): this {
    this.slot.highlightRemote("codex");
    assert.equal(this.form.openRemoteNative(CODEX_TARGET), true);
    return this;
  }

  openOwned(admission = newAdmission()): NativeCodexNameEdit {
    this.slot.item = localItem("own", { backend: "codex", label: "Own title" });
    assert.equal(this.form.openOwnedCodex("own", admission), true);
    return admission;
  }

  /** The canonical snapshot moves: the Sidebar stores it, then tells the form. */
  observe(next: PeerUiHost, identity?: string): void {
    const previous = peerSnapshot(this.slot.hosts, this.identity);
    this.slot.hosts = [next];
    this.identity = identity ?? this.identity;
    this.form.observePeers(previous, peerSnapshot(this.slot.hosts, this.identity));
  }
  private identity = "SHA256:local";
}

// --- Opening. --------------------------------------------------------------

test("Edit opens only from the focused roster and only on a target that is still exactly observed", () => {
  const refused = (name: string, open: (edit: Edit) => boolean): void => {
    const edit = new Edit();
    edit.slot.highlightRemote("codex");
    edit.slot.item = localItem("own", { backend: "codex" });
    assert.equal(open(edit), false, name);
    assert.deepEqual(edit.slot.log, [], `${name}: the slot is not touched`);
  };
  for (const focus of ["form", "main"] as const) {
    const from = (open: (edit: Edit) => boolean) => (edit: Edit) => { edit.slot.focus = focus; return open(edit); };
    refused(`local from ${focus}`, from((edit) => edit.form.openLocal(LOCAL_TARGET)));
    refused(`owned Codex from ${focus}`, from((edit) => edit.form.openOwnedCodex("own", newAdmission())));
    refused(`remote Pi from ${focus}`, from((edit) => edit.form.openRemotePi(PI_TARGET)));
    refused(`remote Codex from ${focus}`, from((edit) => edit.form.openRemoteNative(CODEX_TARGET)));
  }
  refused("local without a conversation epoch", (edit) =>
    edit.form.openLocal({ ...LOCAL_TARGET, nativeSession: { ...NATIVE, epoch: 0 } }));
  refused("owned Codex row that is not highlighted", (edit) => edit.form.openOwnedCodex("other", newAdmission()));
  refused("owned Codex row that became unavailable", (edit) => {
    edit.slot.item = localItem("own", { backend: "codex", unavailable: true });
    return edit.form.openOwnedCodex("own", newAdmission());
  });
  refused("remote Pi on a replaced run", (edit) => edit.form.openRemotePi({ ...PI_TARGET, hostRunId: "run-0" }));
  refused("remote Pi on a newer conversation", (edit) =>
    edit.form.openRemotePi({ ...PI_TARGET, nativeSession: { ...NATIVE, epoch: 5 } }));
  refused("remote Pi on a stale roster", (edit) => {
    edit.slot.hosts = [peerHost([PI_ROW], { roster: { state: "stale", rows: [PI_ROW], hostRunId: "run-1" } })];
    return edit.form.openRemotePi(PI_TARGET);
  });
  refused("remote Pi without rename support", (edit) => {
    edit.slot.hosts = [peerHost([PI_ROW], { renameSupported: false })];
    return edit.form.openRemotePi(PI_TARGET);
  });
  refused("remote Codex on another selection", (edit) =>
    edit.form.openRemoteNative({ ...CODEX_TARGET, nativeNameSelection: OTHER_SELECTION }));
  refused("remote Codex row that is not highlighted", (edit) => {
    edit.slot.highlightRemote("pi");
    return edit.form.openRemoteNative(CODEX_TARGET);
  });
});

test("an open takes the slot before its empty field, and a remote form asks for its own generation", () => {
  const local = new Edit();
  assert.equal(local.form.openLocal(LOCAL_TARGET), true);
  assert.deepEqual(local.slot.log, ["form", 'field ""']);
  assert.deepEqual(new Edit().openPi().slot.log, ["form remote", 'field ""']);
  assert.deepEqual(new Edit().openCodex().slot.log, ["form remote", 'field ""']);
});

test("an admission does not survive a field that cannot open, or a close while it opens", () => {
  for (const spoil of [
    (edit: Edit) => { edit.slot.canOpenField = false; },
    (edit: Edit) => {
      edit.slot.onFieldOpened = () => { edit.form.release(); edit.slot.text = undefined; edit.slot.open = false; };
    },
  ]) {
    const edit = new Edit();
    edit.slot.item = localItem("own", { backend: "codex" });
    spoil(edit);
    assert.equal(edit.form.openOwnedCodex("own", newAdmission()), false);
    edit.slot.onFieldOpened = () => {};
    edit.form.submit("Name");
    assert.deepEqual(edit.slot.sent, [], "nothing is left to send with");
    assert.equal(edit.form.saving, false);
  }
});

// --- Submitting a local name. ----------------------------------------------

test("an invalid name is refused with its text kept, without spending a request or the admission", () => {
  const edit = new Edit();
  const admission = edit.openOwned();
  const tooLong = "x".repeat(MAX_NATIVE_DISPLAY_NAME_CHARS + 1);
  for (const [name, error] of [
    ["", "New name is required"],
    ["   ", "New name must be valid and at most 1024 UTF-8 bytes"],
    ["a\x07b", "New name must be valid and at most 1024 UTF-8 bytes"],
    [tooLong, `Name must be one line of at most ${MAX_NATIVE_DISPLAY_NAME_CHARS} characters`],
  ] as const) {
    edit.submit(name);
    assert.equal(edit.slot.errorText, error);
    assert.equal(edit.slot.text?.value, name);
    assert.equal(edit.form.saving, false);
  }
  edit.submit("Valid");
  assert.deepEqual(edit.slot.sent, [{ type: "rename-owned-codex", requestId: 1, name: "Valid" }]);
  assert.equal(edit.slot.errorText, undefined, "a sent name clears the last refusal");
  assert.equal(edit.form.takeAdmission(1), admission);

  const pi = new Edit();
  pi.form.openLocal(LOCAL_TARGET);
  pi.submit(tooLong);
  assert.deepEqual(pi.slot.sent, [{
    type: "rename", requestId: 1, id: "local", expectedSessionId: NATIVE.sessionId, expectedSessionEpoch: 4, name: tooLong,
  }], "the Codex bound does not apply to a Pi conversation");
});

test("the frozen local target is a copy of what was observed at the open", () => {
  const edit = new Edit();
  const observed = { ...NATIVE };
  edit.form.openLocal({ ...LOCAL_TARGET, nativeSession: observed });
  observed.epoch = 9;
  edit.submit("New");
  const [sent] = edit.slot.sent;
  assert.ok(sent?.type === "rename");
  assert.equal(sent.expectedSessionEpoch, 4);
});

test("a reply inside the emit settles the request it answers", () => {
  const done = new Edit();
  done.form.openLocal(LOCAL_TARGET);
  done.slot.onEmit = (action) => {
    assert.equal(done.form.saving, true, "the request is recorded before it is announced");
    done.form.submit("Again");
    done.form.complete(action.requestId, "renamed");
  };
  done.submit("New");
  assert.deepEqual(done.slot.log, ["form", 'field ""', "rename", "roster"], "one send, then the slot closes");
  assert.equal(done.form.saving, false);

  const failed = new Edit();
  failed.form.openLocal(LOCAL_TARGET);
  failed.slot.onEmit = (action) => failed.form.fail(action.requestId, "Not now");
  failed.submit("New");
  assert.deepEqual(failed.slot.log, ["form", 'field ""', "rename", 'field "New"']);
  assert.match(failed.draw(), /! Not now/);
  failed.slot.onEmit = () => {};
  failed.submit("Newer");
  assert.deepEqual(failed.slot.sent.map((action) => action.requestId), [1, 2], "the kept text can be sent again");
});

test("only the outstanding request settles the form, and never after it was superseded", () => {
  const edit = new Edit();
  edit.form.openLocal(LOCAL_TARGET);
  edit.submit("First");
  edit.form.complete(2, "renamed");
  edit.form.fail(0, "Other");
  assert.equal(edit.form.saving, true);
  assert.match(edit.draw(), /Saving native name\.\.\./);

  edit.slot.focus = "roster";
  edit.form.openLocal({ ...LOCAL_TARGET, id: "second" });
  assert.equal(edit.form.saving, false, "a new form does not wait for the old request");
  edit.slot.log.length = 0;
  edit.form.complete(1, "renamed");
  edit.form.fail(1, "Late");
  assert.deepEqual(edit.slot.log, [], "the late reply neither closes nor refills the new form");
  assert.equal(edit.slot.errorText, undefined);

  edit.submit("Second");
  edit.slot.open = false; // another pane holds the slot
  edit.form.complete(2, "renamed");
  assert.deepEqual(edit.slot.log, ["rename"]);
  edit.form.release();
  edit.slot.open = true;
  edit.form.fail(2, "Late");
  edit.form.submit("Third");
  assert.deepEqual(edit.slot.log, ["rename"], "a released form has no target to send for");
});

test("a reported failure keeps the field's text, or the sent name when the field is gone", () => {
  for (const [status, text] of [
    ["stale-session", /Native conversation changed; reopen Edit/],
    ["timeout", /timed out; verify the session name/],
    ["anything-else", /Session name could not be changed/],
  ] as const) {
    const edit = new Edit();
    edit.form.openLocal(LOCAL_TARGET);
    edit.submit("Typed");
    edit.form.complete(1, status);
    assert.match(edit.draw(), text);
    assert.equal(edit.slot.text?.value, "Typed");
  }
  const edit = new Edit();
  edit.form.openLocal(LOCAL_TARGET);
  edit.submit("Sent");
  edit.slot.text = undefined;
  edit.form.fail(1, "No");
  assert.equal(edit.slot.field()?.value, "Sent");
});

// --- The owned Codex admission. --------------------------------------------

test("the admission is handed off once, to the exact pending request of a focused form", () => {
  const edit = new Edit();
  const admission = edit.openOwned();
  assert.equal(edit.form.takeAdmission(1), undefined, "nothing is pending");
  edit.slot.onEmit = (action) => {
    assert.equal(edit.form.takeAdmission(action.requestId + 1), undefined);
    edit.slot.focus = "main";
    assert.equal(edit.form.takeAdmission(action.requestId), undefined, "the form has lost the keyboard");
    edit.slot.focus = "form";
    assert.equal(edit.form.takeAdmission(action.requestId), admission);
    assert.equal(edit.form.takeAdmission(action.requestId), undefined);
  };
  edit.submit("Name");
  assert.equal(edit.slot.sent.length, 1);
});

test("a Codex outcome outlives later validation, and a spent admission never sends again", () => {
  for (const [result, text] of [["refused", CODEX_REFUSED], ["unconfirmed", CODEX_UNCONFIRMED]] as const) {
    const edit = new Edit();
    edit.openOwned();
    edit.submit("Name");
    edit.form.takeAdmission(1);
    assert.equal(edit.form.settleOwnedCodex(2, result), false);
    assert.equal(edit.form.settleOwnedCodex(1, result), true);
    assert.equal(edit.form.settleOwnedCodex(1, "renamed"), false, "one reply settles it");
    assert.equal(edit.slot.text?.value, "Name");
    edit.slot.errorText = "Unsafe terminal text was rejected";
    assert.match(edit.draw(), text);
    edit.submit("Retry");
    assert.equal(edit.slot.sent.length, 1);
    assert.equal(edit.slot.text?.value, "Retry");
    assert.match(edit.draw(), text, "the first outcome is not rewritten as a refusal");
  }
  const renamed = new Edit();
  renamed.openOwned();
  renamed.submit("Name");
  assert.equal(renamed.form.settleOwnedCodex(1, "renamed"), true);
  assert.equal(renamed.slot.log.at(-1), "roster");
});

test("a Codex row that leaves, or a teardown, spends the admission for good", () => {
  const own = localItem("own", { backend: "codex" });
  const edit = new Edit();
  edit.openOwned();
  edit.form.observeRows([own]);
  assert.doesNotMatch(edit.draw(), CODEX_REFUSED);
  edit.form.observeRows([{ ...own, unavailable: true }]);
  assert.match(edit.draw(), CODEX_REFUSED);
  edit.form.observeRows([own]);
  edit.submit("Name");
  assert.deepEqual(edit.slot.sent, [], "the returned row does not revive it");

  const torn = new Edit();
  torn.openOwned();
  torn.submit("Name");
  torn.form.discardAdmission();
  assert.equal(torn.form.takeAdmission(1), undefined);
});

// --- Submitting a remote name. ---------------------------------------------

test("a remote name is sent only from the written frame that showed it", () => {
  const edit = new Edit().openPi();
  const refused = (why: string, name: string): void => {
    edit.submit(name);
    assert.deepEqual(edit.slot.sent, [], why);
    assert.equal(edit.slot.errorText, REMOTE_EDIT_UNWRITTEN_NOTICE, why);
    assert.equal(edit.slot.text?.value, name, why);
  };
  refused("never drawn", "Name");
  edit.draw();
  refused("drawn but not written", "Name");
  edit.write("Name");
  refused("typed past the written frame", "Name!");
  edit.write("Name");
  edit.draw(COLS - 1);
  refused("redrawn at another width", "Name");
  edit.write("Name");
  edit.draw(COLS, 6);
  refused("covered by a pane too small to show it", "Name");
  edit.write("Name");
  edit.form.forgetFrame();
  refused("dismissed or covered", "Name");

  edit.write("Name");
  edit.slot.openField("Name");
  refused("drawn from a field that has since been replaced", "Name");

  const token = edit.write("Name");
  edit.draw();
  assert.equal(edit.form.captureFrame()?.renderToken, token, "an identical redraw keeps the earned receipt");
  const formGeneration = edit.slot.fieldGeneration();
  edit.submit("Name");
  assert.deepEqual(edit.slot.sent, [{
    type: "rename-remote", requestId: 1, formGeneration, renderToken: token, hostId: "A", hostRunId: "run-1", rowId: "pi",
    nativeSessionId: NATIVE.sessionId, nativeSessionEpoch: 4, name: "Name",
  }]);
});

test("the written frame names its own lane and only the current token earns a receipt", () => {
  const edit = new Edit().openCodex();
  const first = edit.write("One");
  const second = edit.write("Two");
  assert.ok(second > first);
  assert.equal(edit.form.settleFrame(first), false);
  assert.equal(edit.form.isFrameCurrent(first), false);
  assert.equal(edit.form.isFrameCurrent(second), true);
  const shown = edit.form.captureFrame();
  assert.deepEqual(shown, {
    kind: "codex", formGeneration: edit.slot.fieldGeneration(), renderToken: second, hostId: "A", hostRunId: "run-1",
    rowId: "codex", backend: "codex", nativeNameSelection: SELECTION, name: "Two", cols: COLS, rows: ROWS,
  });
  assert.ok(Object.isFrozen(shown));
  edit.submit("Two");
  const [sent] = edit.slot.sent;
  assert.ok(sent?.type === "rename-codex-remote");
  assert.equal(sent.nativeNameSelection, SELECTION);

  const local = new Edit();
  local.form.openLocal(LOCAL_TARGET);
  local.draw();
  assert.equal(local.form.captureFrame(), undefined, "a local form has no frame to prove");
});

test("a failed remote rename needs a newly written frame before it can be sent again", () => {
  const edit = new Edit().openPi();
  edit.write("Name");
  edit.submit("Name");
  edit.form.fail(1, "UNCERTAIN");
  assert.equal(edit.form.captureFrame(), undefined);
  edit.submit("Name");
  assert.equal(edit.slot.sent.length, 1);
  edit.write("Name");
  edit.submit("Name");
  assert.equal(edit.slot.sent.length, 2);
});

test("a remote form refuses a moved target and is never retargeted to another row", () => {
  const moves: readonly [string, (edit: Edit) => void][] = [
    ["another highlight", (edit) => edit.slot.highlightRemote("codex")],
    ["no highlight", (edit) => { edit.slot.remote = undefined; }],
    ["a disconnected owner", (edit) => edit.observe(peerHost([PI_ROW], { state: "disconnected" }))],
    ["a newer conversation", (edit) =>
      edit.observe(peerHost([peerRow("pi", { nativeSession: { ...NATIVE, epoch: 5 } })]))],
  ];
  for (const [name, move] of moves) {
    const edit = new Edit().openPi();
    edit.write("Name");
    move(edit);
    edit.submit("Name");
    assert.deepEqual(edit.slot.sent, [], name);
    assert.equal(edit.slot.errorText, REMOTE_EDIT_CHANGED_NOTICE, name);
  }
});

test("a Codex scope that moved and came back stays retired; a Pi form judges only the present", () => {
  const rows = [PI_ROW, CODEX_ROW];
  const moves: readonly [string, (edit: Edit) => void][] = [
    ["selection", (edit) => edit.observe(peerHost([PI_ROW, { ...CODEX_ROW, nativeNameSelection: OTHER_SELECTION }]))],
    ["connection", (edit) => edit.observe(peerHost(rows, { state: "disconnected" }))],
    ["owner key", (edit) => edit.observe(peerHost(rows, { fingerprint: "SHA256:B" }))],
    ["own identity", (edit) => edit.observe(peerHost(rows), "SHA256:new")],
  ];
  for (const [name, move] of moves) {
    const codex = new Edit().openCodex();
    codex.observe(peerHost(rows));
    codex.write("Name");
    move(codex);
    assert.equal(codex.form.captureFrame(), undefined, `${name}: the receipt ends with the observation`);
    codex.observe(peerHost(rows), "SHA256:local");
    codex.draw();
    assert.equal(codex.form.captureFrame(), undefined, `${name}: a redraw earns nothing`);
    codex.submit("Name");
    assert.deepEqual(codex.slot.sent, [], name);
    assert.equal(codex.slot.errorText, REMOTE_EDIT_CHANGED_NOTICE, name);

    const pi = new Edit().openPi();
    pi.write("Name");
    move(pi);
    pi.observe(peerHost(rows), "SHA256:local");
    pi.submit("Name");
    assert.equal(pi.slot.sent.length, 1, `${name}: the same Pi conversation is still the target`);
  }
});

test("the last-instant proof holds only for the exact pending submission", () => {
  const send = () => {
    const edit = new Edit().openPi();
    edit.write("Name");
    edit.submit("Name");
    const [action] = edit.slot.sent;
    assert.ok(action?.type === "rename-remote");
    return { edit, action };
  };
  const { edit, action } = send();
  assert.equal(edit.form.piRenameStillCurrent(action), true);
  for (const change of [
    { requestId: 2 }, { formGeneration: action.formGeneration + 1 }, { hostId: "B" }, { hostRunId: "run-2" },
    { rowId: "codex" }, { nativeSessionId: SELECTION }, { nativeSessionEpoch: 5 }, { name: "Other" },
  ]) assert.equal(edit.form.piRenameStillCurrent({ ...action, ...change }), false, JSON.stringify(change));
  edit.slot.text = new Field("Other");
  assert.equal(edit.form.piRenameStillCurrent({ ...action, name: "Other" }), false, "only the sent name is proved");
  edit.slot.text = new Field("Name");
  assert.equal(edit.form.codexRenameStillCurrent({ ...action, backend: "codex", nativeNameSelection: SELECTION }), false,
    "a Pi form proves nothing for the Codex lane");

  for (const [name, end] of [
    ["typed on", (sent: Edit) => { sent.slot.text = new Field("Name2"); }],
    ["lost the keyboard", (sent: Edit) => { sent.slot.focus = "main"; }],
    ["highlight moved", (sent: Edit) => sent.slot.highlightRemote("codex")],
    ["settled", (sent: Edit) => sent.form.fail(1, "No")],
    ["released", (sent: Edit) => sent.form.release()],
  ] as const) {
    const sent = send();
    end(sent.edit);
    assert.equal(sent.edit.form.piRenameStillCurrent(sent.action), false, name);
  }

  const codex = new Edit().openCodex();
  codex.write("Name");
  codex.submit("Name");
  const [codexAction] = codex.slot.sent;
  assert.ok(codexAction?.type === "rename-codex-remote");
  assert.equal(codex.form.codexRenameStillCurrent(codexAction), true);
  assert.equal(codex.form.codexRenameStillCurrent({ ...codexAction, nativeNameSelection: OTHER_SELECTION }), false);
  codex.observe(peerHost([CODEX_ROW], { state: "disconnected" }));
  codex.observe(peerHost([CODEX_ROW]));
  assert.equal(codex.form.codexRenameStillCurrent(codexAction), false, "a retired scope never proves a held send");
});

// --- Drawing. --------------------------------------------------------------

test("the form draws its owner, the current name, the draft, and one status above the key hints", () => {
  const edit = new Edit().openPi();
  edit.slot.text!.value = "Draft";
  edit.slot.errorText = "Problem";
  edit.slot.notice = "Keybindings unreadable";
  const { lines, cursor } = edit.form.render(COLS, 14);
  const rows = plain(lines).split("\n");
  assert.equal(rows.length, 14);
  assert.equal(rows[0], " Edit native session name - Owner A");
  assert.match(rows[1]!, /^ Current name \(display only; type a complete replacement\)/);
  assert.equal(rows[2], "Old name");
  assert.equal(rows[4], "> New name: Draft");
  assert.equal(rows[6], " ! Problem");
  assert.equal(rows[7], "! Keybindings unreadable");
  assert.match(rows.slice(8).join(" "), /enter save \| escape cancel \| ctrl\+c clear .*ctrl\+g external editor/);
  assert.deepEqual(cursor, { column: 17, row: 4 });
  assert.equal(edit.slot.log.at(-1), "caret 12,3+3", "the drawn field is the caret target");

  edit.slot.log.length = 0;
  edit.slot.text!.cursorVisible = false;
  assert.equal(edit.draw(), "too small");
  assert.deepEqual(edit.slot.log, [], "a form that was not drawn offers no caret target");
});

test("Claude Edit shows the name without a field, and closes on the configured cancel chord only", () => {
  const edit = new Edit();
  const bound: Record<string, string> = { "app.interrupt": "x", "app.clear": "c", "app.editor.external": "g" };
  edit.slot.keybindings = () => ({ matches: (data, action) => bound[action] === data || data === "both" });
  edit.slot.highlightRemote("claude");
  assert.equal(edit.form.openRemoteNative({
    hostId: "A", hostRunId: "run-1", rowId: "claude", backend: "claude", currentName: "  ",
  }), true);
  assert.deepEqual(edit.slot.log, ["form", "invalidate"], "no field is opened");
  const text = edit.draw();
  assert.match(text, /Edit native session name - Owner A/);
  assert.match(text, /\nClaude\n/, "an empty label falls back to the harness name");
  assert.match(text, /Use \/rename from within the session/);
  assert.equal(edit.form.captureFrame(), undefined);
  edit.form.submit("Name");
  assert.deepEqual(edit.slot.sent, []);
  assert.equal(edit.form.cancelsReadOnly("x"), true);
  assert.equal(edit.form.cancelsReadOnly("c"), false);
  assert.equal(edit.form.cancelsReadOnly("both"), false, "Clear and the external editor keep their precedence");
  edit.form.release();
  assert.equal(edit.form.cancelsReadOnly("x"), false);

  const unreadable = new Edit();
  unreadable.slot.keybindings = () => { throw new Error("unreadable"); };
  assert.equal(unreadable.form.openClaude("Title"), true);
  assert.equal(unreadable.form.cancelsReadOnly("x"), false);
});

// --- The seam in the Sidebar. ----------------------------------------------

/** A native-like field: Enter submits once, Escape cancels, everything else types. */
class TypedField extends Field {
  private done = false;
  constructor(text: string, private readonly submit: (value: string) => void, private readonly cancel: () => void) {
    super(text);
  }
  handleInput(data: string): void {
    if (this.done) return;
    if (data === ESC) return this.cancel();
    if (data !== ENTER) {
      this.value += data;
      return;
    }
    this.done = true;
    this.submit(this.value);
  }
  dispose(): void { this.done = true; }
}

class Workflow {
  readonly seen: { readonly action: SidebarAction; readonly focus: string }[] = [];
  onAction: (action: SidebarAction) => void = () => {};
  onInvalidate: () => void = () => {};
  readonly controller = new SidebarController({
    initialVisible: true,
    createTextField: ({ initialText, onSubmit, onCancel }) => ({
      field: new TypedField(
        initialText, (value) => onSubmit({ value, text: value, source: "typed" }), onCancel,
      ) as unknown as SessionHostTextField,
    }),
    onInvalidate: () => this.onInvalidate(),
    onAction: (action) => {
      this.seen.push({ action, focus: this.controller.focus });
      this.onAction(action);
    },
  });

  constructor() {
    this.controller.updateItems([
      localItem("local", { nativeSession: NATIVE }), localItem("own", { backend: "codex", label: "Own title" }),
    ]);
    this.controller.setPeerUiSnapshot(peerSnapshot([peerHost([PI_ROW])]));
  }

  send(...keys: readonly string[]): void { for (const key of keys) this.controller.handleInput(key); }
  draw(): string { return plain(this.controller.render(COLS, 30).lines); }

  edit(): void {
    this.controller.select("local");
    assert.equal(this.controller.openEdit(LOCAL_TARGET), true);
  }

  /** The last rename sent, with the focus its handler saw. */
  renameSeen(): { readonly requestId: number; readonly focus: string } {
    const last = this.seen.filter(({ action }) => action.type.startsWith("rename")).at(-1);
    assert.ok(last !== undefined && "requestId" in last.action && typeof last.action.requestId === "number");
    return { requestId: last.action.requestId, focus: last.focus };
  }
}

test("a rename is announced from the form, and a synchronous reply returns the keyboard to the roster", () => {
  const flow = new Workflow();
  flow.edit();
  flow.onAction = (action) => {
    if (action.type === "rename") flow.controller.completeRename(action.requestId, "renamed");
  };
  flow.send("N", ENTER);
  assert.equal(flow.renameSeen().focus, "form");
  assert.equal(flow.controller.focus, "sidebar");
  assert.doesNotMatch(flow.draw(), /Edit native session name/);
});

test("every way out of a pending rename leaves its late reply nothing to act on", () => {
  const exits: readonly [string, (flow: Workflow) => void, string][] = [
    ["Escape", (flow) => flow.send(ESC), "sidebar"],
    ["the toggle", (flow) => flow.send(TOGGLE), "main"],
    ["the network pane", (flow) => flow.controller.openPeerMenu(), "form"],
  ];
  for (const [name, leave, focus] of exits) {
    const flow = new Workflow();
    flow.edit();
    flow.send("N", ENTER);
    const { requestId } = flow.renameSeen();
    flow.send("ignored", ENTER);
    assert.equal(flow.renameSeen().requestId, requestId, `${name}: a pending form takes no second submit`);
    leave(flow);
    assert.equal(flow.controller.focus, focus, name);
    const drawn = flow.draw();
    flow.controller.failRename(requestId, "Late failure");
    flow.controller.completeRename(requestId, "renamed");
    assert.equal(flow.controller.focus, focus, `${name}: the late reply moves nothing`);
    assert.equal(flow.draw(), drawn, `${name}: the late reply shows nothing`);
  }
});

test("a pane opened by the redraw request of an opening form wins, and the admission is dropped", () => {
  const flow = new Workflow();
  flow.controller.select("own");
  let armed = true;
  flow.onInvalidate = () => {
    if (!armed || flow.controller.focus !== "form") return;
    armed = false;
    flow.controller.openPeerMenu();
  };
  assert.equal(flow.controller.openOwnedCodexEdit("own", newAdmission()), false);
  assert.equal(armed, false, "the form asked for its redraw while it was open");
  assert.doesNotMatch(flow.draw(), /Edit native session name/);
  assert.equal(flow.controller.takeOwnedCodexNameAdmission(1), undefined);
});

test("a reentrant field render cannot certify the previous draft for a replacement target", () => {
  const edit = new Edit().openCodex();
  const original = edit.write("N");
  edit.submit("N");
  const sent = edit.slot.sent[0];
  assert.ok(sent?.type === "rename-codex-remote");
  const field = edit.slot.text!;
  const render = field.render.bind(field);
  field.render = (cols) => {
    const frame = render(cols);
    edit.form.complete(sent.requestId, "renamed");
    edit.openPi();
    return frame;
  };
  edit.draw();
  assert.equal(edit.slot.text?.value, "");
  assert.equal(edit.form.settleFrame(original), false);
  const stale = edit.form.captureFrame();
  if (stale) edit.form.settleFrame(stale.renderToken);
  edit.submit("N");
  assert.equal(edit.slot.sent.length, 1, "the replacement name was never drawn");
  assert.equal(stale, undefined);
});

test("the Sidebar retires a remote form's receipt when another pane is drawn over it", () => {
  const flow = new Workflow();
  // Walk onto the paired host's card, which is the one that answers E with its own intent.
  for (let step = 0; step < 8 && flow.seen.at(-1)?.action.type !== "edit-remote"; step += 1) {
    flow.send(DOWN);
    flow.draw();
    flow.send("e");
  }
  assert.equal(flow.controller.openRemoteEdit(PI_TARGET), true);
  flow.send("N");
  flow.draw();
  const shown = flow.controller.captureEditFormPresentation();
  assert.ok(shown?.kind === "pi");
  assert.equal(shown.name, "N");
  assert.equal(flow.controller.settleEditFormRender(shown.renderToken), true);
  flow.send(ENTER);
  const sent = flow.seen.at(-1)?.action;
  assert.ok(sent?.type === "rename-remote");
  assert.equal(sent.renderToken, shown.renderToken);
  assert.equal(flow.controller.renameOnPeerStillCurrent(sent), true);

  flow.controller.openPeerMenu();
  assert.equal(flow.controller.renameOnPeerStillCurrent(sent), false);
  flow.draw();
  assert.equal(flow.controller.captureEditFormPresentation(), undefined);
  assert.equal(flow.controller.isEditFormRenderCurrent(shown.renderToken), false);
});
