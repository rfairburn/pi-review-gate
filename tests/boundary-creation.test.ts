/**
 * New session form ownership tests.
 *
 * The first part drives the New form's owner alone, through the capabilities the
 * Sidebar lends it: what an open resets, what selecting may and may not do, which
 * drawn and written form authorizes a request, and what one request may settle. The
 * second part checks the seams in the real Sidebar: another pane taking the form
 * slot, a reply delivered inside the emit, and who keeps an open paste.
 * Everything is an in-memory DTO: no file, process, network, clock, or platform path
 * is involved. Workspace paths are opaque text.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { SessionHostFieldRender, SessionHostTextField } from "../src/session-host/field-editor";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import { SidebarController, type SidebarAction } from "../src/session-host/sidebar";
import type { SidebarNativeCliTarget } from "../src/session-host/sidebar-dto-fields";
import type { SidebarFieldFactoryOptions, SidebarFieldFactoryResult } from "../src/session-host/sidebar-form-field";
import {
  CLONE_WORKSPACE_INVALID_NOTICE,
  CREATE_ON_PEER_NO_RUN_NOTICE,
  CREATE_ON_PEER_OTHER_RUN_NOTICE,
  CREATE_ON_PEER_TARGET_CHANGED_NOTICE,
  CREATE_ON_PEER_UNCERTAIN_NOTICE,
  CREATE_ON_PEER_UNWRITTEN_NOTICE,
  NewSessionForm,
  cloneWorkspaceUnsupportedNotice,
  createWorkspaceUnsupportedNotice,
  type NewSessionFormHost,
  type NewSessionFormOptions,
  type NewSessionTransition,
  type RemoteCreateSubmission,
  type SidebarNewSessionAction,
} from "../src/session-host/sidebar-new-session";

const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const TOGGLE = "\x1b[1;3D";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const HELD_ENTER = "\x1b[13;1:2u";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const COLS = 80;
const ROWS = 24;
const SGR = /\x1b\[[0-9;]*m/g;
const PATH = "/srv/repo";
const URL = "https://example.com/team/repo.git";
const CLAUDE: SidebarNativeCliTarget = { id: "claude", backend: "claude", label: "Claude here" };
const CODEX: SidebarNativeCliTarget = { id: "codex", backend: "codex", label: "Codex here" };
const OWNER_CLAUDE = { supported: true as const, targets: [{ id: "claude", backend: "claude" as const, label: "Claude there" }] };

type Create = Exclude<SidebarNewSessionAction, { type: "new-form-native-refresh" }>;

function peerHost(overrides: Partial<PeerUiHost> = {}): PeerUiHost {
  return {
    id: "A", label: "Owner A", host: "10.0.0.5", port: 8443, state: "connected", fingerprint: "SHA256:A",
    message: null, reconnectSuppressed: false, previouslyConnected: true, createSupported: true,
    createWorkspaceSupported: true, cloneWorkspaceSupported: true, nativeCli: OWNER_CLAUDE,
    roster: { state: "current", rows: [], hostRunId: "run-1" }, ...overrides,
  };
}

function peerSnapshot(hosts: readonly PeerUiHost[], identityFingerprint = "SHA256:local"): PeerUiSnapshot {
  return {
    revision: 1, status: "ready", settings: null, identityFingerprint,
    listener: { state: "off", host: null, port: null, message: null },
    hosts, trustedPeers: [], consents: [], notice: null,
  };
}

/** One native-like field: its text, a three-row frame, and what happened to it. */
class Field {
  disposed = false;
  clicks = 0;
  showingCompletions = false;
  completionsCancelled = 0;
  private drawn: string | undefined;
  constructor(public value: string, private readonly onCancel: () => void = () => {}) {}
  getValue(): string { return this.value; }
  handleInput(data: string): void {
    if (data === ESC) return this.onCancel();
    this.value += data.replace(PASTE_START, "").replace(PASTE_END, "");
    this.drawn = undefined;
  }
  isShowingAutocomplete(): boolean { return this.showingCompletions; }
  cancelCompletion(): void { this.completionsCancelled += 1; }
  render(cols: number): SessionHostFieldRender {
    const rule = "─".repeat(cols);
    this.drawn = `${cols}:${this.value}`;
    return {
      lines: [rule, this.value.slice(0, cols).padEnd(cols), rule],
      cursor: { column: Math.min(this.value.length, cols - 1), row: 1, visible: true },
      contentRow: 1,
    };
  }
  mouseFrameKey(): string | undefined { return this.drawn; }
  handleMouse(): { handled: boolean } { this.clicks += 1; return { handled: true }; }
  dispose(): void { this.disposed = true; }
}

const asNative = (field: Field): SessionHostTextField => field as unknown as SessionHostTextField;

/** The form slot, focus, paste framing, and peers the Sidebar would lend to its New form. */
class Slot implements NewSessionFormHost {
  readonly log: string[] = [];
  readonly sent: SidebarNewSessionAction[] = [];
  focus: "form" | "elsewhere" = "elsewhere";
  open = false;
  text: Field | undefined;
  kind: "path" | "plain" | undefined;
  errorText: string | undefined;
  hosts: readonly PeerUiHost[] = [peerHost()];
  paste: "idle" | "prefix" | "open" = "idle";
  claimed: ((data: string) => boolean) | undefined;
  onEmit: (action: SidebarNewSessionAction) => void = () => {};
  private generation = 0;
  private requests = 0;

