/**
 * The New form's searchable Host list and its Create session button (#1059).
 *
 * Enter or a press on the Host value opens the list; Left/Right keep cycling the
 * Host in place. Choosing or dismissing a host never creates or cancels the
 * session, returns to the Host line, and keeps the rest of the draft. Creation
 * belongs to the Create session button alone.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "pi-session-host-tui";

import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import {
  type SidebarAction,
  type SidebarControllerOptions,
  type SidebarNativeCliTarget,
  SidebarController,
} from "../src/session-host/sidebar";

const SGR_PATTERN = /\x1b\[[0-9;]*m/g;
const ENTER = "\r";
const ENTER_REPEAT = "\x1b[13;1:2u";
const ESC = "\x1b";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const ALT_LEFT = "\x1b[1;3D";
const COLS = 87;
const ROWS = 20;
const VALUE_COLUMN = 20;
const CREATE_LABEL = "[ Create session ]";

const TARGETS: readonly SidebarNativeCliTarget[] = [
  { id: "claude", backend: "claude", label: "Claude Code (default)" },
];

function host(id: string, label: string, overrides: Partial<PeerUiHost> = {}): PeerUiHost {
  return {
    id, label, host: "10.0.0.5", port: 8443, state: "connected", fingerprint: null,
    message: null, reconnectSuppressed: false, previouslyConnected: true,
    createWorkspaceSupported: true,
    roster: { state: "current", rows: [], hostRunId: "run-a" },
    ...overrides,
  };
}

const FEW = [host("lab-a", "Lab Alpha"), host("lab-b", "Lab Beta"), host("mac", "Mac Studio")];
/** 64 destinations, the most this host can save. */
const FULL = Array.from({ length: 64 }, (_, index) => {
  const number = String(index + 1).padStart(2, "0");
  return host(`node-${number}`, `Node ${number}`);
});

/** One New form over a real `SidebarController` with its real native field. */
class Form {
  readonly actions: SidebarAction[] = [];
  readonly controller: SidebarController;
  cols: number;
  rows: number;
  constructor(hosts: readonly PeerUiHost[], options: SidebarControllerOptions = {}, cols = COLS, rows = ROWS) {
    this.cols = cols;
    this.rows = rows;
    this.controller = new SidebarController({
      workspaceBasePath: join(process.cwd(), ".pi-session-host-test-missing-workspace"),
      initialVisible: false,
      ...options,
      onAction: (action) => this.actions.push(action),
    });
    this.setHosts(hosts);
    this.controller.updateItems([]);
    this.send(ALT_LEFT);
    void this.controller.render(40, 20);
    this.send(ENTER);
    this.texts();
    this.actions.length = 0;
  }
  send(...keys: string[]): void {
    for (const key of keys) this.controller.handleInput(key);
  }
  setHosts(hosts: readonly PeerUiHost[]): void {
    const snapshot: PeerUiSnapshot = {
      revision: 1, status: "ready", settings: null, identityFingerprint: null,
      listener: { state: "off", host: null, port: null, message: null },
      hosts, trustedPeers: [], consents: [], notice: null,
    };
    this.controller.setPeerUiSnapshot(snapshot);
  }
  texts(): string[] {
    const { lines, cursor } = this.controller.render(this.cols, this.rows);
    assert.equal(lines.length, this.rows, "the pane keeps its exact height");
    for (const line of lines) assert.ok(visibleWidth(line) <= this.cols, `overwide row ${JSON.stringify(line)}`);
    if (cursor !== undefined) assert.ok(cursor.row < this.rows && cursor.column <= this.cols, "the caret stays in the pane");
    return lines.map((line) => line.replace(SGR_PATTERN, "").trimEnd());
  }
  /** Focus the Host line from Path; the draft stays as it is. */
  focusHost(): this {
    for (let step = 0; step < 6 && !this.line("Host").startsWith(">"); step += 1) this.send(SHIFT_TAB);
    assert.ok(this.line("Host").startsWith("> Host"), this.texts().join("\n"));
    return this;
  }
  open(): this {
    this.focusHost().send(ENTER);
    assert.ok(this.listOpen(), this.texts().join("\n"));
    return this;
  }
  listOpen(): boolean {
    return this.texts()[0]!.startsWith(" Choose host ");
  }
  /** The highlighted list row, without its marker. */
  highlighted(): string {
    const marked = this.texts().slice(2).filter((line) => line.startsWith("> "));
    assert.ok(marked.length <= 1, `at most one highlighted host: ${JSON.stringify(marked)}`);
    return marked[0]?.slice(2) ?? "";
  }
  line(label: string): string {
    return this.texts().find((line) => `${line.slice(2)} `.startsWith(`${label} `)) ?? "";
  }
  host(): string {
    return /\[ (.*?)\s*\]$/u.exec(this.line("Host"))?.[1] ?? "";
  }
  path(): string {
    return this.line("Path").slice(17);
  }
  press(column: number, row: number, cols = this.cols, rows = this.rows): boolean {
    return this.controller.captureMousePresentation().activateFormRowAt(column, row, cols, rows);
  }
  /** Row of the first drawn line containing `text`. */
  row(text: string): number {
    const row = this.texts().findIndex((line) => line.includes(text));
    assert.ok(row >= 0, `${text} is not drawn: ${this.texts().join("\n")}`);
    return row;
  }
  settle(): void {
    this.texts();
    const drawn = this.controller.captureCreateFormPresentation();
    assert.ok(drawn !== undefined);
    assert.equal(this.controller.settleCreateFormRender(drawn.renderToken), true);
  }
  sent(): SidebarAction[] {
    return this.actions.filter((action) => action.type !== "forward");
  }
}