  isOpen(): boolean { return this.open; }
  ownsInput(): boolean { return this.open && this.focus === "form"; }
  peers(): readonly PeerUiHost[] { return this.hosts; }
  field(): SessionHostTextField | undefined { return this.text === undefined ? undefined : asNative(this.text); }
  fieldKind: () => "path" | "plain" = () => "path";
  openField(text: string, kind = this.fieldKind()): void {
    this.log.push(`field ${kind} ${JSON.stringify(text)}`);
    this.generation += 1;
    this.kind = kind;
    this.text = new Field(text);
  }
  disposeField(): void {
    this.generation += 1;
    this.text = undefined;
  }
  fieldGeneration(): number { return this.generation; }
  submits(data: string): boolean { return data === ENTER; }
  hints() { return { submit: "enter", cancel: "escape", complete: "tab" }; }
  fieldNotice(): string | undefined { return undefined; }
  error(): string | undefined { return this.errorText; }
  setError(message: string | undefined): void { this.errorText = message; }
  pasteState(): "idle" | "prefix" | "open" { return this.paste; }
  dropPastePrefix(): void { this.log.push("drop prefix"); }
  claimEscape(): void { this.log.push("claim escape"); }
  claimSubmit(matches: ((data: string) => boolean) | undefined): void {
    this.log.push("claim submit");
    this.claimed = matches;
  }
  cancel(): void { this.log.push("cancel"); }
  nextRequestId(): number { return ++this.requests; }
  transition(next: NewSessionTransition): void {
    this.log.push(next.to);
    this.generation += 1;
    this.text = undefined;
    this.errorText = undefined;
    this.open = next.to === "form";
    this.focus = this.open ? "form" : "elsewhere";
  }
  emit(action: SidebarNewSessionAction): void {
    this.log.push(action.type);
    this.sent.push(action);
    this.onEmit(action);
  }
  invalidate(): void {}
  paint(): string { return ""; }
  renderTooSmall(): { lines: string[] } { return { lines: ["too small"] }; }
}

/** One open New form on a fake slot, driven by its own keys and presses. */
class New {
  readonly slot = new Slot();
  readonly form: NewSessionForm;
  /** Every Git field ever opened, newest pair last. */
  readonly git: { readonly purpose: string; readonly field: Field }[] = [];
  private identity = "SHA256:local";

  constructor(options: NewSessionFormOptions = {}, hosts?: readonly PeerUiHost[]) {
    if (hosts !== undefined) this.slot.hosts = hosts;
    this.form = new NewSessionForm(this.slot, {
      initialWorkspace: PATH,
      cloneWorkspaceSupported: true,
      createTextField: ({ purpose, initialText }) => {
        const field = new Field(initialText);
        this.git.push({ purpose: purpose ?? "none", field });
        return { field: asNative(field) };
      },
      ...options,
    });
    this.slot.fieldKind = () => this.form.workspaceFieldKind;
    this.form.open();
  }

  lines(cols = COLS, rows = ROWS): string[] {
    return this.form.render(cols, rows).lines.map((line) => line.replace(SGR, "").trimEnd());
  }
  row(label: string): string { return this.lines().find((line) => `${line.slice(2)} `.startsWith(`${label} `)) ?? ""; }
  shown(label: string): string { return /\[ (.*?)\s*\]$/u.exec(this.row(label))?.[1] ?? ""; }
  focused(): string {
    const marked = this.lines().filter((line) => line.startsWith("> "));
    assert.equal(marked.length, 1, `one control has the keyboard: ${JSON.stringify(marked)}`);
    return marked[0]!.includes("[ Create session ]") ? "Create" : marked[0]!.slice(2).split(" ")[0]!;
  }
  keys(...keys: string[]): this {
    for (const key of keys) if (!this.form.handleKey(key)) this.slot.text?.handleInput(key);
    return this;
  }
  to(label: string): this {
    for (let step = 0; step < 8 && this.focused() !== label; step += 1) this.keys(SHIFT_TAB);
    assert.equal(this.focused(), label);
    return this;
  }
  /** Cycle one selector with the keyboard until it shows a value starting with `value`. */
  choose(label: "Host" | "Provider" | "Workspace", value: string): this {
    this.to(label);
    for (let step = 0; step < 4 && !this.shown(label).startsWith(value); step += 1) this.keys(RIGHT);
    assert.ok(this.shown(label).startsWith(value), this.lines().join("\n"));
    return this;
  }
  clone(url: string, branch = ""): this {
    this.choose("Workspace", "Clone Git repository");
    this.field("cloneUrl").value = url;
    this.field("cloneBranch").value = branch;
    return this;
  }
  field(purpose: "cloneUrl" | "cloneBranch"): Field {
    const found = this.git.filter((item) => item.purpose === purpose).at(-1)?.field;
    assert.ok(found, `${purpose} is open`);
    return found;
  }
  /** Draw the form and report that exact frame as written. */
  write(cols = COLS, rows = ROWS): number {
    this.lines(cols, rows);
    const token = this.form.captureFrame()?.renderToken;
    assert.ok(token !== undefined, "this form has a frame to write");
    assert.equal(this.form.settleFrame(token), true);
    return token;
  }
  creates(): Create[] {
    return this.slot.sent.filter((action): action is Create => action.type !== "new-form-native-refresh");
  }
  /** Press Create session, and require that exactly `count` more requests were sent. */
  create(count = 1): Create | undefined {
    const before = this.creates().length;
    this.to("Create").keys(ENTER);
    assert.equal(this.creates().length - before, count, this.slot.errorText);
    return this.creates().at(-1);
  }
  refused(notice: string, name = notice): void {
    this.create(0);
    assert.equal(this.slot.errorText, notice, name);
  }
  /** The canonical snapshot moves: the Sidebar stores it, then tells the form. */
  observe(next: PeerUiHost | undefined, identity = this.identity): this {
    const previous = peerSnapshot(this.slot.hosts, this.identity);
    this.slot.hosts = next === undefined ? [] : [next];
    this.identity = identity;
    this.form.observePeers(previous, peerSnapshot(this.slot.hosts, identity));
    return this;
  }
  /** One press on the drawn value of a control, as the last render placed it. */
  press(control: "host" | "provider" | "mode" | "create", cols = COLS, rows = ROWS): boolean {
    const shown = this.form.pointerMap;
    const target = shown[control];
    assert.ok(target, `${control} is drawn`);
    return this.form.pressAt(shown, target.valueStart, target.row, cols, rows);
  }
}

const remoteNew = (options: NewSessionFormOptions = {}, host = peerHost()): New =>
  new New(options, [host]).choose("Host", "Owner A");

// --- Opening and the draft. ---

test("every open starts on Local, Pi, and an existing directory, and only the typed path survives", () => {
  const form = new New({ nativeCliTargets: [CLAUDE] });
  form.slot.text!.value = "/typed";
  form.choose("Host", "Owner A").choose("Provider", "Claude there").clone(URL, "main");
  const git = [form.field("cloneUrl"), form.field("cloneBranch")];
  form.form.abandon();
  assert.ok(git.every((field) => field.disposed), "leaving the form disposes its Git fields");

  form.slot.log.length = 0;
  form.form.open();
  assert.deepEqual(form.slot.log, ["form", 'field path "/typed"'], "the slot moves before its field opens");
  assert.deepEqual(["Host", "Provider", "Workspace"].map((label) => form.shown(label)),
    ["Local", "Pi", "Use existing directory"]);
  assert.equal(form.focused(), "Path");

  form.choose("Workspace", "Clone Git repository");
  assert.deepEqual([form.field("cloneUrl").value, form.field("cloneBranch").value], ["", ""], "no Git draft is remembered");
});

test("leaving Clone and returning keeps both Git drafts; a new form forgets them and the choice", () => {
  const form = new New().clone(URL, "main");
  form.choose("Workspace", "Use existing directory");
  assert.ok(form.git.every(({ field }) => field.disposed));
  form.choose("Workspace", "Clone Git repository");
  assert.deepEqual([form.field("cloneUrl").value, form.field("cloneBranch").value], [URL, "main"]);
  form.choose("Workspace", "Use existing directory").choose("Workspace", "Clone Git repository");
  form.form.open();
  assert.equal(form.shown("Workspace"), "Use existing directory", "an open over an open form starts over too");
  form.choose("Workspace", "Clone Git repository");
  assert.deepEqual([form.field("cloneUrl").value, form.field("cloneBranch").value], ["", ""]);
});

test("choosing the Host that is already chosen changes nothing", () => {
  const form = new New({ freshNativeTargets: true }).to("Host").keys(ENTER);
  const field = form.slot.text;
  form.slot.log.length = 0;
  assert.equal(form.form.handleHostPickerKey(ENTER), true);
  assert.equal(form.shown("Host"), "Local");
  assert.equal(form.slot.text, field);
  assert.deepEqual(form.slot.log, [], "no new field and no second native check");
});

test("a Host change keeps every draft and choice, and only the field kind follows the Host", () => {
  const form = new New().clone(URL, "main");
  form.slot.text!.value = "/typed";
  form.choose("Host", "Owner A");
  assert.equal(form.slot.kind, "plain", "a remote path is never completed on this machine");
  assert.equal(form.slot.text!.value, "/typed");
  assert.equal(form.shown("Workspace"), "Clone Git repository");
  assert.deepEqual([form.field("cloneUrl").value, form.field("cloneBranch").value], [URL, "main"]);
  form.choose("Host", "Local");
  assert.equal(form.slot.kind, "path");
  assert.equal(form.slot.text!.value, "/typed");
});

test("a Workspace choice the new Host cannot do stays visible, refuses, and can be cleared", () => {
  for (const [value, notice] of [
    ["Create directory", createWorkspaceUnsupportedNotice("Owner A")],
    ["Clone Git repository", cloneWorkspaceUnsupportedNotice("Owner A")],
  ] as const) {
    const form = new New({}, [peerHost({ createWorkspaceSupported: false })]).choose("Workspace", value);
    form.choose("Host", "Owner A");
    assert.equal(form.slot.errorText, notice);
    assert.equal(form.shown("Workspace"), `${value} (unsupported here)`);
    form.write();
    form.refused(notice);
    form.to("Workspace").keys(DOWN);
    assert.equal(form.slot.errorText, undefined, "clearing the choice clears what was said about it");
    form.write();
    assert.equal(form.create()!.createWorkspace, undefined);
  }
});

// --- Selecting never submits. ---

test("no selection by key, press, or Host list ever creates", () => {
  const form = new New({ nativeCliTargets: [CLAUDE, CODEX], freshNativeTargets: true });
  const refresh = form.slot.sent.at(-1);
  assert.ok(refresh?.type === "new-form-native-refresh");
  assert.equal(form.form.settleNativeRefresh(refresh.refreshId, { kind: "local", targets: [CLAUDE, CODEX] }), true);

  for (const label of ["Workspace", "Provider", "Host"] as const) form.to(label).keys(RIGHT, DOWN, RIGHT);
  form.choose("Host", "Local").to("Host").keys(ENTER);
  assert.equal(form.lines()[0]!.startsWith(" Choose host "), true);
  assert.equal(form.form.handleHostPickerKey(DOWN), true);
  assert.equal(form.form.handleHostPickerKey(ENTER), true);
  assert.equal(form.shown("Host"), "Owner A");
  assert.equal(form.form.handleHostPickerKey(ENTER), false, "a closed list takes no keys");
  assert.equal(form.press("mode"), true);
  form.lines();
  assert.equal(form.press("host"), true, "the drawn Host opens the list");
  assert.deepEqual(form.creates(), []);
});

test("Enter in a text field moves on once; held, completing, or unseen it goes nowhere new", () => {
  const form = new New();
  form.lines();
  form.slot.text!.showingCompletions = true;
  assert.equal(form.form.handleKey(ENTER), false, "an open completion list takes the key");
  form.slot.text!.showingCompletions = false;
  form.keys(ENTER);
  assert.equal(form.focused(), "Create");
  assert.equal(form.slot.text!.completionsCancelled, 1, "a late completion cannot rewrite a path the operator left");
  form.keys(HELD_ENTER);
  assert.deepEqual(form.creates(), [], "the Enter that moved here may still be held");
  form.keys(ENTER);
  assert.equal(form.creates().length, 1);
});