test("Enter on Host opens the list on the current host; Enter chooses and Esc dismisses with the draft and focus kept", () => {
  const form = new Form(FEW);
  form.send("/draft/one");
  form.open();
  assert.deepEqual(form.texts().slice(0, 6), [
    " Choose host (1/4)", form.texts()[1], "> Local (current)", "  Lab Alpha", "  Lab Beta", "  Mac Studio",
  ]);
  assert.match(form.texts().at(-1)!, /type to search · up\/down select · enter choose · esc\/ctrl\+c back/u);

  // Dismiss: the highlight moved, the Host did not.
  form.send(DOWN, DOWN);
  assert.equal(form.highlighted(), "Lab Beta");
  form.send(ESC);
  assert.equal(form.listOpen(), false);
  assert.equal(form.line("Host").startsWith("> Host"), true, "focus is back on Host");
  assert.equal(form.host(), "Local");
  assert.equal(form.path(), "/draft/one");

  // Choose: only the Host changed.
  form.open().send(DOWN, DOWN, ENTER);
  assert.equal(form.host(), "Lab Beta");
  assert.equal(form.line("Host").startsWith("> Host"), true, "focus is back on Host");
  assert.equal(form.path(), "/draft/one");

  // Reopened, the list starts on that selection; choosing it again changes nothing.
  form.open();
  assert.equal(form.highlighted(), "Lab Beta (current)");
  form.send(ENTER);
  assert.equal(form.host(), "Lab Beta");
  assert.equal(form.controller.focus, "form", "New Session is still open");
  assert.deepEqual(form.sent(), [], "nothing was created, cancelled, or connected");
});

test("Left/Right and Up/Down still cycle Host in place, and Space does not open the list", () => {
  const form = new Form(FEW);
  form.focusHost();
  const seen = [RIGHT, RIGHT, LEFT, DOWN, DOWN, DOWN, UP].map((key) => { form.send(key); return form.host(); });
  assert.deepEqual(seen, ["Lab Alpha", "Lab Beta", "Lab Alpha", "Lab Beta", "Mac Studio", "Local", "Mac Studio"]);
  form.send(" ");
  assert.equal(form.listOpen(), false);
  assert.equal(form.host(), "Mac Studio");
  assert.match(form.texts().at(-1)!, /Enter list · ←\/→ change/u);
});

test("typing filters the list, highlights the best match, and clearing it returns to the current host", () => {
  const form = new Form(FULL);
  form.open().send("6");
  assert.match(form.texts()[0]!, /\(1\/11\)/u, "Node 06, 16, 26, 36, 46, 56, and 60 to 64");
  form.send("4");
  assert.match(form.texts()[0]!, /\(1\/1\)/u);
  assert.equal(form.highlighted(), "Node 64");
  form.send("x");
  assert.equal(form.row(" No matching hosts"), 2);
  form.send(ENTER);
  assert.equal(form.listOpen(), true, "Enter with no match chooses nothing");
  form.send("\x7f", "\x7f", "\x7f");
  assert.match(form.texts()[0]!, /\(1\/65\)/u);
  assert.equal(form.highlighted(), "Local (current)");
  form.send("\x1b[200~node\n 33\x1b[201~");
  assert.equal(form.highlighted(), "Node 33", "a paste goes into the query as one line");
  form.send(ENTER);
  assert.equal(form.host(), "Node 33");
  assert.deepEqual(form.sent(), []);
});

test("a 64-host list reaches every host by arrow, page, and wheel, and always draws the highlight", () => {
  const form = new Form(FULL);
  form.open();
  const reached = [form.highlighted()];
  for (let step = 0; step < 64; step += 1) {
    form.send(DOWN);
    reached.push(form.highlighted());
  }
  assert.deepEqual(reached, ["Local (current)", ...FULL.map((entry) => entry.label)]);
  form.send(DOWN);
  assert.equal(form.highlighted(), "Local (current)", "Down wraps from the last host");
  form.send(UP);
  assert.equal(form.highlighted(), "Node 64", "Up wraps from the first");

  const page = ROWS - 3;
  form.send(PAGE_UP);
  assert.equal(form.highlighted(), `Node ${64 - page}`);
  for (let press = 0; press < 5; press += 1) form.send(PAGE_UP);
  assert.equal(form.highlighted(), "Local (current)", "Page Up stops at the first host");
  form.send(PAGE_DOWN);
  assert.equal(form.highlighted(), `Node ${page}`);

  const wheel = (direction: 1 | -1, row = 5): boolean =>
    form.controller.captureMousePresentation().scrollFormHostPickerAt!(5, row, COLS, ROWS, direction);
  form.texts();
  assert.equal(wheel(1), true);
  assert.equal(form.highlighted(), `Node ${page + 1}`);
  assert.equal(wheel(-1), true);
  assert.equal(form.highlighted(), `Node ${page}`);
  assert.equal(wheel(1, 0), false, "the wheel moves the list only over its rows");

  // The last host is reachable, selectable, and the exact one a create names.
  for (let press = 0; press < 5; press += 1) form.send(PAGE_DOWN);
  assert.equal(form.highlighted(), "Node 64");
  form.send(ENTER);
  form.send(ESC, "/srv/work");
  form.settle();
  form.send(ENTER, ENTER);
  const [create] = form.sent();
  assert.ok(create?.type === "create-on-peer");
  assert.equal(create.hostId, "node-64");
  assert.equal(create.workspace, "/srv/work");
});

test("a press opens the list, chooses a host, and places the query caret; stale and off-list presses do nothing", () => {
  const form = new Form(FEW);
  form.send("/draft");
  const hostRow = form.row("  Host ");
  assert.equal(form.press(2, hostRow), true);
  assert.equal(form.listOpen(), false, "a label press only focuses Host");
  assert.equal(form.press(VALUE_COLUMN, hostRow), true);
  assert.equal(form.listOpen(), true);

  const row = form.row("Lab Beta");
  assert.equal(form.press(5, 0), false, "the header is not a host");
  assert.equal(form.press(5, form.row("Mac Studio") + 1), false, "an empty row is not a host");
  assert.equal(form.press(5, row, COLS, ROWS - 1), false, "another geometry");
  assert.equal(form.press(5, form.row("enter choose")), false, "the footer is not a host");
  assert.equal(form.listOpen(), true);

  // A press bound to an older list never lands on whatever is there now.
  const stale = form.controller.captureMousePresentation();
  form.setHosts([FEW[0]!, FEW[2]!]);
  assert.equal(stale.activateFormRowAt(5, row, COLS, ROWS), false, "the row was drawn for another roster");
  form.texts();
  assert.equal(stale.activateFormRowAt(5, row, COLS, ROWS), false);
  form.setHosts(FEW);
  form.texts();
  const beforeQuery = form.controller.captureMousePresentation();
  form.send("mac");
  assert.equal(beforeQuery.activateFormRowAt(5, row, COLS, ROWS), false, "the row was drawn for another query");
  form.send("\x7f", "\x7f", "\x7f");

  form.texts();
  assert.equal(form.press(5, row), true);
  assert.equal(form.host(), "Lab Beta");
  assert.equal(form.path(), "/draft");
  assert.equal(stale.activateFormRowAt(5, row, COLS, ROWS), false, "a closed list accepts no press");

  form.open().send("ab");
  const caret = form.controller.render(COLS, ROWS).cursor!;
  assert.equal(form.press(caret.column - 1, 1), true);
  form.send("l");
  assert.equal(form.controller.render(COLS, ROWS).lines[1]!.replace(SGR_PATTERN, "").includes("alb"), true,
    "typing lands where the press put the caret");
  assert.deepEqual(form.sent(), []);
});

test("a highlighted host that leaves the list is never swapped for a neighbour and can come back", () => {
  const form = new Form(FEW);
  form.open().send(DOWN, DOWN);
  assert.equal(form.highlighted(), "Lab Beta");
  form.setHosts([FEW[0]!, FEW[2]!]);
  assert.equal(form.highlighted(), "", "no other host takes the highlight");
  assert.ok(form.row("The highlighted host is no longer available") > 0);
  form.send(ENTER);
  assert.equal(form.listOpen(), true, "Enter chooses nothing");
  form.setHosts(FEW);
  assert.equal(form.highlighted(), "Lab Beta", "the same identity is highlighted again");

  // The same label under another identity is another host.
  form.setHosts([FEW[0]!, host("lab-b2", "Lab Beta"), FEW[2]!]);
  assert.equal(form.highlighted(), "");
  form.send(ENTER);
  assert.equal(form.listOpen(), true);
  form.send(DOWN);
  assert.equal(form.highlighted(), "Local (current)", "a deliberate key starts again from the top");

  // A host that arrives while nothing matched is offered, not chosen, and nothing was lost.
  form.send("zeta");
  assert.equal(form.row(" No matching hosts"), 2);
  form.setHosts([...FEW, host("zeta", "Zeta")]);
  assert.equal(form.texts().join(" ").includes("no longer available"), false);
  form.send(ENTER);
  assert.equal(form.listOpen(), true);
  form.send(DOWN, ENTER);
  assert.equal(form.host(), "Zeta");
});

test("a chosen host that disconnects stays selected, is marked, and refuses to create", () => {
  const form = new Form(FEW);
  form.open().send("beta", ENTER);
  form.send(ESC, "/srv/work");
  form.settle();
  const offline = FEW.map((entry) => entry.id === "lab-b" ? { ...entry, state: "disconnected" as const } : entry);
  form.setHosts(offline);
  form.open();
  assert.equal(form.highlighted(), "Lab Beta (disconnected)");
  form.send(ESC, ESC);
  form.settle();
  form.send(ENTER, ENTER);
  assert.deepEqual(form.sent(), [], "a disconnected host never receives the session");
  assert.equal(form.path(), "/srv/work");
  assert.equal(form.host(), "Lab Beta");
});