// --- What one request says. ---

test("an ordinary Local request carries the path alone and needs no written frame", () => {
  assert.deepEqual(new New().create(), { type: "create", requestId: 1, workspace: PATH });
  assert.deepEqual(new New({ nativeCliTargets: [CLAUDE] }).choose("Provider", "Claude here").create(),
    { type: "create", requestId: 1, workspace: PATH, backend: "claude", nativeCliTarget: "claude" });
});

test("a request names exactly the written Host, run, provider, and creation intent", () => {
  const receipt = (form: New) => {
    const { formGeneration, renderToken } = form.form.captureFrame()!;
    return { formGeneration, renderToken };
  };
  const remote = { requestId: 1, hostId: "A", hostRunId: "run-1", workspace: PATH };
  const cases: readonly [string, New, object][] = [
    ["remote Pi", remoteNew(), { type: "create-on-peer", ...remote }],
    ["remote native", remoteNew().choose("Provider", "Claude there"),
      { type: "create-native-on-peer", ...remote, backend: "claude", targetId: "claude" }],
    ["remote directory", remoteNew().choose("Workspace", "Create directory"),
      { type: "create-on-peer", ...remote, createWorkspace: true }],
    ["remote clone of a branch", remoteNew().clone(URL, "main"),
      { type: "create-on-peer", ...remote, createWorkspace: { clone: { url: URL, branch: "main" } } }],
    ["Local directory", new New().choose("Workspace", "Create directory"),
      { type: "create", requestId: 1, workspace: PATH, createWorkspace: true }],
    ["Local clone of the default branch", new New().clone(URL),
      { type: "create", requestId: 1, workspace: PATH, createWorkspace: { clone: { url: URL } } }],
  ];
  for (const [name, form, expected] of cases) {
    form.write();
    const written = receipt(form);
    assert.deepEqual(form.create(), { ...expected, ...written }, name);
  }
});

test("an incomplete or malformed draft is refused, kept, and never echoed", () => {
  const empty = new New();
  empty.slot.text!.value = "";
  empty.refused("Workspace is required");
  assert.equal(empty.focused(), "Path");

  const unsafe = new New();
  unsafe.slot.text!.value = "/srv/\x07repo";
  unsafe.create(0);
  assert.match(unsafe.slot.errorText!, /unsafe text/);

  for (const [url, branch] of [["", ""], ["file:///etc", ""], [URL, "a..b"], [` ${URL}`, ""]] as const) {
    const form = new New().clone(url, branch);
    form.write();
    form.refused(CLONE_WORKSPACE_INVALID_NOTICE);
    assert.deepEqual([form.field("cloneUrl").value, form.field("cloneBranch").value], [url, branch]);
    assert.equal(form.shown("Workspace"), "Clone Git repository", "the intent is never downgraded");
  }
});

test("a destination that is gone, or whose run was never observed, is refused and never replaced", () => {
  const unobserved = remoteNew({}, peerHost({ roster: { state: "current", rows: [], hostRunId: null } }));
  unobserved.write();
  unobserved.refused(CREATE_ON_PEER_NO_RUN_NOTICE);

  for (const next of [undefined, peerHost({ state: "disconnected" })]) {
    const form = remoteNew().observe(next);
    assert.equal(form.shown("Host"), "Owner A", "it stays the operator's choice");
    form.write();
    form.refused(CREATE_ON_PEER_TARGET_CHANGED_NOTICE);
  }
});

// --- The written frame. ---

test("only the written frame that shows the current choices authorizes a remote request", () => {
  const unwritten = remoteNew();
  unwritten.lines();
  unwritten.refused(CREATE_ON_PEER_UNWRITTEN_NOTICE);

  const changes: readonly [string, (form: New) => void][] = [
    ["path", (form) => { form.slot.text!.value = "/other"; }],
    ["provider", (form) => { form.choose("Provider", "Claude there"); }],
    ["creation", (form) => { form.choose("Workspace", "Create directory"); }],
    ["Host and back", (form) => { form.choose("Host", "Local").choose("Host", "Owner A"); }],
    ["size", (form) => { form.lines(COLS - 1, ROWS); }],
    ["a form too small to show", (form) => { form.lines(COLS, 3); }],
    ["a covering pane", (form) => { form.form.forgetFrame(); }],
  ];
  for (const [name, change] of changes) {
    const form = remoteNew();
    form.write();
    change(form);
    form.refused(CREATE_ON_PEER_UNWRITTEN_NOTICE, name);
    form.write();
    form.create();
  }
});

test("a path that changes after the written frame is never sent, even before the next redraw", () => {
  const form = remoteNew().to("Create");
  form.write();
  form.slot.text!.value = "/other";
  form.keys(ENTER);
  assert.deepEqual(form.creates(), []);
  assert.equal(form.slot.errorText, CREATE_ON_PEER_UNWRITTEN_NOTICE);
  assert.equal(form.slot.text!.value, "/other");
});

test("an identical redraw keeps its receipt, and a retired token settles nothing", () => {
  const form = remoteNew();
  const token = form.write();
  form.lines();
  assert.equal(form.form.isFrameCurrent(token), true);
  form.slot.text!.value = "/other";
  form.lines();
  assert.equal(form.form.isFrameCurrent(token), false);
  assert.equal(form.form.settleFrame(token), false);
  form.refused(CREATE_ON_PEER_UNWRITTEN_NOTICE);
});

test("a fact that moves and returns never revives a frame written before it moved", () => {
  const moves: readonly [string, PeerUiHost, string?][] = [
    ["run", peerHost({ roster: { state: "current", rows: [], hostRunId: "run-2" } })],
    ["connection", peerHost({ state: "retrying" })],
    ["host key", peerHost({ fingerprint: "SHA256:B" })],
    ["directory support", peerHost({ createWorkspaceSupported: false })],
    ["clone support", peerHost({ cloneWorkspaceSupported: false })],
    ["own identity", peerHost(), "SHA256:other"],
  ];
  for (const [name, moved, identity] of moves) {
    const form = remoteNew();
    const token = form.write();
    form.observe(moved, identity).observe(peerHost(), "SHA256:local");
    assert.equal(form.form.isFrameCurrent(token), false, name);
    form.refused(CREATE_ON_PEER_UNWRITTEN_NOTICE, name);
  }
  const still = remoteNew();
  const token = still.write();
  still.observe(peerHost({ message: "busy" }));
  assert.equal(still.form.isFrameCurrent(token), true, "a fact the form did not commit retires nothing");
});

test("leaving Clone still needs a frame that shows it gone", () => {
  const form = new New().clone(URL);
  form.write();
  form.choose("Workspace", "Use existing directory");
  form.refused(CREATE_ON_PEER_UNWRITTEN_NOTICE);
  form.write();
  assert.equal(form.create()!.createWorkspace, undefined);
});

// --- The one request. ---

test("one request at a time: while it is pending nothing else is selected, edited, or sent", () => {
  const form = remoteNew();
  form.write();
  form.create();
  const submittedHost = form.form.pointerMap.host?.optionKey;
  form.lines();
  for (const control of ["host", "provider", "create"] as const) assert.equal(form.press(control), false, control);
  form.to("Host").keys(RIGHT, ENTER);
  assert.equal(form.form.handleHostPickerKey(ENTER), false, "the Host list stays closed");
  form.to("Provider").keys(RIGHT);
  form.to("Create").keys(ENTER);
  assert.equal(form.creates().length, 1);
  form.lines();
  assert.equal(form.form.pointerMap.host?.optionKey, submittedHost, "the submitted Host is unchanged");
});

test("the request is recorded before it is sent, so a reply inside the emit settles it", () => {
  const form = new New();
  let creating: boolean | undefined;
  form.slot.onEmit = (action) => {
    if (action.type !== "create") return;
    creating = form.form.creating;
    form.form.complete(action.requestId, "row");
  };
  form.slot.log.length = 0;
  form.create();
  assert.equal(creating, true);
  assert.equal(form.form.creating, false);
  assert.deepEqual(form.slot.log, ["claim submit", "create", "created"], "the submit key is fenced before anything is sent");
  assert.equal(form.slot.claimed?.(ENTER), true);

  const failing = new New();
  failing.slot.onEmit = (action) => {
    if (action.type !== "create") return;
    const submitted = failing.slot.fieldGeneration();
    failing.form.fail(action.requestId, "busy");
    assert.equal(failing.slot.fieldGeneration(), submitted + 2, "retire the submitted field, then open the retry field");
  };
  failing.create();
  assert.equal(failing.slot.errorText, "busy");
  failing.slot.onEmit = () => {};
  assert.equal(failing.create()!.type, "create", "the form is usable again at once");
});

test("a pointer submission claims no held key", () => {
  const form = new New();
  form.lines();
  assert.equal(form.press("create"), true);
  assert.equal(form.creates().length, 1);
  assert.equal(form.slot.claimed, undefined);
});

test("only the outstanding request can settle the form", () => {
  const settle: readonly [string, (form: New) => void][] = [
    ["a failure", (form) => form.form.fail(1, "refused")],
    ["another pane", (form) => form.form.releaseRequest()],
    ["a newer selection", (form) => form.form.supersedeRequest()],
  ];
  for (const [name, end] of settle) {
    const form = new New();
    form.create();
    end(form);
    form.slot.log.length = 0;
    form.form.complete(1, "row");
    form.form.fail(1, "late");
    assert.deepEqual(form.slot.log, [], name);
    assert.notEqual(form.slot.errorText, "late", name);
    assert.equal(form.slot.text!.value, PATH, `${name} keeps the draft`);
    assert.equal(form.create()!.requestId, 2, name);
    form.form.complete(1, "row");
    assert.equal(form.form.creating, true, `${name}: the older reply does not settle the newer request`);
  }
});

test("a remote reply settles only its own request, and only from the submitted run", () => {
  const form = remoteNew();
  form.write();
  form.create();
  form.form.completeOnPeer(7, { hostRunId: "run-1", rowId: "row" });
  assert.equal(form.form.creating, true);
  form.slot.log.length = 0;
  form.form.completeOnPeer(1, { hostRunId: "run-1", rowId: "row" });
  assert.deepEqual(form.slot.log, ["created-on-peer"]);

  const other = remoteNew();
  other.write();
  other.create();
  other.form.completeOnPeer(1, { hostRunId: "run-2", rowId: "row" });
  assert.equal(other.slot.errorText, CREATE_ON_PEER_OTHER_RUN_NOTICE);
  assert.equal(other.slot.open, true);

  const local = new New();
  local.create();
  local.form.completeOnPeer(1, { hostRunId: "run-1", rowId: "row" });
  assert.equal(local.form.creating, true, "a remote reply never settles a Local request");
});