test("a held Enter or Escape acts once, and the list's keys never reach the form underneath", () => {
  const form = new Form(FEW);
  form.send("/draft");
  form.open().send(DOWN, ENTER_REPEAT, ENTER_REPEAT);
  assert.equal(form.listOpen(), true, "the Enter that opened the list does not also choose");
  form.send(TAB, SHIFT_TAB, "zz");
  assert.equal(form.listOpen(), true);
  assert.equal(form.row(" No matching hosts"), 2);
  form.send(ESC, "\x1b[27;1:2u", "\x1b[27;1:3u");
  assert.equal(form.listOpen(), false);
  assert.equal(form.controller.focus, "form", "the held Escape does not also cancel New Session");
  assert.equal(form.line("Host").startsWith("> Host"), true);
  assert.equal(form.path(), "/draft", "no list key edited the path");
  assert.deepEqual(form.sent(), []);
});

test("small terminals keep the list usable or refuse it whole", () => {
  for (const [cols, rows] of [[24, 8], [30, 10], [40, 6], [52, 24]] as const) {
    const form = new Form(FULL, {}, cols, rows + 6);
    form.open();
    form.rows = rows;
    const texts = form.texts();
    assert.ok(texts[0]!.startsWith(" Choose host"), `${cols}x${rows}: ${texts.join("\n")}`);
    assert.equal(form.highlighted(), "Local (current)", `${cols}x${rows}`);
    form.send("64");
    assert.equal(form.highlighted(), "Node 64", `${cols}x${rows}`);
    assert.match(form.texts().join(" "), /enter choose/u);
    form.send(ENTER);
    form.rows = rows + 6;
    form.cols = COLS; // the narrowest pane shortens the name on the Host line
    assert.equal(form.host(), "Node 64", `${cols}x${rows}`);
  }

  // Too short to draw a single host: Enter cannot choose one nobody can see.
  const form = new Form(FEW);
  form.open().send(DOWN);
  form.rows = 3;
  assert.equal(form.texts().join(" ").includes("Choose host"), false);
  form.send(ENTER);
  form.rows = ROWS;
  assert.equal(form.listOpen(), true);
  assert.equal(form.highlighted(), "Lab Alpha", "the list is still there once it fits again");

  // Long labels are shortened, never their state.
  const name = "A very long destination label ".repeat(3).trim();
  const long = new Form([host("long", name)], {}, 40, ROWS);
  long.open();
  assert.equal(long.texts()[3], `  ${name.slice(0, 35)}...`);
  long.send(DOWN, ENTER, ENTER);
  assert.match(long.highlighted(), /^A very long .*\.\.\. \(current\)$/u);
});

test("only Create session creates: Enter in Path moves to it, and Enter or a press there creates once", () => {
  const form = new Form(FEW);
  form.send("/draft", ENTER);
  assert.deepEqual(form.sent(), [], "Enter in Path creates nothing");
  assert.equal(form.texts()[form.row(CREATE_LABEL)], `${">".padEnd(17)}${CREATE_LABEL}`);
  form.send("zz", " ", RIGHT);
  assert.equal(form.path(), "/draft", "typing on the button edits nothing");
  form.send(ESC);
  assert.equal(form.line("Path").startsWith("> Path"), true, "Escape goes back to Path");
  form.send(ENTER, ENTER, ENTER);
  assert.deepEqual(form.sent(), [{ type: "create", requestId: 1, workspace: "/draft" }], "one deliberate press, one session");

  const pressed = new Form(FEW);
  pressed.send("/draft");
  const row = pressed.row(CREATE_LABEL);
  assert.equal(pressed.press(5, row), false, "beside the button");
  assert.equal(pressed.press(17 + CREATE_LABEL.length, row), false, "past the button");
  assert.deepEqual(pressed.sent(), []);
  const shown = pressed.controller.captureMousePresentation();
  assert.equal(shown.activateFormRowAt(VALUE_COLUMN, row, COLS, ROWS), true);
  assert.equal(shown.activateFormRowAt(VALUE_COLUMN, row, COLS, ROWS), false, "a second press while it starts");
  assert.deepEqual(pressed.sent(), [{ type: "create", requestId: 1, workspace: "/draft" }]);

  const empty = new Form(FEW);
  empty.send(ENTER, ENTER);
  assert.deepEqual(empty.sent(), []);
  assert.equal(empty.line("Path").startsWith("> Path"), true, "a missing path takes the focus back to Path");
});