test("a moved destination ends an in-flight request as uncertain, and only when it concerned it", () => {
  const withdrawn = { ...OWNER_CLAUDE, targets: [] };
  const plain = (form: New) => form;
  const native = (form: New) => form.choose("Provider", "Claude there");
  const directory = (form: New) => form.choose("Workspace", "Create directory");
  const clone = (form: New) => form.clone(URL);
  const cases: readonly [string, (form: New) => New, PeerUiHost, boolean][] = [
    ["Pi, run replaced", plain, peerHost({ roster: { state: "current", rows: [], hostRunId: "run-2" } }), true],
    ["Pi, catalog moved", plain, peerHost({ nativeCli: withdrawn }), false],
    ["native, catalog moved", native, peerHost({ nativeCli: withdrawn }), true],
    ["ordinary, directory support lost", plain, peerHost({ createWorkspaceSupported: false }), false],
    ["directory, support lost", directory, peerHost({ createWorkspaceSupported: false }), true],
    ["directory, clone support lost", directory, peerHost({ cloneWorkspaceSupported: false }), false],
    ["clone, clone support lost", clone, peerHost({ cloneWorkspaceSupported: false }), true],
    ["clone over Pi, Pi support lost", clone, peerHost({ createSupported: false }), true],
  ];
  for (const [name, prepare, moved, uncertain] of cases) {
    const form = prepare(remoteNew());
    form.write();
    form.create();
    form.observe(moved);
    assert.equal(form.form.creating, !uncertain, name);
    if (uncertain) assert.equal(form.slot.errorText, CREATE_ON_PEER_UNCERTAIN_NOTICE, name);
    assert.equal(form.creates().length, 1, `${name}: nothing is sent again`);
  }
  const local = new New();
  local.create();
  local.observe(undefined);
  assert.equal(local.form.creating, true, "no peer can end a Local request");
});

test("the last-instant proof fails as soon as anything the request named has changed", () => {
  const submit = (prepare: (form: New) => New = (form) => form): [New, RemoteCreateSubmission] => {
    const form = prepare(remoteNew());
    form.write();
    const action = form.create();
    assert.ok(action?.type === "create-on-peer");
    return [form, action];
  };
  const [intact, sent] = submit();
  assert.equal(intact.form.remoteStillCurrent(sent), true);
  assert.equal(intact.form.localStillCurrent(sent), false, "a remote request is never proved as a Local one");
  for (const change of [
    { requestId: 2 }, { hostId: "B" }, { hostRunId: "run-2" }, { workspace: "/other" }, { formGeneration: -1 },
    { createWorkspace: true as const },
  ]) assert.equal(intact.form.remoteStillCurrent({ ...sent, ...change }), false, JSON.stringify(change));

  const moves: readonly [string, (form: New) => void][] = [
    ["focus", (form) => { form.slot.focus = "elsewhere"; }],
    ["typed path", (form) => { form.slot.text!.value = "/other"; }],
    ["replaced field", (form) => form.slot.openField(PATH, "plain")],
    ["lost destination", (form) => { form.slot.hosts = []; }],
    ["released request", (form) => form.form.releaseRequest()],
  ];
  for (const [name, move] of moves) {
    const [form, submission] = submit();
    move(form);
    assert.equal(form.form.remoteStillCurrent(submission), false, name);
  }

  const [cloned, clone] = submit((form) => form.clone(URL, "main"));
  assert.equal(cloned.form.remoteStillCurrent(clone), true);
  assert.equal(cloned.form.remoteStillCurrent({ ...clone, createWorkspace: { clone: { url: URL } } }), false);
  cloned.field("cloneBranch").value = "other";
  assert.equal(cloned.form.remoteStillCurrent(clone), false, "the live Git draft is part of the proof");
});

// --- The fresh native check. ---

test("closing New during a Host field replacement prevents a remote native refresh", () => {
  const form = new New({ freshNativeTargets: true }).to("Host");
  const replace = form.slot.openField.bind(form.slot);
  form.slot.openField = (text, kind) => {
    replace(text, kind);
    form.slot.open = false;
  };
  form.keys(RIGHT);
  assert.equal(form.slot.open, false);
  assert.deepEqual(form.slot.sent, [{ type: "new-form-native-refresh", refreshId: 1 }]);
});

test("native choices appear only from the outstanding check of the chosen Host", () => {
  const probed = (run: string) => peerHost({
    nativeCli: { ...OWNER_CLAUDE, availability: "probed" }, roster: { state: "current", rows: [], hostRunId: run },
  });
  const form = new New({ nativeCliTargets: [CLAUDE], freshNativeTargets: true }, [probed("run-1")]);
  const asked = () => form.slot.sent.filter((action) => action.type === "new-form-native-refresh");
  assert.deepEqual(asked(), [{ type: "new-form-native-refresh", refreshId: 1 }]);
  assert.equal(form.row("Provider"), "", "nothing is offered before the check settles");

  form.choose("Host", "Owner A");
  assert.deepEqual(asked().at(-1), { type: "new-form-native-refresh", refreshId: 2, hostId: "A" });
  assert.equal(form.form.settleNativeRefresh(1, { kind: "local", targets: [CLAUDE] }), false, "the Local check was superseded");
  assert.equal(form.row("Provider"), "");
  assert.equal(form.form.settleNativeRefresh(2, { kind: "remote", hostRunId: "run-1" }), true);
  form.choose("Provider", "Claude there");
  assert.equal(form.form.settleNativeRefresh(2, { kind: "unavailable" }), false, "one check has one answer");

  form.observe(probed("run-2"));
  assert.equal(asked().length, 3, "a replaced run is checked once, like a newly chosen Host");
  form.observe(probed("run-2"));
  assert.equal(asked().length, 3);
  assert.equal(form.shown("Provider"), "Claude there (checking)");
  form.write();
  form.create(0);
  assert.match(form.slot.errorText!, /Still checking whether Owner A offers Claude there; nothing was sent/);

  form.slot.open = false;
  assert.equal(form.form.settleNativeRefresh(3, { kind: "remote", hostRunId: "run-2" }), false, "a closed form takes no answer");
});

test("a withdrawn provider gives way to Pi, says so, and creates only from a form written with it", () => {
  const form = remoteNew().choose("Provider", "Claude there").to("Create");
  form.write();
  form.observe(peerHost({ nativeCli: { ...OWNER_CLAUDE, targets: [] } }));
  assert.equal(form.focused(), "Path", "a key already on its way cannot create");
  assert.match(form.lines().join(" "), /Provider changed to Pi: Claude there was not available on Owner A/);
  form.form.forgetFrame();
  form.refused(CREATE_ON_PEER_UNWRITTEN_NOTICE);
  form.write();
  assert.equal(form.create()!.type, "create-on-peer");
  assert.equal(form.slot.errorText, undefined);
});

test("once the form changed the provider itself, even an ordinary Local request needs a written form", () => {
  const form = remoteNew().choose("Provider", "Claude there").choose("Host", "Local");
  assert.match(form.lines().join(" "), /Provider changed to Pi: Claude there was not available on Local/);
  form.refused(CREATE_ON_PEER_UNWRITTEN_NOTICE);
  form.write();
  assert.deepEqual(form.create(), { type: "create", requestId: 1, workspace: PATH });
});

// --- What is not on screen cannot act. ---

test("a control the pane has no room for gives up the keyboard and cannot create", () => {
  const form = new New().choose("Workspace", "Create directory");
  assert.equal(form.lines(COLS, 7).some((line) => line.includes("Workspace")), false);
  assert.equal(form.form.captureFrame()?.createWorkspace, undefined, "the hidden choice is not certified");
  form.keys(DOWN);
  assert.equal(form.shown("Workspace"), "Create directory", "a hidden selector does not cycle");

  const hidden = new New();
  hidden.to("Create");
  assert.deepEqual(hidden.lines(COLS, 3), ["too small"]);
  hidden.keys(ENTER, ENTER, ENTER);
  assert.deepEqual(hidden.creates(), []);
  assert.deepEqual(hidden.form.pointerMap.fields, [], "nothing of it can be pressed");
});

test("a press acts only on the exact drawn target it was captured from", () => {
  const form = new New({ nativeCliTargets: [CLAUDE] });
  form.lines();
  const shown = form.form.pointerMap;
  const { mode, provider, create } = shown;
  assert.ok(mode && provider && create);
  assert.equal(form.form.pressAt(shown, mode.valueStart, mode.row, COLS - 1, ROWS), false, "another pane size");
  assert.equal(form.form.pressAt(shown, create.valueEnd, create.row, COLS, ROWS), false, "beside the button");
  assert.equal(form.form.pressAt(shown, provider.valueStart, provider.row, COLS, ROWS), true);
  assert.equal(form.form.pressAt(shown, provider.valueStart, provider.row, COLS, ROWS), false, "its choice has changed");
  assert.equal(form.shown("Provider"), "Claude here");
  form.slot.paste = "open";
  assert.equal(form.press("create"), false, "an open paste");
  form.slot.paste = "idle";
  form.slot.openField(PATH, "path");
  assert.equal(form.form.pressAt(shown, create.valueStart, create.row, COLS, ROWS), false, "a replaced field");
  assert.deepEqual(form.creates(), []);
});

test("a press on drawn text places that field's caret and gives it the keyboard", () => {
  const form = new New().clone(URL);
  form.lines();
  const shown = form.form.pointerMap;
  const branch = shown.fields.find((field) => field.slot === "cloneBranch");
  assert.ok(branch);
  const press = () => form.form.pressAt(shown, branch.region.left, branch.region.top, COLS, ROWS);
  assert.equal(press(), true);
  assert.equal(form.field("cloneBranch").clicks, 1);
  assert.equal(form.focused(), "Branch/tag");
  form.field("cloneBranch").handleInput("x");
  assert.equal(press(), false, "the field has changed since it was drawn");
});

// --- A paste into a Git field. ---

test("a Git paste is delivered whole, once, and only to the field that was focused when it opened", () => {
  const paste = (form: New, chunks: readonly string[], between: () => void = () => {}): void => {
    chunks.forEach((chunk, index) => {
      form.slot.paste = index === chunks.length - 1 ? "idle" : "open";
      if (index === 0) assert.equal(form.form.takePaste(chunk), true);
      else form.form.continuePaste(chunk, true);
      if (index === 0) between();
    });
    assert.equal(form.form.holdsPaste, false, "the closing marker always ends it");
  };
  const ready = (): New => {
    const form = new New().clone("");
    form.to("Repository");
    return form;
  };
  const half = Math.floor(URL.length / 2);
  const split = [PASTE_START + URL.slice(0, half), URL.slice(half) + PASTE_END];

  const whole = ready();
  paste(whole, split, () => assert.equal(whole.field("cloneUrl").value, "", "no fragment reaches the field"));
  assert.equal(whole.field("cloneUrl").value, URL);

  const moved = ready();
  paste(moved, split, () => moved.to("Branch/tag"));
  assert.deepEqual([moved.field("cloneUrl").value, moved.field("cloneBranch").value], ["", ""]);

  for (const body of ["two\nlines", "x".repeat(4096)]) {
    const form = ready();
    paste(form, [PASTE_START + body + PASTE_END]);
    assert.equal(form.field("cloneUrl").value, "");
    assert.equal(form.slot.errorText, CLONE_WORKSPACE_INVALID_NOTICE);
  }

  const pending = new New().clone(URL);
  pending.write();
  pending.create();
  paste(pending, [`${PASTE_START}x${PASTE_END}`]);
  assert.equal(pending.field("cloneUrl").value, URL, "a pending clone's proof cannot be moved");

  const abandoned = ready();
  abandoned.slot.paste = "prefix";
  abandoned.form.takePaste(PASTE_START.slice(0, 3));
  assert.equal(abandoned.form.holdsPaste, true);
  abandoned.form.continuePaste("x", false);
  assert.equal(abandoned.form.holdsPaste, false);
});

test("a paste outside the path field never reaches the path", () => {
  const form = new New({ nativeCliTargets: [CLAUDE] });
  const paste = `${PASTE_START}x${PASTE_END}`;
  assert.equal(form.form.takePaste(paste), false, "the focused path field takes its own paste");
  for (const label of ["Workspace", "Provider", "Host", "Create"]) {
    form.to(label);
    assert.equal(form.form.takePaste(paste), true, label);
  }
  assert.equal(form.slot.text!.value, PATH);
});