test("changing Host keeps the path, Workspace choice, Git drafts, and a session kind the new host offers", () => {
  const native: Partial<PeerUiHost> = {
    nativeCli: { supported: true, targets: [{ id: "claude", backend: "claude", label: "Claude Code (default)" }] },
    cloneWorkspaceSupported: true,
  };
  const form = new Form([host("lab-a", "Lab Alpha", native), host("lab-b", "Lab Beta", { cloneWorkspaceSupported: true })],
    { nativeCliTargets: TARGETS, cloneWorkspaceSupported: true });
  form.send("/draft", SHIFT_TAB, UP); // Workspace, back one: Clone Git repository
  form.send(TAB, "https://example.com/org/repo.git", TAB, "v2");
  form.focusHost().send(TAB, DOWN);
  const drafts = (): string[] => ["Provider", "Workspace", "Repository", "Branch/tag", "Destination"]
    .map((label) => form.line(label).slice(17));
  const before = drafts();
  assert.match(before[0]!, /Claude Code/u);
  assert.match(before[1]!, /Clone Git repository/u);
  assert.deepEqual(before.slice(2), ["https://example.com/org/repo.git", "v2", "/draft"]);

  form.open().send("alpha", ENTER);
  assert.equal(form.host(), "Lab Alpha");
  assert.deepEqual(drafts(), before, "Lab Alpha offers the same session kind");
  form.open().send("local", ENTER);
  assert.deepEqual(drafts(), before);

  // Only the session kind resets, and only because Lab Beta does not offer it.
  form.open().send("beta", ENTER);
  assert.deepEqual(drafts().slice(1), before.slice(1));
  assert.ok(form.texts().join(" ").replace(/\s+/gu, " ").includes(
    "Provider changed to Pi: Claude Code (default) was not available on Lab Beta"), form.texts().join("\n"));
  form.open().send("alpha", ENTER);
  assert.match(form.line("Provider"), /\[ Pi /u, "the selection is Pi now, and Pi is offered");
  assert.deepEqual(form.sent(), []);
});

test("a session kind kept for another host cannot be sent until that host's own answer confirms it", () => {
  const claude = { id: "claude", backend: "claude" as const, label: "Claude Code (default)" };
  const native: Partial<PeerUiHost> = { nativeCli: { supported: true, targets: [claude], availability: "probed" } };
  for (const offered of [true, false]) {
    const form = new Form([], { freshNativeTargets: true, nativeCliTargets: TARGETS });
    const answer = (result: Parameters<SidebarController["settleNewFormNativeRefresh"]>[1]): void => {
      const request = form.actions.filter((action) => action.type === "new-form-native-refresh").at(-1);
      assert.ok(request?.type === "new-form-native-refresh");
      assert.equal(form.controller.settleNewFormNativeRefresh(request.refreshId, result), true);
    };
    form.send(ESC); // reopen, so this form's own Local request is recorded
    void form.controller.render(40, 20);
    form.send(ENTER);
    form.texts();
    answer({ kind: "local", targets: TARGETS });
    form.setHosts([host("lab-a", "Lab Alpha", offered ? native : {})]);
    form.send("/srv/work");
    form.focusHost().send(TAB, DOWN);
    assert.match(form.line("Provider"), /\[ Claude Code \(default\) /u);

    form.open().send("alpha", ENTER);
    assert.match(form.line("Provider"), /Claude Code \(default\) \(checking\)/u);
    form.send(ESC);
    form.settle();
    form.send(ENTER, ENTER);
    const created = (): SidebarAction[] => form.sent().filter((action) => action.type.startsWith("create"));
    assert.deepEqual(created(), [], "nothing is sent while the answer is outstanding");
    assert.match(form.texts().join(" ").replace(/\s+/gu, " "),
      /Still checking whether Lab Alpha offers Claude Code \(default\); nothing was sent/u);

    answer({ kind: "remote", hostRunId: "run-a" });
    form.settle();
    form.send(ENTER);
    if (offered) {
      const [create] = created();
      assert.equal(form.line("Provider").includes("(checking)"), false);
      assert.ok(create?.type === "create-native-on-peer");
      assert.equal(create.hostId, "lab-a");
      assert.equal(create.workspace, "/srv/work");
    } else {
      // Focus went back to Path, so an Enter already on its way starts no Pi session.
      assert.deepEqual(created(), []);
      assert.match(form.texts().join(" ").replace(/\s+/gu, " "),
        /Provider changed to Pi: Claude Code \(default\) was not available on Lab Alpha/u);
      assert.equal(form.path(), "/srv/work");
      form.settle();
      form.send(ENTER);
      assert.equal(created()[0]?.type, "create-on-peer", "a deliberate press after the notice creates Pi");
    }
  }
});

/** A fresh-probing form on Local with Claude chosen, and the means to answer its requests. */
function probedForm(hosts: readonly PeerUiHost[], cols = COLS, rows = ROWS): {
  form: Form;
  answer(result: Parameters<SidebarController["settleNewFormNativeRefresh"]>[1]): void;
  requests(): number;
  created(): SidebarAction[];
} {
  const form = new Form([], { freshNativeTargets: true, nativeCliTargets: TARGETS }, cols, rows);
  const requests = (): Extract<SidebarAction, { type: "new-form-native-refresh" }>[] => form.actions.flatMap((action) =>
    action.type === "new-form-native-refresh" ? [action] : []);
  const answer = (result: Parameters<SidebarController["settleNewFormNativeRefresh"]>[1]): void => {
    assert.equal(form.controller.settleNewFormNativeRefresh(requests().at(-1)!.refreshId, result), true);
  };
  form.send(ESC); // reopen, so this form's own Local request is recorded
  void form.controller.render(40, 20);
  form.send(ENTER);
  form.texts();
  answer({ kind: "local", targets: TARGETS });
  form.setHosts(hosts);
  form.send("/srv/work");
  form.focusHost().send(TAB, DOWN);
  form.texts();
  return {
    form, answer, requests: () => requests().length,
    created: () => form.sent().filter((action) => action.type.startsWith("create")),
  };
}
const PROBED: Partial<PeerUiHost> = {
  nativeCli: { supported: true, targets: [{ id: "claude", backend: "claude", label: "Claude Code (default)" }], availability: "probed" },
};

test("a check that failed offers nothing: Pi is selected if it can be, otherwise nothing, and it is not repeated", () => {
  for (const createSupported of [true, false]) {
    const { form, answer, requests, created } = probedForm([host("lab-a", "Lab Alpha", { ...PROBED, createSupported })]);
    form.focusHost().send(RIGHT);
    const before = requests();
    answer({ kind: "unavailable" });
    const text = form.texts().join(" ").replace(/\s+/gu, " ");
    assert.ok(text.includes(`${createSupported ? "Provider changed to Pi" : "Choose a provider"}: `
      + "Claude Code (default) was not available on Lab Alpha"), text);
    if (!createSupported) assert.match(form.line("Provider"), /\[ choose /u);
    form.send(ESC, ENTER);
    form.settle();
    form.send(ENTER);
    assert.deepEqual(created().map((action) => action.type), createSupported ? ["create-on-peer"] : []);
    assert.equal(requests(), before);
  }
});

test("a selection outlives a dropped connection, a restarted owner, and a host that cannot say, but not a withdrawal", () => {
  const alpha = (over: Partial<PeerUiHost> = {}): PeerUiHost => host("lab-a", "Lab Alpha", { ...PROBED, createSupported: true, ...over });
  // This is how the coordinator describes a lost connection: no Pi create and no catalog.
  const down = alpha({ state: "disconnected", createSupported: false, nativeCli: undefined });
  for (const kind of ["claude", "pi"] as const) {
    for (const run of ["run-a", "run-b"]) {
      const { form, answer, requests, created } = probedForm([alpha()]);
      if (kind === "pi") form.send(UP);
      form.focusHost().send(RIGHT);
      answer({ kind: "remote", hostRunId: "run-a" });
      form.send(ESC);
      const before = requests();
      form.setHosts([down]);
      if (kind === "claude") assert.match(form.line("Provider"), /Claude Code \(default\) \(checking\)/u);
      form.settle();
      form.send(ENTER, ENTER);
      assert.deepEqual(created(), [], "nothing is sent to a host that is gone");
      const roster = alpha().roster;
      form.setHosts([alpha({ roster: { ...roster, hostRunId: run } })]);
      assert.equal(requests() - before, run === "run-a" ? 0 : 1, "each owner run is checked once");
      if (run === "run-b") answer({ kind: "remote", hostRunId: "run-b" });
      form.setHosts([alpha({ roster: { ...roster, hostRunId: run } })]);
      assert.equal(requests() - before, run === "run-a" ? 0 : 1);
      assert.match(form.line("Provider"), kind === "pi" ? /\[ Pi / : /\[ Claude Code \(default\) +\]/u);
      form.settle();
      form.send(ENTER);
      const [create] = created();
      assert.ok(create?.type === (kind === "pi" ? "create-on-peer" : "create-native-on-peer"));
      assert.equal(create.hostRunId, run);
    }
  }
  const { form, answer, created } = probedForm([alpha()]);
  form.focusHost().send(RIGHT);
  answer({ kind: "remote", hostRunId: "run-a" });
  form.send(ESC);
  form.settle();
  form.setHosts([alpha({ nativeCli: { ...PROBED.nativeCli!, targets: [{ id: "codex", backend: "codex", label: "Codex CLI (default)" }] } })]);
  form.send(ENTER, ENTER);
  assert.deepEqual(created(), [], "the frame that named Claude creates nothing");
  assert.match(form.line("Provider"), /\[ Pi /u);
  form.settle();
  form.send(ENTER);
  assert.equal(created()[0]?.type, "create-on-peer", "one press creates what is drawn, without cycling first");
});

test("after any sequence of availability changes the drawn provider follows the one rule and is what Create sends", () => {
  type Offer = {
    readonly pi: boolean; readonly claude: boolean; readonly up: boolean;
    readonly roster: "current" | "stale" | "never"; readonly run: string | null;
  };
  const both: Offer = { pi: true, claude: true, up: true, roster: "current", run: "run-a" };
  const events: readonly (Offer | "answer" | "fail" | "leave and return")[] = [
    both, { ...both, claude: false }, { ...both, pi: false }, { ...both, pi: false, claude: false }, { ...both, run: "run-b" },
    { pi: false, claude: false, up: false, roster: "stale", run: "run-a" },
    { ...both, claude: false, roster: "stale" }, // a connected host between two observations
    { pi: false, claude: false, up: true, roster: "never", run: null }, // a new connection's handshake
    "answer", "fail", "leave and return",
  ];
  const described = (offer: Offer): PeerUiHost => host("lab-a", "Lab Alpha", {
    state: offer.up ? "connected" : "disconnected",
    createSupported: offer.pi,
    nativeCli: { supported: true, availability: "probed", targets: offer.claude ? PROBED.nativeCli!.targets : [] },
    roster: { ...host("lab-a", "Lab Alpha").roster, state: offer.roster, hostRunId: offer.run },
  });
  const sequences = events.flatMap((a) => events.flatMap((b) => events.map((c) => [a, b, c])));
  for (const start of ["Claude", "Pi"] as const) {
    for (const sequence of sequences) {
      const name = `${start}: ${JSON.stringify(sequence)}`;
      const { form, requests, created } = probedForm([described(both)]);
      if (start === "Pi") form.send(UP);
      form.focusHost().send(RIGHT);
      // An independent model of the rule: what is offered, what is known, and what stays selected.
      let offer = both;
      let check: { run: string | null; state: "pending" | "answered" | "failed" } = { run: "run-a", state: "pending" };
      let selected = start as "Claude" | "Pi" | "choose";
      let asked = 0;
      const base = requests();
      const current = (): boolean => offer.up && offer.roster === "current";
      const known = (): boolean => offer.up && check.state !== "pending" && check.run === offer.run
        && (current() || check.state === "failed");
      const claudeOffered = (): boolean => current() && offer.claude && check.state === "answered" && check.run === offer.run;
      const offered = (): boolean => selected === "Claude" ? claudeOffered() : selected === "Pi" && offer.pi;
      const apply = (): void => {
        if (current() && check.state !== "pending" && check.run !== offer.run) {
          check = { run: offer.run, state: "pending" };
          asked += 1;
        }
        if (!offered() && (selected === "choose" || known())) selected = offer.pi ? "Pi" : "choose";
      };
      for (const event of sequence) {
        if (typeof event === "object") {
          offer = event;
          form.setHosts([described(offer)]);
        } else if (event === "leave and return") {
          if (!offer.up) continue; // a host that is gone cannot be chosen again
          form.focusHost().send(LEFT, RIGHT);
          if (selected === "choose") selected = "Pi"; // Local always starts Pi
          check = { run: offer.run, state: "pending" };
          asked += 2; // Local, then the host
        } else {
          const request = form.actions.filter((action) => action.type === "new-form-native-refresh").at(-1);
          assert.ok(request?.type === "new-form-native-refresh");
          const pending = check.state === "pending";
          const run = check.run ?? "run-a";
          assert.equal(form.controller.settleNewFormNativeRefresh(request.refreshId,
            event === "answer" ? { kind: "remote", hostRunId: run } : { kind: "unavailable" }), pending, name);
          if (pending) check = event === "answer" ? { run, state: "answered" } : { ...check, state: "failed" };
        }
        apply();
      }
      assert.equal(requests() - base, asked, `${name}: one check per owner run`);
      const line = form.texts().find((text) => /^[> ] Provider /u.test(text)) ?? "";
      if (selected === "Pi" && offered() && !claudeOffered()) assert.equal(line, "", name);
      else {
        const label = selected === "Claude" ? "Claude Code (default)" : selected;
        assert.ok(line.includes(`[ ${label}${selected === "choose" || offered() ? "" : " (checking)"} `), `${name}: ${line}`);
      }
      // "(checking)" always ends: a check is running, or the host has yet to connect or be observed.
      if (selected !== "choose" && !offered()) {
        assert.ok(check.state === "pending" || !offer.up || check.run !== offer.run || check.state === "answered", name);
      }
      form.send(ESC);
      if (!form.line("Path").startsWith(">")) form.send(ESC);
      form.settle();
      form.send(ENTER, ENTER);
      assert.deepEqual(created().map((action) => action.type).filter(() => offer.run !== null),
        offered() ? [selected === "Claude" ? "create-native-on-peer" : "create-on-peer"] : [], name);
    }
  }
});

test("a screen that still names the old session kind never creates Pi", () => {
  for (const target of ["remote", "local"] as const) {
    const { form, answer, created } = probedForm([host("lab-a", "Lab Alpha", target === "local" ? PROBED : {})]);
    form.focusHost().send(RIGHT);
    if (target === "local") {
      answer({ kind: "remote", hostRunId: "run-a" });
      form.send(LEFT);
    }
    form.send(ESC);
    assert.match(form.line("Provider"), /\(checking\)/u);
    form.texts();
    if (target === "remote") form.settle();
    answer(target === "local" ? { kind: "local", targets: [] } : { kind: "remote", hostRunId: "run-a" });
    form.send(ENTER, ENTER);
    assert.deepEqual(created(), [], `${target}: the new screen was not drawn yet`);
    form.texts();
    form.send(ENTER, ENTER);
    assert.deepEqual(created(), [], `${target}: drawn is not yet written`);
    form.settle();
    form.send(ENTER);
    assert.equal(created()[0]?.type, target === "local" ? "create" : "create-on-peer");
  }
});

test("a receipt from before the reset never creates Pi, even where no Provider line fits", () => {
  const { form, answer, created } = probedForm([host("lab-a", "Lab Alpha")]);
  form.focusHost().send(RIGHT);
  form.rows = 7;
  assert.equal(form.line("Provider"), "");
  form.send(ESC);
  form.settle();
  answer({ kind: "remote", hostRunId: "run-a" });
  form.rows = 8; // the notice needs a row
  form.texts();
  form.rows = 7;
  form.controller.render(form.cols, form.rows);
  form.send(ENTER, ENTER);
  assert.deepEqual(created(), []);
});

test("a check that failed once answers for its owner run, however the connection went", () => {
  const { form, answer, requests } = probedForm([host("lab-a", "Lab Alpha", PROBED)]);
  const down = host("lab-a", "Lab Alpha", { state: "disconnected", createSupported: false });
  form.focusHost().send(RIGHT);
  const before = requests();
  form.setHosts([down]);
  answer({ kind: "unavailable" });
  assert.match(form.line("Provider"), /Claude Code \(default\) \(checking\)/u, "nothing is known of a host that is gone");
  for (let round = 0; round < 3; round += 1) {
    form.setHosts([host("lab-a", "Lab Alpha", PROBED)]);
    assert.match(form.texts().join(" ").replace(/\s+/gu, " "), /! Provider changed to Pi: Claude Code \(default\) was not available/u);
    form.setHosts([down]);
    assert.match(form.line("Provider "), /\[ Pi \(checking\) /u);
  }
  assert.equal(requests(), before, "a connection that keeps dropping is not checked over and over");
  // Choosing the host again asks again, even when the failed check left its roster stale.
  form.setHosts([host("lab-a", "Lab Alpha", { ...PROBED, roster: { ...down.roster, state: "stale" } })]);
  form.send(LEFT, RIGHT);
  assert.equal(requests(), before + 2);
  answer({ kind: "unavailable" });
  assert.doesNotMatch(form.texts().join("\n"), /\(checking\)/u);
});

test("a refusal goes away with its reason, and the provider change it follows does not", () => {
  const { form, answer } = probedForm([host("lab-a", "Lab Alpha", PROBED)]);
  const text = (): string => form.texts().join(" ").replace(/\s+/gu, " ");
  form.focusHost().send(RIGHT);
  answer({ kind: "unavailable" });
  form.send(ESC);
  form.setHosts([host("lab-a", "Lab Alpha", { ...PROBED, state: "disconnected", createSupported: false })]);
  form.settle();
  form.send(ENTER, ENTER);
  assert.match(text(), /! Still checking whether Lab Alpha offers Pi; nothing was sent; Provider changed to Pi/u);
  form.setHosts([host("lab-a", "Lab Alpha", PROBED)]);
  assert.match(text(), /! Provider changed to Pi: Claude Code \(default\) was not available on Lab Alpha/u);
  assert.doesNotMatch(text(), /Still checking/u);
});

test("a check asked while the roster is between observations is answered by the run it finds", () => {
  const { form, answer, requests, created } = probedForm([host("lab-a", "Lab Alpha", PROBED)]);
  form.focusHost().send(RIGHT);
  // The first check's own resync leaves the roster stale; the operator leaves and comes back meanwhile.
  form.setHosts([host("lab-a", "Lab Alpha", { roster: { ...host("lab-a", "Lab Alpha").roster, state: "stale" } })]);
  form.send(LEFT, RIGHT);
  const before = requests();
  form.setHosts([host("lab-a", "Lab Alpha", PROBED)]);
  answer({ kind: "remote", hostRunId: "run-a" });
  assert.equal(requests(), before, "no further check is needed");
  assert.match(form.line("Provider"), /\[ Claude Code \(default\) +\]/u);
  form.send(ESC);
  form.settle();
  form.send(ENTER, ENTER);
  assert.equal(created()[0]?.type, "create-native-on-peer");
});

test("another error never swallows the news that the provider changed", () => {
  const form = new Form([host("lab-a", "Lab Alpha", { createWorkspaceSupported: false })], { nativeCliTargets: TARGETS });
  form.send("/srv/work");
  form.focusHost().send(TAB, DOWN, TAB, DOWN); // Claude, Create directory
  assert.match(form.line("Workspace"), /Create directory/u);
  form.focusHost().send(RIGHT);
  const text = (): string => form.texts().join(" ").replace(/\s+/gu, " ");
  assert.match(text(), /! Lab Alpha cannot create a missing workspace directory/u);
  form.send(TAB, DOWN);
  assert.equal(form.line("Workspace"), "", "the default needs no line on this host");
  assert.match(text(), /! Provider changed to Pi: Claude Code \(default\) was not available on Lab Alpha/u);
});

test("a provider changed by key creates only from a form written with it", () => {
  const { form, answer, created } = probedForm([host("lab-a", "Lab Alpha", PROBED)]);
  form.focusHost().send(RIGHT);
  answer({ kind: "remote", hostRunId: "run-a" });
  form.focusHost().send(TAB);
  form.settle(); // the written form names Claude
  form.send(UP, ESC, ENTER, ENTER);
  assert.deepEqual(created(), []);
  form.settle();
  form.send(ENTER);
  assert.equal(created()[0]?.type, "create-on-peer");
});

test("a notice asking for a provider never hides the Provider line", () => {
  for (const [cols, rows] of [[40, 11], [60, 10], [87, 9], [24, 13]] as const) {
    const { form, answer } = probedForm([host("lab-a", "Lab Alpha", { ...PROBED, createSupported: false })], cols, rows);
    form.focusHost().send(RIGHT);
    answer({ kind: "unavailable" });
    assert.match(form.line("Provider"), /choose/u, `${cols}x${rows}: ${form.texts().join("\n")}`);
  }
});

test("the reset notice stays readable in a narrow pane and never costs a short one its form", () => {
  for (const [cols, rows] of [[40, 14], [40, 10], [24, 14], [24, 9]] as const) {
    const { form, answer } = probedForm([host("lab-a", "Lab Alpha")], cols, rows);
    form.focusHost().send(RIGHT);
    answer({ kind: "remote", hostRunId: "run-a" });
    const text = form.texts().join(" ").replace(/\s+/gu, " ");
    assert.match(text, /! Provider changed/u, `${cols}x${rows}: ${text}`);
    assert.ok(text.includes(CREATE_LABEL), `${cols}x${rows}: ${text}`);
    if (rows === 14) assert.match(text, /Claude Code \(default\) was not available on Lab Alpha/u);
  }
});