// --- The seams in the real Sidebar. ---

/** The New form inside the real Sidebar, over fake native fields. */
class Pane {
  readonly actions: SidebarAction[] = [];
  readonly fields: { readonly options: SidebarFieldFactoryOptions; readonly field: Field }[] = [];
  onAction: (action: SidebarAction) => void = () => {};
  readonly controller = new SidebarController({
    initialWorkspace: PATH,
    cloneWorkspaceSupported: true,
    initialVisible: false,
    onAction: (action) => {
      this.actions.push(action);
      this.onAction(action);
    },
    createTextField: (options): SidebarFieldFactoryResult => {
      const field = new Field(options.initialText, options.onCancel);
      this.fields.push({ options, field });
      return { field: asNative(field), matchesSubmit: (data) => data === ENTER };
    },
  });
  constructor() {
    this.controller.updateItems([{
      id: "a", label: "a", workspace: "/ws/a", agentDir: "", lifecycle: "alive", hasLiveProcess: true, busy: false,
      pendingInput: false, inputSurface: false, activity: [], nativeSession: null,
    }]);
    this.controller.setPeerUiSnapshot(peerSnapshot([peerHost()]));
    this.send(TOGGLE);
    this.open();
  }
  /** Enter on the roster's own New session row. */
  open(): void {
    this.draw();
    this.send(ENTER);
    assert.equal(this.controller.focus, "form");
    this.draw();
  }
  send(...keys: string[]): void { for (const key of keys) this.controller.handleInput(key); }
  draw(): string {
    return this.controller.render(COLS, ROWS).lines.map((line) => line.replace(SGR, "").trimEnd()).join("\n");
  }
  of(type: SidebarAction["type"]): SidebarAction[] { return this.actions.filter((action) => action.type === type); }
  path(): Field { return this.fields.filter(({ options }) => options.purpose === undefined).at(-1)!.field; }
}

test("a Local reply inside the emit closes the slot, selects the row, and fences the held Enter", () => {
  const pane = new Pane();
  pane.onAction = (action) => {
    if (action.type === "create") pane.controller.completeCreate(action.requestId, "a");
  };
  pane.send(ENTER, ENTER);
  assert.equal(pane.of("create").length, 1);
  assert.deepEqual(pane.of("select").at(-1), { type: "select", id: "a" });
  assert.equal(pane.controller.focus, "main");
  const forwarded = pane.of("forward").length;
  pane.send(HELD_ENTER);
  assert.equal(pane.of("forward").length, forwarded, "the key that submitted never reaches the new session");
});

test("a reply that arrives after the operator left the form selects nothing", () => {
  const pane = new Pane();
  pane.send(ENTER, ENTER);
  const [create] = pane.of("create");
  assert.ok(create?.type === "create");
  pane.send(ESC);
  assert.equal(pane.controller.focus, "sidebar");
  const before = pane.of("select").length;
  pane.controller.completeCreate(create.requestId, "a");
  pane.controller.failCreate(create.requestId, "late");
  assert.equal(pane.of("select").length, before);
  assert.equal(pane.controller.focus, "sidebar");
  assert.doesNotMatch(pane.draw(), /late/);

  pane.open();
  assert.doesNotMatch(pane.draw(), /late|Starting/, "the next form starts clean");
  pane.send(ENTER, ENTER);
  assert.equal(pane.of("create").length, 2);
});

test("a reentrant Host change during field disposal cannot give a remote path local completion", () => {
  const pane = new Pane();
  for (let n = 0; n < 6 && !pane.draw().includes("> Host"); n++) pane.send(SHIFT_TAB);
  assert.match(pane.draw(), /> Host/);
  pane.send(RIGHT);
  assert.match(pane.draw(), /Owner A/);
  const old = pane.path();
  old.dispose = () => {
    if (old.disposed) return;
    old.disposed = true;
    pane.send(RIGHT);
  };
  pane.send(RIGHT);
  assert.equal(old.disposed, true);
  assert.match(pane.draw(), /Owner A/);
  assert.equal(pane.fields.at(-1)?.options.kind, "plain");
});

test("the typed path outlives the form, and its field is disposed with it", () => {
  const pane = new Pane();
  const first = pane.path();
  pane.send("x", ESC);
  assert.equal(first.disposed, true);
  pane.open();
  assert.notEqual(pane.path(), first);
  assert.equal(pane.path().value, `${PATH}x`);
  assert.deepEqual(pane.of("create"), []);
});

test("an open Git paste keeps its bytes through the Sidebar's own framing until it closes", () => {
  const pane = new Pane();
  pane.send(SHIFT_TAB, DOWN, DOWN, TAB);
  const git = () => pane.fields.filter(({ options }) => options.purpose === "cloneUrl").at(-1)!.field;
  assert.match(pane.draw(), /> Repository/);
  pane.send(PASTE_START + URL.slice(0, 8));
  assert.equal(git().value, "");
  pane.send(URL.slice(8) + PASTE_END);
  assert.equal(git().value, URL);
  assert.equal(pane.path().value, PATH);
  pane.send("x");
  assert.equal(git().value, `${URL}x`, "ordinary typing resumes in the same field");
});

test("the Sidebar reports the form's frame, and covering the form retires it", () => {
  const pane = new Pane();
  assert.equal(pane.controller.captureCreateFormPresentation(), undefined, "an ordinary Local form needs no receipt");
  pane.send(SHIFT_TAB, DOWN);
  pane.draw();
  const drawn = pane.controller.captureCreateFormPresentation();
  assert.ok(drawn);
  assert.equal(drawn.createWorkspace, true);
  assert.equal(pane.controller.settleCreateFormRender(drawn.renderToken), true);
  pane.controller.render(COLS, 2);
  assert.equal(pane.controller.isCreateFormRenderCurrent(drawn.renderToken), false);
  assert.equal(pane.controller.settleCreateFormRender(drawn.renderToken), false);
});
