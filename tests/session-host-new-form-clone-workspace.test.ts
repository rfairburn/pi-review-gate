/**
 * Focused regressions for the New form's default-off "Clone Git repository"
 * choice (#857 terminal UI slice).
 *
 * The Git clone choice is a third creation method beside Use existing (both
 * boxes off) and the #493 "Create missing workspace directory" box: it is OFF
 * at every form opening, drawn directly below the directory checkbox for a
 * Host that supports cloning (Local only while Main supplied the managed
 * startup fact; a remote destination only while its coordinator reports
 * `cloneWorkspaceSupported`), and it opens one Git URL row plus one optional
 * branch-or-tag row edited as plain single-line text — never path editing.
 * One request carries ONE creation intent: the two boxes exclude each other.
 * A checked clone choice rides the exact written frame that drew its box
 * checked AND both field rows into the local create, the remote Pi create,
 * and the remote native create; every non-clone submission keeps its exact
 * existing action shape, and the requester's workspace text is never touched.
 *
 * These tests drive the real `SidebarController` with the real pinned native
 * field (or a deterministic budget stand-in where a layout-suppressed field
 * row is needed), and settle writer receipts exactly the way Main does.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "pi-session-host-tui";

import type { SessionHostFieldRender, SessionHostFieldSubmission } from "../src/session-host/field-editor";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import { cloneFailureNotice } from "../src/session-host/workspace-creation";
import {
  CLONE_WORKSPACE_INVALID_NOTICE,
  CLONE_WORKSPACE_NOT_DRAWN_NOTICE,
  CREATE_ON_PEER_UNCERTAIN_NOTICE,
  CREATE_ON_PEER_UNWRITTEN_NOTICE,
  SIDEBAR_GENERATED_SGR_ALLOWLIST,
  cloneWorkspaceUnsupportedNotice,
  type SidebarAction,
  type SidebarControllerOptions,
  type SidebarFieldFactoryOptions,
  type SidebarFieldFactoryResult,
  type SidebarItem,
  type SidebarNativeCliTarget,
  SidebarController,
} from "../src/session-host/sidebar";

const SGR_PATTERN = /\x1b\[[0-9;]*m/g;
const ENTER = "\r";
const ALT_LEFT = "\x1b[1;3D";
const SHIFT_TAB = "\x1b[Z";
const TAB = "\t";
const DOWN = "\x1b[B";
const SPACE = " ";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

const COLS = 87;
const ROWS = 20;
const CLONE_OFF = "  [ ] Clone Git repository";
const CLONE_ON = "  [x] Clone Git repository";
const CLONE_OFF_FOCUSED = "> [ ] Clone Git repository";
const CLONE_ON_FOCUSED = "> [x] Clone Git repository";
const CLONE_CAPTION = "Clone Git repository";
const URL_PREFIX = " Git URL: ";
const BRANCH_PREFIX = " Branch or tag (optional): ";
const URL_PREFIX_FOCUSED = "> Git URL: ";
const BRANCH_PREFIX_FOCUSED = "> Branch or tag (optional): ";

const TARGETS: readonly SidebarNativeCliTarget[] = [
  { id: "claude", backend: "claude", label: "Claude Code (default)" },
];

interface Harness {
  controller: SidebarController;
  actions: SidebarAction[];
  baseline: number;
  send(data: string): void;
  focusedActions(): SidebarAction[];
}

function makeItem(id: string): SidebarItem {
  return {
    id,
    label: `label-${id}`,
    workspace: `/ws/${id}`,
    agentDir: `/agents/${id}`,
    lifecycle: "alive",
    busy: false,
    pendingInput: false,
    inputSurface: false,
    activity: [],
  };
}

function makeController(options: SidebarControllerOptions = {}): Harness {
  const actions: SidebarAction[] = [];
  const controller = new SidebarController({
    workspaceBasePath: join(process.cwd(), ".pi-session-host-test-missing-workspace"),
    initialVisible: false,
    ...options,
    onAction: (action: SidebarAction) => actions.push(action),
  });
  const harness: Harness = {
    controller,
    actions,
    baseline: 0,
    send: (data: string) => controller.handleInput(data),
    focusedActions: () => actions.slice(harness.baseline).filter((action) => action.type !== "forward"),
  };
  return harness;
}

/** Open the ordinary New form (the roster's default New row) and draw it once. */
function newForm(options: SidebarControllerOptions = {}): Harness {
  const harness = makeController(options);
  harness.controller.updateItems([makeItem("a")]);
  harness.send(ALT_LEFT);
  void harness.controller.render(40, 20);
  harness.send(ENTER);
  assert.equal(harness.controller.focus, "form");
  void paneTexts(harness);
  harness.baseline = harness.actions.length;
  return harness;
}

function paneTexts(harness: Harness, cols = COLS, rows = ROWS): string[] {
  const rendered = harness.controller.render(cols, rows);
  for (const line of rendered.lines) {
    for (const sgr of line.match(SGR_PATTERN) ?? []) {
      assert.ok(SIDEBAR_GENERATED_SGR_ALLOWLIST.has(sgr.slice(2, -1)),
        `unexpected generated SGR ${JSON.stringify(sgr)} in ${JSON.stringify(line)}`);
    }
    const text = line.replace(SGR_PATTERN, "");
    assert.ok(!text.includes("\x1b"), `raw ESC outside generated SGR: ${JSON.stringify(line)}`);
    assert.ok(visibleWidth(text) <= cols, `rendered row wider than the pane: ${JSON.stringify(line)}`);
  }
  return rendered.lines.map((line) => line.replace(SGR_PATTERN, "").replace(/\s+$/u, ""));
}

function rowOf(texts: readonly string[], predicate: (line: string) => boolean): number {
  return texts.findIndex(predicate);
}

function cloneRow(texts: readonly string[]): number {
  return rowOf(texts, (line) => /^\s*>? \[[ x]\] Clone Git repository/.test(line));
}

function urlRow(texts: readonly string[]): number {
  return rowOf(texts, (line) => line.startsWith(URL_PREFIX.trimEnd()) || line.startsWith(URL_PREFIX_FOCUSED.trimEnd()));
}

function branchRow(texts: readonly string[]): number {
  return rowOf(texts, (line) => line.startsWith(BRANCH_PREFIX.trimEnd()) || line.startsWith(BRANCH_PREFIX_FOCUSED.trimEnd()));
}

/** Give the currently drawn New form the writer receipt Main would report. */
function settleNewForm(harness: Harness, cols = COLS, rows = ROWS): void {
  void paneTexts(harness, cols, rows);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.ok(drawn !== undefined, "the drawn New form must be capturable");
  assert.equal(harness.controller.settleCreateFormRender(drawn!.renderToken), true);
}

function showsNotice(texts: readonly string[], fragment: string): boolean {
  return texts.join(" ").replace(/\s+/gu, " ").includes(fragment.slice(0, 30));
}

function peerHost(id: string, label: string, overrides: Partial<PeerUiHost> = {}): PeerUiHost {
  return {
    id, label, host: "10.0.0.5", port: 8443, state: "connected", fingerprint: null,
    message: null, reconnectSuppressed: false, previouslyConnected: true,
    roster: { state: "current", rows: [], hostRunId: "run-a" },
    ...overrides,
  };
}

function peerSnapshot(hosts: readonly PeerUiHost[]): PeerUiSnapshot {
  return {
    revision: 1, status: "ready", settings: null, identityFingerprint: null,
    listener: { state: "off", host: null, port: null, message: null },
    hosts, trustedPeers: [], consents: [], notice: null,
  };
}

/** A connected owner that supports Pi creation, directory creation and Git clone. */
function cloningHost(id = "lab-a", label = "Lab Alpha", overrides: Partial<PeerUiHost> = {}): PeerUiHost {
  return {
    ...peerHost(id, label),
    createWorkspaceSupported: true,
    cloneWorkspaceSupported: true,
    createSupported: true,
    ...overrides,
  };
}

/** Walk Shift+Tab from the workspace editor to the clone checkbox. */
function focusCloneCheckbox(harness: Harness): void {
  harness.send(SHIFT_TAB); // Provider (when drawn) or Host
  let texts = paneTexts(harness);
  if (!texts.some((line) => line.startsWith("> Host:"))) {
    harness.send(SHIFT_TAB); // Provider -> Host
    texts = paneTexts(harness);
    assert.ok(texts.some((line) => line.startsWith("> Host:")), JSON.stringify(texts));
  }
  harness.send(SHIFT_TAB); // wraps to the bottom of the drawn order
  texts = paneTexts(harness);
  assert.equal(texts[cloneRow(texts)], CLONE_OFF_FOCUSED, `the clone box did not take the focus: ${JSON.stringify(texts)}`);
}

/** Select the n-th remote destination on the Host line and return to the editor. */
function chooseRemoteHost(harness: Harness, steps = 1): void {
  harness.send(SHIFT_TAB);
  const texts = paneTexts(harness);
  if (!texts.some((line) => line.startsWith("> Host:"))) harness.send(SHIFT_TAB);
  for (let step = 0; step < steps; step += 1) harness.send(DOWN);
  harness.send(TAB);
  if (paneTexts(harness).some((line) => line.startsWith("> Provider:"))) harness.send(TAB);
  void paneTexts(harness);
}

// ---------------------------------------------------------------------------
// Default off; the ordinary form is untouched.
// ---------------------------------------------------------------------------

test("without the managed startup fact no clone row is drawn and the ordinary form is unchanged", () => {
  const harness = newForm();
  harness.send("/workspace");
  const texts = paneTexts(harness);
  assert.equal(cloneRow(texts), -1, "Local offers no clone choice while Main has not enabled the fact");
  assert.equal(urlRow(texts), -1);
  assert.equal(branchRow(texts), -1);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [{ type: "create", requestId: 1, workspace: "/workspace" }],
    "an ordinary submission keeps the exact existing create action");
});

test("the clone box is off at every opening, drawn below the directory box, and opens both field rows", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  let texts = paneTexts(harness);
  assert.equal(texts[cloneRow(texts)], CLONE_OFF, JSON.stringify(texts));
  assert.equal(urlRow(texts), -1, "the field rows appear only while the choice is checked");
  assert.equal(branchRow(texts), -1);

  focusCloneCheckbox(harness);
  harness.send(SPACE);
  texts = paneTexts(harness);
  assert.equal(texts[cloneRow(texts)], CLONE_ON,
    "checking the box moves the keyboard into the URL row, which takes the marker");
  assert.ok(texts[urlRow(texts)]!.startsWith(URL_PREFIX_FOCUSED.trimEnd()), JSON.stringify(texts));
  assert.ok(urlRow(texts) > cloneRow(texts), `the URL row must follow the checkbox: ${JSON.stringify(texts)}`);
  assert.ok(branchRow(texts) > urlRow(texts), `the branch row must follow the URL row: ${JSON.stringify(texts)}`);

  // Reopen: never remembered.
  harness.send(SHIFT_TAB); // URL field -> clone checkbox
  harness.send(SHIFT_TAB); // clone checkbox -> directory box
  harness.send(SHIFT_TAB); // directory box -> workspace editor
  harness.send("\x1b"); // a fresh Escape in the editor cancels the form
  void harness.controller.render(40, 20);
  harness.send(ENTER);
  assert.equal(harness.controller.focus, "form");
  texts = paneTexts(harness);
  assert.equal(texts[cloneRow(texts)], CLONE_OFF, "a reopened New form is off again");
  assert.equal(urlRow(texts), -1);
  assert.deepEqual(harness.focusedActions().filter((action) => action.type !== "visibility"), [],
    "toggling and leaving the checkbox emitted nothing");
});

// ---------------------------------------------------------------------------
// Editing: plain single-line text, exact destination, workspace untouched.
// ---------------------------------------------------------------------------

test("URL and branch are plain text rows; the workspace draft and its text are never touched", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checking enters the URL field
  harness.send("https://example.com/team/repo.git");
  let texts = paneTexts(harness);
  assert.ok(texts[urlRow(texts)]!.startsWith(URL_PREFIX_FOCUSED.trimEnd())
    && texts[urlRow(texts)]!.includes("https://example.com/team/repo.git"), JSON.stringify(texts));
  assert.ok(texts.some((line) => line.startsWith("> Workspace: /srv/repo")),
    "the workspace row still shows exactly the operator's own text");
  // The branch row takes an optional value through the same plain editor.
  harness.send(TAB);
  harness.send("v1.2.3");
  texts = paneTexts(harness);
  assert.ok(texts[branchRow(texts)]!.startsWith(BRANCH_PREFIX_FOCUSED.trimEnd())
    && texts[branchRow(texts)]!.includes("v1.2.3"), JSON.stringify(texts));
  // A paste belongs to the field being typed in, never the hidden workspace editor.
  harness.send(`${PASTE_START}feature/x${PASTE_END}`);
  texts = paneTexts(harness);
  assert.ok(texts[branchRow(texts)]!.includes("feature/x"), JSON.stringify(texts));
  assert.ok(texts.some((line) => line.startsWith("> Workspace: /srv/repo")),
    "the workspace text is still exactly what the operator typed");
  assert.deepEqual(harness.focusedActions(), [], "editing clone fields never submits anything");
});

test("the two creation boxes exclude each other: one request, one creation intent", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  // Check the directory box first, then the clone box: the directory box clears.
  harness.send(SHIFT_TAB); // Host
  harness.send(SHIFT_TAB); // wrap: branch/clone box... clone is supported, so the clone box is the bottom
  harness.send(SHIFT_TAB); // clone box -> directory box
  let texts = paneTexts(harness);
  assert.ok(texts.some((line) => line.startsWith("> [ ] Create missing workspace directory")), JSON.stringify(texts));
  harness.send(SPACE);
  texts = paneTexts(harness);
  assert.ok(texts.some((line) => line.includes("[x] Create missing workspace directory")), JSON.stringify(texts));
  harness.send(TAB); // -> clone box
  harness.send(SPACE);
  texts = paneTexts(harness);
  assert.equal(texts[cloneRow(texts)], CLONE_ON, JSON.stringify(texts));
  assert.ok(texts.some((line) => line.includes("[ ] Create missing workspace directory")),
    "checking the clone box cleared the directory box");
  // And back the other way: URL field -> clone checkbox -> directory box.
  harness.send(SHIFT_TAB);
  harness.send(SHIFT_TAB);
  harness.send(SPACE);
  texts = paneTexts(harness);
  assert.ok(texts.some((line) => line.includes("[x] Create missing workspace directory")), JSON.stringify(texts));
  assert.equal(texts[cloneRow(texts)], CLONE_OFF, "checking the directory box cleared the clone box and its rows");
  assert.equal(urlRow(texts), -1);
});

// ---------------------------------------------------------------------------
// Local submission: the exact clone request rides the exact written frame.
// ---------------------------------------------------------------------------

test("a local clone submission carries createWorkspace {clone:{url,branch}} with the written frame", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  harness.send(TAB);
  harness.send("v1.2.3");
  // Not yet written: nothing is sent, and nothing is downgraded to an ordinary create.
  void paneTexts(harness);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "an unwritten checked frame sends nothing");
  assert.ok(showsNotice(paneTexts(harness), CREATE_ON_PEER_UNWRITTEN_NOTICE));

  settleNewForm(harness);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.equal(drawn?.hostKind, "local");
  assert.deepEqual(drawn?.createWorkspace, { clone: { url: "https://example.com/team/repo.git", branch: "v1.2.3" } },
    "the written frame records the drawn clone choice exactly");
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  const action = actions[0] as Extract<SidebarAction, { type: "create" }>;
  assert.equal(action.type, "create");
  assert.equal(action.workspace, "/srv/repo", "the exact destination folder travels unchanged");
  assert.deepEqual(action.createWorkspace, { clone: { url: "https://example.com/team/repo.git", branch: "v1.2.3" } });
  assert.equal(action.formGeneration, drawn!.formGeneration);
  assert.equal(action.renderToken, drawn!.renderToken);

  const stillCurrent = (createWorkspace?: true | { clone: { url: string; branch?: string } }): boolean =>
    harness.controller.createStillCurrent({
      requestId: action.requestId,
      formGeneration: drawn!.formGeneration,
      workspace: "/srv/repo",
      ...(createWorkspace === undefined ? {} : { createWorkspace }),
    });
  assert.equal(stillCurrent(action.createWorkspace as { clone: { url: string; branch?: string } }), true,
    "the pending cloning request owns the form");
  assert.equal(stillCurrent(true), false, "a proof for the other intent never holds");
  assert.equal(stillCurrent(), false, "a proof that dropped the intent never holds");
  assert.equal(stillCurrent({ clone: { url: "https://example.com/team/repo.git" } }), false,
    "a proof that dropped the branch never holds");
});

test("an omitted branch travels as no branch at all; an SSH scp URL travels verbatim", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("git@github.com:team/repo.git");
  settleNewForm(harness);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.deepEqual(drawn?.createWorkspace, { clone: { url: "git@github.com:team/repo.git" } });
  harness.send(ENTER);
  const action = harness.focusedActions()[0] as Extract<SidebarAction, { type: "create" }>;
  assert.deepEqual(action.createWorkspace, { clone: { url: "git@github.com:team/repo.git" } },
    "branch omitted means the Git default — no empty branch field travels");
  const proof = (createWorkspace: unknown): boolean =>
    harness.controller.createStillCurrent({
      requestId: action.requestId,
      formGeneration: action.formGeneration!,
      workspace: "/srv/repo",
      createWorkspace: createWorkspace as true | { clone: { url: string; branch?: string } },
    });
  assert.equal(proof({ clone: { url: "git@github.com:team/repo.git" } }), true,
    "the emitted request still owns the form");
  assert.equal(proof({ clone: { url: "git@github.com:team/repo.git", branch: "" } }), false,
    "an explicit empty branch is not the exact issued request");
  assert.equal(proof({ clone: { url: "git@github.com:team/repo.git", extra: "x" } }), false,
    "an extra clone key is not the exact issued request");
});

// ---------------------------------------------------------------------------
// Refusals: invalid text, stale drafts, and hidden field rows.
// ---------------------------------------------------------------------------

test("a malformed URL is refused with fixed text; it is never echoed, trimmed, or downgraded", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("not a url");
  settleNewForm(harness);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "an invalid clone request sends nothing");
  const texts = paneTexts(harness);
  assert.ok(showsNotice(texts, CLONE_WORKSPACE_INVALID_NOTICE), JSON.stringify(texts));
  assert.ok(texts[urlRow(texts)]!.includes("not a url"), "the draft survives untouched for correction");
  assert.ok(!texts.join("\n").includes("not a url\n!"), "the notice never echoes the draft");

  // Inline credentials are refused too — no secret-bearing URL ever travels.
  const harness2 = newForm({ cloneWorkspaceSupported: true });
  harness2.send("/srv/repo");
  focusCloneCheckbox(harness2);
  harness2.send(SPACE);
  harness2.send("https://user:secret@example.com/team/repo.git");
  settleNewForm(harness2);
  harness2.send(ENTER);
  assert.deepEqual(harness2.focusedActions(), [], "a URL with inline credentials sends nothing");
  assert.ok(showsNotice(paneTexts(harness2), CLONE_WORKSPACE_INVALID_NOTICE));
});

test("editing a clone draft after the written frame retires the receipt", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  // A later edit mints a new unwritten token: the old receipt authorizes nothing.
  harness.send("/extra");
  void paneTexts(harness);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "nothing rides the receipt of the earlier text");
  assert.ok(showsNotice(paneTexts(harness), CREATE_ON_PEER_UNWRITTEN_NOTICE));
});

/** A deterministic field that fills its whole render budget when `full` is set. */
class BudgetField {
  readonly budgets: string[] = [];
  full = false;
  private text: string;
  constructor(initialText: string, private readonly onSubmit: (submission: SessionHostFieldSubmission) => void) {
    this.text = initialText;
  }
  handleInput(data: string): void {
    if (data === ENTER) {
      this.onSubmit({ text: this.text, value: this.text, source: "typed" });
      return;
    }
    if (!data.startsWith("\x1b") && data !== "\t") this.text += data;
  }
  getValue(): string { return this.text; }
  dispose(): void { /* owns nothing */ }
  render(cols: number, rows: number): SessionHostFieldRender {
    this.budgets.push(`${cols}x${rows}`);
    const count = this.full ? Math.max(3, rows) : 3;
    const lines = ["─".repeat(cols), `${this.text}`.padEnd(cols).slice(0, cols)];
    while (lines.length < count - 1) lines.push(" ".repeat(cols));
    lines.push("─".repeat(cols));
    return { lines, cursor: { column: 1, row: 1, visible: true }, contentRow: 1 };
  }
}

function budgetNewForm(): { harness: Harness; fields: Map<string, BudgetField>; primary: () => BudgetField } {
  const fields = new Map<string, BudgetField>();
  const harness = newForm({
    cloneWorkspaceSupported: true,
    createTextField: (options: SidebarFieldFactoryOptions): SidebarFieldFactoryResult => {
      const field = new BudgetField(options.initialText ?? "", options.onSubmit);
      fields.set(options.purpose ?? "primary", field);
      return { field: field as unknown as SidebarFieldFactoryResult["field"] };
    },
  });
  return { harness, fields, primary: () => fields.get("primary")! };
}

test("a clone choice whose field rows this pane cannot fit is never submitted", () => {
  const { harness, fields, primary } = budgetNewForm();
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  fields.get("cloneUrl")!.handleInput("https://example.com/team/repo.git");
  settleNewForm(harness); // the fully drawn 87x20 frame earns its receipt
  harness.send(ENTER); // the clone request submits: a status row now exists
  assert.equal((harness.focusedActions()[0] as { type: string }).type, "create");
  harness.controller.failCreate(1, "workspace could not be opened");
  harness.baseline = harness.actions.length;
  // The same form in a short pane: the checkboxes fit but the branch row does not.
  let texts = paneTexts(harness, 87, 10);
  assert.ok(cloneRow(texts) > 0, JSON.stringify(texts));
  assert.ok(urlRow(texts) > 0, JSON.stringify(texts));
  assert.equal(branchRow(texts), -1, `a squeezed pane drew the branch row anyway: ${JSON.stringify(texts)}`);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [],
    "a clone choice with a hidden field row sends nothing, and never as another intent");
  texts = paneTexts(harness, 87, 10);
  assert.ok(showsNotice(texts, CLONE_WORKSPACE_NOT_DRAWN_NOTICE), JSON.stringify(texts));

  // A field that fills its whole budget hides the rows entirely; the intent is
  // kept, the refusal stands, and the workspace editor keeps its exact budget.
  primary().full = true;
  texts = paneTexts(harness, 87, 10);
  assert.equal(cloneRow(texts), -1, `the clone box survived a full pane: ${JSON.stringify(texts)}`);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), []);
  assert.ok(showsNotice(paneTexts(harness, 87, 10), CLONE_WORKSPACE_NOT_DRAWN_NOTICE));
  assert.ok(texts.some((line) => line.includes("Workspace: /srv/repo")),
    "the workspace row keeps its row; the one status row carries the newest refusal");
});

// ---------------------------------------------------------------------------
// Remote: Pi and native lanes carry the clone request; capability moves retire.
// ---------------------------------------------------------------------------

test("remote Pi and native clone submissions carry the clone object; ordinary ones never do", () => {
  for (const native of [false, true]) {
    const harness = newForm({ nativeCliTargets: TARGETS });
    const host = cloningHost("lab-a", "Lab Alpha", native
      ? { nativeCli: { supported: true, targets: [{ id: "claude", backend: "claude", label: "Claude (owner)" }] } }
      : {});
    harness.controller.setPeerUiSnapshot(peerSnapshot([host]));
    harness.send(SHIFT_TAB); // Provider
    harness.send(SHIFT_TAB); // Host
    harness.send(DOWN); // -> Lab Alpha
    harness.send(TAB); // Host -> Provider when the owner offers one, else editor
    if (native) {
      assert.ok(paneTexts(harness).some((line) => line.startsWith("> Provider:")));
      harness.send(DOWN); // -> the owner's advertised target
      harness.send(TAB);
    }
    harness.send("/srv/owner/new");
    // Unchecked first: the exact existing shapes, no clone field.
    settleNewForm(harness);
    harness.send(ENTER);
    let actions = harness.focusedActions();
    assert.equal(actions.length, 1, JSON.stringify(actions));
    assert.equal(actions[0]?.type, native ? "create-native-on-peer" : "create-on-peer");
    assert.equal(Object.hasOwn(actions[0]!, "createWorkspace"), false);
    harness.controller.failCreateOnPeer((actions[0] as { requestId: number }).requestId, "refused");
    harness.baseline = harness.actions.length;

    // Checked: the clone request rides the written frame that drew box and fields.
    focusCloneCheckbox(harness);
    harness.send(SPACE);
    harness.send("ssh://git@example.com:7999/team/repo.git");
    settleNewForm(harness);
    const drawn = harness.controller.captureCreateFormPresentation();
    assert.deepEqual(drawn?.createWorkspace, { clone: { url: "ssh://git@example.com:7999/team/repo.git" } });
    harness.send(ENTER);
    actions = harness.focusedActions();
    assert.equal(actions.length, 1, JSON.stringify(actions));
    const submitted = actions[0] as Extract<SidebarAction, { type: "create-on-peer" | "create-native-on-peer" }>;
    assert.equal(submitted.type, native ? "create-native-on-peer" : "create-on-peer");
    assert.deepEqual(submitted.createWorkspace, { clone: { url: "ssh://git@example.com:7999/team/repo.git" } },
      `the ${native ? "native" : "Pi"} lane carries the clone request`);
    assert.equal(submitted.renderToken, drawn!.renderToken);
    const proof = (createWorkspace?: true | { clone: { url: string } }): boolean =>
      harness.controller.createOnPeerStillCurrent({
        requestId: submitted.requestId,
        formGeneration: submitted.formGeneration,
        hostId: submitted.hostId,
        hostRunId: submitted.hostRunId,
        workspace: submitted.workspace,
        ...(createWorkspace === undefined ? {} : { createWorkspace }),
      });
    assert.equal(proof(submitted.createWorkspace as { clone: { url: string } }), true,
      "the cloning request owns the form");
    assert.equal(proof(), false, "a proof that dropped the intent never holds");
    assert.equal(proof(true), false, "a proof for the directory intent never holds");
    harness.controller.failCreateOnPeer(submitted.requestId, "refused");
  }
});

test("a clone-support change retires the receipt and fails an in-flight clone as uncertain", () => {
  const harness = newForm();
  harness.controller.setPeerUiSnapshot(peerSnapshot([cloningHost()]));
  chooseRemoteHost(harness, 1);
  harness.send("/srv/owner/new");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  const written = harness.controller.captureCreateFormPresentation()!;
  assert.deepEqual(written.createWorkspace, { clone: { url: "https://example.com/team/repo.git" } });
  // Support disappears and returns with nothing painted in between.
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  harness.controller.setPeerUiSnapshot(peerSnapshot([cloningHost()]));
  assert.equal(harness.controller.isCreateFormRenderCurrent(written.renderToken), false,
    "the frame written under the earlier observation is retired");
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "nothing is sent from the retired receipt");

  // In flight: the last-instant proof is lost the same way, as uncertainty.
  settleNewForm(harness);
  harness.send(ENTER);
  const cloneAction = harness.focusedActions()[0] as Extract<SidebarAction, { type: "create-on-peer" }>;
  assert.deepEqual(cloneAction.createWorkspace, { clone: { url: "https://example.com/team/repo.git" } });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  assert.equal(harness.controller.createOnPeerStillCurrent(cloneAction), false);
  const texts = paneTexts(harness);
  assert.ok(showsNotice(texts, CREATE_ON_PEER_UNCERTAIN_NOTICE), JSON.stringify(texts));
  assert.ok(texts[cloneRow(texts)]!.startsWith(`${CLONE_ON} (uns`),
    `the intent is kept, visibly unsupported, for an explicit retry: ${JSON.stringify(texts)}`);
});

test("an unsupported destination shows no clone box; a checked box moves with the Host and refuses", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checked on Local
  harness.send(SHIFT_TAB); // URL field -> clone checkbox
  harness.send(SHIFT_TAB); // clone checkbox -> directory box
  harness.send(SHIFT_TAB); // directory box -> workspace editor
  chooseRemoteHost(harness, 1);
  let texts = paneTexts(harness);
  const row = cloneRow(texts);
  assert.ok(row > 0, `a checked clone box was silently dropped by a Host change: ${JSON.stringify(texts)}`);
  assert.ok(texts[row]!.startsWith(`${CLONE_ON} (uns`), JSON.stringify(texts));
  assert.ok(showsNotice(texts, cloneWorkspaceUnsupportedNotice("Lab Alpha")), JSON.stringify(texts));
  settleNewForm(harness);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "an unsupported checked box sends nothing");
  texts = paneTexts(harness);
  assert.ok(showsNotice(texts, cloneWorkspaceUnsupportedNotice("Lab Alpha")), JSON.stringify(texts));
  // Clearing it clears the notice and the row. With the box checked the drawn
  // bottom is the branch field, so the ring is Host, branch, URL, clone box.
  harness.send(SHIFT_TAB); // editor -> Host
  harness.send(SHIFT_TAB); // Host -> branch field (the drawn bottom)
  harness.send(SHIFT_TAB); // branch -> URL
  harness.send(SHIFT_TAB); // URL -> clone checkbox
  assert.ok(paneTexts(harness)[cloneRow(paneTexts(harness))]!.startsWith("> [x]"));
  harness.send(SPACE);
  texts = paneTexts(harness);
  assert.equal(cloneRow(texts), -1, "an unchecked box on a Host that cannot clone is not shown");
  assert.equal(showsNotice(texts, cloneWorkspaceUnsupportedNotice("Lab Alpha")), false);
});

// ---------------------------------------------------------------------------
// Pointer: only the drawn row, its drawn state, and its drawn geometry.
// ---------------------------------------------------------------------------

test("a press on the drawn clone box toggles exactly the drawn state; anything else refuses", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  const texts = paneTexts(harness);
  const row = cloneRow(texts);
  const shown = harness.controller.captureMousePresentation();
  assert.equal(shown.activateFormCloneWorkspaceAt?.(2, row + 1, COLS, ROWS), false, "another row refuses");
  assert.equal(shown.activateFormCloneWorkspaceAt?.(2, row, COLS - 1, ROWS), false, "another geometry refuses");
  assert.equal(shown.activateFormCloneWorkspaceAt?.(2, row, COLS, ROWS), true, "the drawn box toggles");
  assert.ok(urlRow(paneTexts(harness)) > 0, "the drawn press opened the field rows");
  // The same captured presentation drew the box UNCHECKED; replaying it can
  // never flip the opposite of what that frame showed.
  assert.equal(shown.activateFormCloneWorkspaceAt?.(2, row, COLS, ROWS), false,
    "a stale presentation whose drawn state changed refuses");
  assert.equal(shown.activateFormRowAt(2, row, COLS, ROWS), false, "the form-row dispatcher refuses it too");
  const fresh = harness.controller.captureMousePresentation();
  assert.equal(fresh.activateFormRowAt(2, row, COLS, ROWS), true);
  assert.equal(paneTexts(harness)[cloneRow(paneTexts(harness))], CLONE_OFF);
  const again = harness.controller.captureMousePresentation();
  assert.equal(again.activateFormRowAt(0, row, COLS, ROWS), true, "a prefix press focuses");
  assert.equal(paneTexts(harness)[cloneRow(paneTexts(harness))], CLONE_OFF_FOCUSED);
  // The authorization identity changes with the drawn state, so Main needs a
  // new written boundary before a press can act on the toggled row.
  harness.send(SPACE);
  void paneTexts(harness);
  assert.notEqual(harness.controller.captureMousePresentation().authorizationKey, again.authorizationKey);
  assert.deepEqual(harness.focusedActions(), [], "pointer toggles submit nothing");
});

// ---------------------------------------------------------------------------
// Review pass 1 regressions: drawn proof, creation mode, strict paste,
// dispatched ownership, pointer focus handoff, refusal re-arm.
// ---------------------------------------------------------------------------

test("a width-only squeeze that hides the tag row retires the settled frame", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  harness.send(TAB);
  harness.send("v1.2.3");
  settleNewForm(harness); // 87x20: the tag is visible and the frame earns its receipt
  // Width-only squeeze: at 25 columns the branch label eats the whole row, so
  // the tag is invisible even though a row could nominally be allocated.
  const texts = paneTexts(harness, 25, 20);
  assert.equal(branchRow(texts), -1, `the squeezed pane drew a tag row anyway: ${JSON.stringify(texts)}`);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "a hidden tag never rides the squeezed frame");
  assert.ok(showsNotice(paneTexts(harness), CLONE_WORKSPACE_NOT_DRAWN_NOTICE),
    "the refusal states itself once the pane is wide enough to show a status");
  // Widened and rewritten, the very same intent submits again.
  settleNewForm(harness);
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  assert.deepEqual((actions[0] as { createWorkspace?: unknown }).createWorkspace,
    { clone: { url: "https://example.com/team/repo.git", branch: "v1.2.3" } });
});

test("a realistic multi-row URL is shown completely beside both inputs, the workspace, and the footer", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  const long = `https://example.com/${"a".repeat(80)}/tail.git`; // wraps to two rows at 87 columns
  harness.send(long);
  const texts = paneTexts(harness);
  const first = urlRow(texts);
  assert.ok(first > 0, JSON.stringify(texts));
  assert.ok(texts[first]!.startsWith("> Git URL: "), JSON.stringify(texts));
  const shown = texts[first]!.slice("> Git URL: ".length) + texts[first + 1]!.slice("> Git URL: ".length);
  assert.equal(shown, long, `the whole URL must sit on the written pane: ${JSON.stringify(texts)}`);
  assert.ok(branchRow(texts) > first + 1, `the branch row keeps its place below the full URL: ${JSON.stringify(texts)}`);
  assert.ok(texts.some((line) => line.startsWith("> Workspace: /srv/repo")), "the workspace row stays visible");
  assert.ok(texts.some((line) => line.includes("create")), "the submit hints stay visible");
  settleNewForm(harness);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.deepEqual(drawn?.createWorkspace, { clone: { url: long } }, "the fully drawn URL certifies exactly");
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  assert.deepEqual((actions[0] as { createWorkspace?: unknown }).createWorkspace, { clone: { url: long } },
    "the complete drawn value travels");
  assert.ok(paneTexts(harness).some((line) => line.includes("Starting")),
    "the pending feedback row stays reachable with the full URL drawn");
});

test("unchecking the clone box after the written frame sends nothing as another mode", () => {
  for (const native of [false, true]) {
    const harness = newForm({ nativeCliTargets: TARGETS });
    const host = cloningHost("lab-a", "Lab Alpha", native
      ? { nativeCli: { supported: true, targets: [{ id: "claude", backend: "claude", label: "Claude (owner)" }] } }
      : {});
    harness.controller.setPeerUiSnapshot(peerSnapshot([host]));
    harness.send(SHIFT_TAB); // Provider
    harness.send(SHIFT_TAB); // Host
    harness.send(DOWN); // -> Lab Alpha
    harness.send(TAB); // Host -> Provider when the owner offers one, else editor
    if (native) {
      harness.send(DOWN); // -> the owner's advertised target
      harness.send(TAB);
    }
    harness.send("/srv/owner/new");
    focusCloneCheckbox(harness);
    harness.send(SPACE);
    harness.send("https://example.com/team/repo.git");
    settleNewForm(harness);
    harness.send(SHIFT_TAB); // URL field -> clone checkbox
    harness.send(SPACE); // unchecked with no repaint and no new receipt in between
    harness.send(SHIFT_TAB); // checkbox -> directory box (drawn: the owner supports both)
    harness.send(SHIFT_TAB); // directory box -> workspace editor (Enter on a checkbox never submits)
    harness.send(ENTER);
    assert.deepEqual(harness.focusedActions(), [],
      `an existing-workspace request never rides a frame that showed Clone checked (native=${native})`);
    // The current frame (both boxes unchecked) earns its own receipt, and then
    // the ordinary request travels with its exact existing shape.
    settleNewForm(harness);
    harness.send(ENTER);
    const actions = harness.focusedActions();
    assert.equal(actions.length, 1, JSON.stringify(actions));
    assert.equal(Object.hasOwn(actions[0]!, "createWorkspace"), false);
    harness.controller.failCreateOnPeer((actions[0] as { requestId: number }).requestId, "refused");
  }
});

test("a paste the single-line editor would rewrite never edits a clone field", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send(`${PASTE_START}https://example.com/team/\nrepo.git${PASTE_END}`);
  let texts = paneTexts(harness);
  assert.ok(!texts[urlRow(texts)]!.includes("repo.git"),
    `the repaired URL must never reach the field: ${JSON.stringify(texts)}`);
  assert.ok(showsNotice(texts, CLONE_WORKSPACE_INVALID_NOTICE), JSON.stringify(texts));
  harness.send(TAB);
  harness.send(`${PASTE_START}v1\u0007.2${PASTE_END}`);
  texts = paneTexts(harness);
  assert.ok(!texts[branchRow(texts)]!.includes("v1"), "the control-character paste is refused whole too");
  settleNewForm(harness);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "nothing is submitted after a refused paste");
});

test("invalidating the drawn form retires the unwritten proof before any repaint", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  harness.controller.invalidateCreateFormPresentation();
  harness.send("X"); // The last drawn Git URL still owns focus; do not edit Workspace.
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "a retired receipt authorizes nothing before a repaint");
  settleNewForm(harness); // the repaint earns a fresh receipt
  harness.send(ENTER);
  assert.equal(harness.focusedActions().length, 1, "the redrawn frame may authorize again");
  assert.equal((harness.focusedActions()[0] as Extract<SidebarAction, { type: "create" }>).workspace,
    "/srv/repo", "input for the invalidated URL did not alter the destination");
});

test("a pending status row that hides the branch row still settles the owner reply", () => {
  const { harness, fields } = budgetNewForm();
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  fields.get("cloneUrl")!.handleInput("https://example.com/team/repo.git");
  fields.get("cloneBranch")!.handleInput("v1.2.3");
  settleNewForm(harness);
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  const action = actions[0] as Extract<SidebarAction, { type: "create" }>;
  // The pending status row itself squeezes the branch row out of this pane.
  const texts = paneTexts(harness, 87, 10);
  assert.equal(branchRow(texts), -1, JSON.stringify(texts));
  assert.ok(texts.some((line) => line.includes("Starting")), "the form shows the request in flight");
  assert.equal(harness.controller.createStillCurrent({
    requestId: action.requestId,
    formGeneration: action.formGeneration!,
    workspace: "/srv/repo",
    createWorkspace: action.createWorkspace,
  }), true, "ownership of the dispatched result survives the squeeze");
  harness.controller.failCreate(action.requestId, "clone failed");
  const after = paneTexts(harness, 87, 10);
  assert.ok(after.some((line) => line.includes("clone failed")), JSON.stringify(after));
  assert.ok(!after.some((line) => line.includes("Starting")), "the reply settled; nothing is stuck");
});

test("a directory-row pointer focus takes the keyboard from the URL field", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  focusCloneCheckbox(harness);
  harness.send(SPACE); // the keyboard is in the URL field
  const texts = paneTexts(harness);
  const dirRow = texts.findIndex((line) => line.includes("Create missing workspace directory"));
  const shown = harness.controller.captureMousePresentation();
  assert.equal(shown.activateFormCreateWorkspaceAt?.(0, dirRow, COLS, ROWS), true,
    "a prefix press focuses the directory box");
  const focused = paneTexts(harness);
  assert.ok(focused[dirRow]!.startsWith("> [ ]"), `the directory box shows the focus marker: ${JSON.stringify(focused)}`);
  harness.send(SPACE);
  const after = paneTexts(harness);
  assert.ok(after[dirRow]!.includes("[x]"), "Space toggles the choice the operator sees focused");
  assert.ok(after[cloneRow(after)]!.includes("[ ]"), "checking the directory box cleared the clone choice");
});

test("an early provider refusal re-arms the clone field for the next Enter", () => {
  const advertised: Partial<PeerUiHost> = {
    nativeCli: { supported: true, targets: [{ id: "claude", backend: "claude", label: "Claude (owner)" }] },
  };
  const harness = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([cloningHost("lab-a", "Lab Alpha", advertised)]));
  harness.send(SHIFT_TAB); // Provider
  harness.send(SHIFT_TAB); // Host
  harness.send(DOWN); // -> Lab Alpha
  harness.send(TAB); // -> Provider
  harness.send(DOWN); // -> the owner's advertised target
  harness.send(TAB);
  harness.send("/srv/owner/new");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  // The owner withdraws the advertised native target: Enter from the URL field
  // is refused by the provider-scope fence before any frame proof.
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  void paneTexts(harness);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "the refusal sends nothing");
  // Re-advertised, and the provider re-selected with a pointer press (which
  // leaves the keyboard in the URL field): the SAME field must submit on the
  // next Enter — a refusal never leaves it latched as settled.
  harness.controller.setPeerUiSnapshot(peerSnapshot([cloningHost("lab-a", "Lab Alpha", advertised)]));
  void paneTexts(harness);
  const texts = paneTexts(harness);
  const providerRow = texts.findIndex((line) => line.startsWith("  Provider:"));
  assert.ok(providerRow > 0, JSON.stringify(texts));
  assert.equal(harness.controller.captureMousePresentation()
    .activateFormProviderAt?.(20, providerRow, COLS, ROWS), true, "the press re-selects a valid provider");
  void paneTexts(harness);
  settleNewForm(harness);
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1,
    "a refusal never leaves a settled clone field that silently swallows the next Enter");
  assert.deepEqual((actions[0] as { createWorkspace?: unknown }).createWorkspace,
    { clone: { url: "https://example.com/team/repo.git" } }, JSON.stringify(actions));
});

// ---------------------------------------------------------------------------
// Review pass 2 regressions: whole-paste buffering, drawn-row mouse and Tab
// targets, a witness that only claims what the frame drew, and the conjunction
// of the owner's two creation capabilities.
// ---------------------------------------------------------------------------

test("a streamed clone paste is delivered once, whole; a refused stream leaves the editor usable", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checking enters the URL field
  // The paste arrives in chunks. Until the closer lands, none of it may reach
  // the single-line editor: a fragment would latch it into paste mode, and a
  // swallowed closer would wedge it (#857 review).
  harness.send(`${PASTE_START}git@example.com:team/`);
  let texts = paneTexts(harness);
  assert.ok(!texts[urlRow(texts)]!.includes("git@"),
    `no fragment of an incomplete paste reaches the field: ${JSON.stringify(texts)}`);
  harness.send("repo.git");
  harness.send(PASTE_END);
  texts = paneTexts(harness);
  assert.ok(texts[urlRow(texts)]!.includes("git@example.com:team/repo.git"),
    "the completed paste lands in the field that owned the keyboard");
  // A stream the gate must refuse — newline in the body — is refused whole,
  // and because the editor never saw a fragment it is not stuck in paste mode.
  harness.send(`${PASTE_START}https://x.example/a\nb`);
  harness.send(PASTE_END);
  texts = paneTexts(harness);
  assert.ok(showsNotice(texts, CLONE_WORKSPACE_INVALID_NOTICE), JSON.stringify(texts));
  assert.ok(!texts[urlRow(texts)]!.includes("x.example"), "the refused stream never reaches the field");
  harness.send("X");
  texts = paneTexts(harness);
  assert.ok(texts[urlRow(texts)]!.includes("repo.gitX"),
    `typing after the refused stream lands normally: ${JSON.stringify(texts)}`);
});

test("an interrupted partial paste opener is dropped and its keystroke never edits the field", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  // A partial bracketed-paste opener parks in the carry and opens the buffer.
  // The next event is NOT paste data, so the whole buffered stream is dropped
  // — and the buffered text and the keystroke alike never reach the field.
  harness.send("\x1b[20");
  harness.send("X");
  const texts = paneTexts(harness);
  assert.ok(!texts[urlRow(texts)]!.includes("X"),
    `the keystroke that dropped the stream is consumed: ${JSON.stringify(texts)}`);
  // The buffered opener was dropped whole: nothing of it was ever delivered
  // to the field as paste. (Bytes arriving after the framing was abandoned
  // are ordinary keystrokes, exactly as if the operator typed them.)
  assert.ok(!texts[urlRow(texts)]!.includes("\x1b"), "no buffered paste bytes reached the field");
});

test("a paste arriving while a clone request is pending is consumed and dropped", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  harness.send(ENTER);
  assert.equal(harness.focusedActions().length, 1);
  const before = paneTexts(harness);
  assert.ok(before.some((line) => line.includes("Starting (request 1)")), "the clone create is pending");
  harness.send(`${PASTE_START}https://evil.example/other${PASTE_END}`);
  const after = paneTexts(harness);
  assert.ok(!after.some((line) => line.includes("evil.example")),
    "a paste cannot move the proof of a dispatched request after a pending redraw moved focus");
  assert.deepEqual(after, before, "the pending form is untouched while the owner settles");
});

test("mouse-enabled clone takes the keyboard from every sibling and each drawn field row takes it back", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  const texts = paneTexts(harness);
  const row = cloneRow(texts);
  // Focus the box with a prefix press, then toggle it ON with a value press.
  assert.equal(harness.controller.captureMousePresentation().activateFormCloneWorkspaceAt?.(0, row, COLS, ROWS), true);
  void paneTexts(harness);
  assert.equal(harness.controller.captureMousePresentation().activateFormCloneWorkspaceAt?.(4, row, COLS, ROWS), true);
  let shown = paneTexts(harness);
  assert.ok(shown[urlRow(shown)]!.startsWith(URL_PREFIX_FOCUSED.trimEnd()),
    `the mouse-enabled clone owns the keyboard in its URL row: ${JSON.stringify(shown)}`);
  assert.ok(!shown.some((line) => line.startsWith("> Host:")),
    "no Host/Provider line keeps the focus while a field owns the keyboard");
  assert.ok(!shown.some((line) => line.startsWith("> [")),
    "no checkbox keeps the focus while a field owns the keyboard");
  // The workspace row keeps a written target: a press returns the keyboard.
  const workspaceRow = shown.findIndex((line) => line.startsWith("  Workspace:") || line.startsWith("> Workspace:"));
  assert.equal(harness.controller.captureMousePresentation().activateFormRowAt?.(20, workspaceRow, COLS, ROWS), true);
  shown = paneTexts(harness);
  assert.ok(shown[workspaceRow]!.startsWith("> Workspace:"), JSON.stringify(shown));
  assert.ok(!shown.some((line) => line.startsWith("> Host:")));
  // The URL and branch rows are clickable too, in either order.
  const urlRowNow = urlRow(shown);
  assert.equal(harness.controller.captureMousePresentation().activateFormRowAt?.(20, urlRowNow, COLS, ROWS), true,
    "a press on the drawn URL row takes the keyboard back");
  harness.send("Z");
  shown = paneTexts(harness);
  assert.ok(shown[urlRow(shown)]!.includes("Z") && shown[urlRow(shown)]!.startsWith(URL_PREFIX_FOCUSED.trimEnd()),
    JSON.stringify(shown));
  const branchRowNow = branchRow(shown);
  assert.equal(harness.controller.captureMousePresentation().activateFormRowAt?.(40, branchRowNow, COLS, ROWS), true,
    "a press in the drawn branch row's value area takes the keyboard");
  harness.send("q");
  shown = paneTexts(harness);
  assert.ok(shown[branchRow(shown)]!.includes("q") && shown[branchRow(shown)]!.startsWith(BRANCH_PREFIX_FOCUSED.trimEnd()),
    JSON.stringify(shown));
});

test("Tab from the focused checked clone box steps into the drawn URL row, not past it", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checked: the keyboard is in the URL row
  harness.send(SHIFT_TAB); // URL row -> clone box (checked and focused)
  let texts = paneTexts(harness);
  assert.equal(texts[cloneRow(texts)], CLONE_ON_FOCUSED, JSON.stringify(texts));
  harness.send(TAB);
  texts = paneTexts(harness);
  assert.ok(texts[urlRow(texts)]!.startsWith(URL_PREFIX_FOCUSED.trimEnd()),
    `the drawn order continues into the URL row: ${JSON.stringify(texts)}`);
});

test("the written presentation never advertises a clone the frame did not fully draw", () => {
  // A tag row the pane cannot show: the checkbox stays checked, but the
  // exported witness carries no createWorkspace at all.
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  harness.send(TAB);
  harness.send("v1.2.3");
  settleNewForm(harness);
  assert.deepEqual(harness.controller.captureCreateFormPresentation()?.createWorkspace,
    { clone: { url: "https://example.com/team/repo.git", branch: "v1.2.3" } },
    "a fully drawn valid clone is advertised exactly");
  void paneTexts(harness, 25, 20); // width-only squeeze: the tag row is not drawn
  assert.equal(harness.controller.captureCreateFormPresentation()?.createWorkspace, undefined,
    "the witness never claims a clone whose field row the frame does not contain");
  // An invalid drawn URL is likewise never advertised as a creation intent.
  const invalid = newForm({ cloneWorkspaceSupported: true });
  invalid.send("/srv/repo");
  focusCloneCheckbox(invalid);
  invalid.send(SPACE);
  invalid.send("not a url");
  void paneTexts(invalid);
  assert.equal(invalid.controller.captureCreateFormPresentation()?.createWorkspace, undefined,
    "an unparseable drawn draft is not a creation intent the writer vouches for");
});

test("a peer that withdrew existing-workspace support alone loses the clone offer and its proof", () => {
  const harness = newForm();
  harness.controller.setPeerUiSnapshot(peerSnapshot([cloningHost()]));
  chooseRemoteHost(harness, 1);
  harness.send("/srv/owner/new");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  const written = harness.controller.captureCreateFormPresentation()!;
  assert.deepEqual(written.createWorkspace, { clone: { url: "https://example.com/team/repo.git" } });
  // The owner withdraws ONLY the existing-workspace capability while still
  // advertising clone support and keeping the lane connected: cloning builds
  // on the creation lane, so the conjunction fails.
  harness.controller.setPeerUiSnapshot(peerSnapshot([
    cloningHost("lab-a", "Lab Alpha", { createWorkspaceSupported: false }),
  ]));
  assert.equal(harness.controller.isCreateFormRenderCurrent(written.renderToken), false,
    "losing only the existing-workspace capability retires the written proof");
  // The invalidated slot consumes input until the next render resolves the
  // focus; that render redraws the now-unsupported form, then Enter runs.
  void harness.controller.render(COLS, ROWS);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "nothing is sent from the retired receipt");
  const texts = paneTexts(harness);
  assert.ok(showsNotice(texts, cloneWorkspaceUnsupportedNotice("Lab Alpha")), JSON.stringify(texts));
  // An unchecked box on that destination is not drawn at all.
  const bare = newForm();
  bare.controller.setPeerUiSnapshot(peerSnapshot([
    cloningHost("lab-a", "Lab Alpha", { createWorkspaceSupported: false }),
  ]));
  chooseRemoteHost(bare, 1);
  assert.equal(cloneRow(paneTexts(bare)), -1,
    "clone support alone never offers the box without the creation lane");
});

// ---------------------------------------------------------------------------
// Review pass 3 regressions: paste ownership until the closer, the written
// unchecked Local frame after leaving Clone, and the peer Pi clone lane.
// ---------------------------------------------------------------------------

test("clicking Clone off between paste chunks leaves the Workspace draft untouched", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checked: the keyboard is in the URL field
  harness.send(`${PASTE_START}git@example.com:team/`);
  // The operator clicks the checked box OFF while the paste stream is open:
  // the fields go away, but the stream's bytes still belong to the paste gate.
  let texts = paneTexts(harness);
  const row = cloneRow(texts);
  assert.equal(harness.controller.captureMousePresentation().activateFormCloneWorkspaceAt?.(4, row, COLS, ROWS), true,
    "the drawn checked box still toggles");
  harness.send("repo.git"); // the body's tail arrives after the dismissal
  harness.send(PASTE_END);
  texts = paneTexts(harness);
  assert.ok(!texts.some((line) => line.includes("git@example.com")),
    `the abandoned stream reaches nothing: ${JSON.stringify(texts)}`);
  const workspaceRow = texts.findIndex((line) => line.startsWith("> Workspace:") || line.startsWith("  Workspace:"));
  assert.ok(texts[workspaceRow]!.includes("/srv/repo"), "the Workspace draft is exactly what the operator typed");
  harness.send("X"); // the first ordinary key after the closer routes normally
  texts = paneTexts(harness);
  assert.ok(texts[workspaceRow]!.includes("/srv/repoX"),
    `typing after the drained stream lands in the workspace editor: ${JSON.stringify(texts)}`);
});

test("a settled Local clone between paste chunks forwards nothing to the newly focused child", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  harness.send(ENTER);
  assert.equal(harness.focusedActions().length, 1);
  harness.baseline = harness.actions.length;
  harness.send(`${PASTE_START}git@example.com:team/`); // the stream opens while pending
  harness.controller.completeCreate(1, "a"); // the owner succeeds mid-stream
  assert.equal(harness.controller.focus, "main", "the form closed and focus moved on");
  harness.send("repo.git");
  harness.send(PASTE_END);
  const tail = harness.actions.slice(harness.baseline);
  assert.ok(tail.every((action) => action.type !== "forward"),
    `the tail and the closer never reach the newly focused child: ${JSON.stringify(tail)}`);
});

test("a paste containing a lone surrogate is refused whole", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send(`${PASTE_START}git@example.com:team/\ud800repo.git`);
  harness.send(PASTE_END);
  const texts = paneTexts(harness);
  assert.ok(showsNotice(texts, CLONE_WORKSPACE_INVALID_NOTICE), JSON.stringify(texts));
  assert.ok(!texts[urlRow(texts)]!.includes("repo.git"),
    "the malformed stream is never repaired into the field");
});

test("a Local form that selected Clone needs the written unchecked frame before an ordinary create", () => {
  for (const native of [false, true]) {
    const harness = newForm({
      cloneWorkspaceSupported: true,
      ...(native ? { nativeCliTargets: TARGETS } : {}),
    });
    harness.send("/srv/repo");
    if (native) {
      // Choose the Local native provider with a pointer press BEFORE the clone
      // draft, so every frame below carries the same provider identity.
      const texts = paneTexts(harness);
      const providerRow = texts.findIndex((line) => line.startsWith("  Provider:"));
      assert.ok(providerRow > 0, JSON.stringify(texts));
      assert.equal(harness.controller.captureMousePresentation()
        .activateFormProviderAt?.(30, providerRow, COLS, ROWS), true, "the press selects the native provider");
      void paneTexts(harness);
    }
    focusCloneCheckbox(harness);
    harness.send(SPACE);
    harness.send("https://example.com/team/repo.git");
    settleNewForm(harness); // the checked frame earns its receipt
    harness.send(SHIFT_TAB); // URL field -> clone checkbox
    harness.send(SPACE); // unchecked with no repaint and no new receipt in between
    harness.send(SHIFT_TAB); // checkbox -> directory box (drawn)
    harness.send(SHIFT_TAB); // directory box -> workspace editor
    harness.send(ENTER);
    assert.deepEqual(harness.focusedActions(), [],
      `Enter right after the uncheck sends nothing while any frame may show Clone (native=${native})`);
    void paneTexts(harness); // an UNWRITTEN redraw of the unchecked frame
    harness.send(ENTER);
    assert.deepEqual(harness.focusedActions(), [],
      `an unwritten redraw does not launder the unchecked frame (native=${native})`);
    settleNewForm(harness); // now the unchecked frame is actually written
    harness.send(ENTER);
    const actions = harness.focusedActions();
    assert.equal(actions.length, 1, JSON.stringify(actions));
    const action = actions[0] as Extract<SidebarAction, { type: "create" }>;
    assert.equal(action.type, "create");
    assert.equal(Object.hasOwn(action, "createWorkspace"), false, "the ordinary action keeps its exact shape");
    if (native) assert.equal((action as { backend?: string }).backend, "claude");
    else assert.deepEqual(action, { type: "create", requestId: 1, workspace: "/srv/repo" });
  }
});

test("a remote Pi clone requires the owner's affirmative Pi lane and keeps that proof while pending", () => {
  // (a) An absent lane flag keeps its legacy meaning for ordinary creates but
  // never vouches for a Pi clone: the box is offered, the submission refuses.
  const missing = newForm();
  missing.controller.setPeerUiSnapshot(peerSnapshot([
    cloningHost("lab-a", "Lab Alpha", { createSupported: undefined }),
  ]));
  chooseRemoteHost(missing, 1);
  missing.send("/srv/owner/new");
  focusCloneCheckbox(missing);
  missing.send(SPACE);
  missing.send("https://example.com/team/repo.git");
  settleNewForm(missing);
  missing.send(ENTER);
  assert.deepEqual(missing.focusedActions(), [], "an owner without an affirmative Pi lane never receives a Pi clone");
  assert.ok(showsNotice(paneTexts(missing), "cannot start a Pi session"), JSON.stringify(paneTexts(missing)));

  // (b) Withdrawal of ONLY the lane flag retires a pending Pi clone as
  // uncertainty, and its return does not resurrect the request.
  const harness = newForm();
  harness.controller.setPeerUiSnapshot(peerSnapshot([cloningHost()]));
  chooseRemoteHost(harness, 1);
  harness.send("/srv/owner/new");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  harness.send(ENTER);
  const action = harness.focusedActions()[0] as Extract<SidebarAction, { type: "create-on-peer" }>;
  assert.deepEqual(action.createWorkspace, { clone: { url: "https://example.com/team/repo.git" } });
  harness.controller.setPeerUiSnapshot(peerSnapshot([
    cloningHost("lab-a", "Lab Alpha", { createSupported: false }),
  ]));
  assert.equal(harness.controller.createOnPeerStillCurrent(action), false,
    "withdrawing only the Pi lane retires the pending Pi clone");
  harness.controller.setPeerUiSnapshot(peerSnapshot([cloningHost()]));
  const texts = paneTexts(harness);
  assert.ok(showsNotice(texts, CREATE_ON_PEER_UNCERTAIN_NOTICE), JSON.stringify(texts));

  // (c) A frame that drew a native provider never authorizes a Pi clone
  // submitted before the new provider is written.
  const switched = newForm();
  switched.controller.setPeerUiSnapshot(peerSnapshot([
    cloningHost("lab-a", "Lab Alpha", {
      nativeCli: { supported: true, targets: [{ id: "claude", backend: "claude", label: "Claude (owner)" }] },
    }),
  ]));
  chooseRemoteHost(switched, 1);
  switched.send("/srv/owner/new");
  let drawn = paneTexts(switched);
  const providerRow = drawn.findIndex((line) => line.startsWith("  Provider:"));
  assert.ok(providerRow > 0, JSON.stringify(drawn));
  assert.equal(switched.controller.captureMousePresentation()
    .activateFormProviderAt?.(30, providerRow, COLS, ROWS), true, "the press selects the owner's native provider");
  focusCloneCheckbox(switched);
  switched.send(SPACE);
  switched.send("https://example.com/team/repo.git");
  settleNewForm(switched); // the written frame drew the NATIVE provider
  drawn = paneTexts(switched);
  const cycledProviderRow = drawn.findIndex((line) => line.startsWith("  Provider:"));
  assert.ok(cycledProviderRow > 0, JSON.stringify(drawn));
  assert.equal(switched.controller.captureMousePresentation()
    .activateFormProviderAt?.(30, cycledProviderRow, COLS, ROWS), true, "the press cycles back to Pi");
  void paneTexts(switched);
  switched.send(ENTER);
  assert.deepEqual(switched.focusedActions(), [],
    "a written frame that drew a native provider never authorizes a Pi clone");
});

// ---------------------------------------------------------------------------
// Review pass 4 regressions: a partly hidden value never certifies, and an
// early provider refusal from the Workspace row leaves that row re-armable.
// ---------------------------------------------------------------------------

test("a URL this pane cannot show completely is editable but never certifies", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  // Far more rows than any pane can give the URL row: the field keeps its
  // caret-following viewport row for editing, but no frame contains the whole
  // value, so no frame may certify it (#857 review).
  const huge = `https://example.com/${"a".repeat(1200)}.git`;
  harness.send(huge);
  const texts = paneTexts(harness);
  assert.ok(urlRow(texts) > 0, `the editable viewport row stays: ${JSON.stringify(texts)}`);
  settleNewForm(harness);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "a partly shown draft never rides a written frame");
  assert.ok(showsNotice(paneTexts(harness), CLONE_WORKSPACE_NOT_DRAWN_NOTICE), JSON.stringify(paneTexts(harness)));
  // A complete value in the same pane certifies again immediately.
  const harness2 = newForm({ cloneWorkspaceSupported: true });
  harness2.send("/srv/repo");
  focusCloneCheckbox(harness2);
  harness2.send(SPACE);
  harness2.send(`https://example.com/${"a".repeat(80)}/tail.git`);
  settleNewForm(harness2);
  assert.ok(harness2.controller.captureCreateFormPresentation()?.createWorkspace !== undefined,
    "the same field certifies as soon as the whole value fits its rows");
});

test("a provider refusal from the Workspace row leaves that row ready for the retry", () => {
  const harness = newForm();
  const laneOn = cloningHost("lab-a", "Lab Alpha");
  harness.controller.setPeerUiSnapshot(peerSnapshot([laneOn]));
  chooseRemoteHost(harness, 1);
  harness.send("/srv/owner/new");
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checked: the keyboard lands in the URL row
  harness.send("https://example.com/team/repo.git");
  harness.send(SHIFT_TAB); // URL row -> clone checkbox
  harness.send(SHIFT_TAB); // checkbox -> directory box (drawn: the owner supports both)
  harness.send(SHIFT_TAB); // directory box -> workspace editor
  // The owner withdraws the Pi lane; Enter FROM THE WORKSPACE ROW is refused
  // early — before any frame proof — and must not settle the submitting row.
  harness.controller.setPeerUiSnapshot(peerSnapshot([
    cloningHost("lab-a", "Lab Alpha", { createSupported: false }),
  ]));
  void paneTexts(harness);
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "the refusal sends nothing");
  assert.ok(showsNotice(paneTexts(harness), "cannot start a Pi session"), JSON.stringify(paneTexts(harness)));
  // The SAME Workspace row must still accept edits...
  harness.send("Z");
  let texts = paneTexts(harness);
  const workspaceRow = texts.findIndex((line) => line.startsWith("> Workspace:"));
  assert.ok(workspaceRow >= 0 && texts[workspaceRow]!.includes("newZ"),
    `the Workspace row still takes keystrokes after the refusal: ${JSON.stringify(texts)}`);
  harness.send("\x7f"); // remove the probe keystroke
  // ...and a fresh written frame must let it submit the retry.
  harness.controller.setPeerUiSnapshot(peerSnapshot([laneOn]));
  void paneTexts(harness);
  settleNewForm(harness);
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, "the refusal never leaves the Workspace editor swallowing Enter");
  assert.deepEqual((actions[0] as { createWorkspace?: unknown }).createWorkspace,
    { clone: { url: "https://example.com/team/repo.git" } }, JSON.stringify(actions));
  harness.controller.failCreateOnPeer((actions[0] as { requestId: number }).requestId, "done");
});

// ---------------------------------------------------------------------------
// Review pass 1 (new sequence) regressions: the receipt attests to the literal
// shown value, clone pastes stay literal past 1,000 characters, and a zero-row
// budget never pushes the submit footer off the pane.
// ---------------------------------------------------------------------------

test("a 900-character URL at 87x30 displays completely and certifies exactly; a clipped one certifies nothing", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  const long = `https://example.com/${"a".repeat(900)}.git`; // ~12 wrapped rows at 87 columns
  harness.send(long);
  const texts = paneTexts(harness, 87, 30);
  const first = urlRow(texts);
  assert.ok(first > 0, JSON.stringify(texts.slice(0, 12)));
  let shown = texts[first]!.slice("> Git URL: ".length);
  for (let row = first + 1; row < texts.length && texts[row]!.startsWith(" ".repeat(11)); row += 1) {
    shown += texts[row]!.slice("> Git URL: ".length);
  }
  assert.equal(shown, long, "the whole 900-character value is on the pane, not a scrolled window");
  settleNewForm(harness, 87, 30);
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  assert.deepEqual((actions[0] as { createWorkspace?: unknown }).createWorkspace, { clone: { url: long } },
    "the submitted URL is exactly the displayed URL");

  // A value genuinely clipped by the pane's row budget certifies nothing.
  const clipped = newForm({ cloneWorkspaceSupported: true });
  clipped.send("/srv/repo");
  focusCloneCheckbox(clipped);
  clipped.send(SPACE);
  clipped.send(`https://example.com/${"b".repeat(2000)}.git`); // more rows than any 87x30 budget
  const clippedTexts = paneTexts(clipped, 87, 30);
  assert.ok(urlRow(clippedTexts) > 0, "the editable viewport row stays");
  settleNewForm(clipped, 87, 30);
  clipped.send(ENTER);
  assert.deepEqual(clipped.focusedActions(), [], "a scrolled or clipped frame never authorizes a clone");
  assert.ok(showsNotice(paneTexts(clipped, 87, 30), CLONE_WORKSPACE_NOT_DRAWN_NOTICE));
});

test("a valid URL past 1,000 characters is pasted literally and certifies exactly", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  const url = `https://example.com/${"c".repeat(1300)}.git`; // over the editor's 1,000-char paste-marker bound
  harness.send(`${PASTE_START}${url}${PASTE_END}`);
  const texts = paneTexts(harness, 87, 30);
  assert.ok(!texts.some((line) => line.includes("[paste #")),
    `the clone field never shows a paste marker: ${JSON.stringify(texts.slice(0, 6))}`);
  const first = urlRow(texts);
  let shown = texts[first]!.slice("> Git URL: ".length);
  for (let row = first + 1; row < texts.length && texts[row]!.startsWith(" ".repeat(11)); row += 1) {
    shown += texts[row]!.slice("> Git URL: ".length);
  }
  assert.equal(shown, url, "the displayed body is the literal pasted URL");
  settleNewForm(harness, 87, 30);
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  assert.deepEqual((actions[0] as { createWorkspace?: unknown }).createWorkspace, { clone: { url } },
    "the receipt and the submission carry exactly the displayed URL");
});

test("a zero-row budget hides the URL row, keeps the footer, and releases its focus", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checked: the keyboard lands in the URL row
  const rendered = harness.controller.render(87, 8); // both checkboxes fit; no clone field row is left
  assert.ok(rendered.lines.length <= 8, `the frame stays within its height: ${rendered.lines.length}`);
  const texts = rendered.lines.map((line) => line.replace(SGR_PATTERN, "").replace(/\s+$/u, ""));
  assert.ok(texts.some((line) => line.includes("create")), "the submit footer survives");
  assert.equal(urlRow(texts), -1, "no URL row is drawn on a zero-row budget");
  // The hidden field released the keyboard in the same render: typing edits the workspace.
  harness.send("X");
  const after = paneTexts(harness, 87, 8);
  assert.ok(after.some((line) => line.startsWith("> Workspace: /srv/repoX")), JSON.stringify(after));
});

// ---------------------------------------------------------------------------
// Review pass 2 (new sequence) regressions: rows budgeted from rendered
// output, the caret preserved through a mid-field paste, and clone failure
// feedback that keeps its full fixed advice.
// ---------------------------------------------------------------------------

test("at 87x11 a two-row URL and the branch row both fit, and the frame certifies the URL", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  const url = `https://example.com/${"a".repeat(80)}/tail.git`; // two rendered rows at 87 columns
  harness.send(url);
  const texts = paneTexts(harness, 87, 11);
  assert.ok(urlRow(texts) > 0, JSON.stringify(texts));
  assert.ok(branchRow(texts) > 0, `the branch row must survive the two-row URL: ${JSON.stringify(texts)}`);
  assert.ok(texts.some((line) => line.includes("create")), "the footer stays");
  settleNewForm(harness, 87, 11);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.deepEqual(drawn?.createWorkspace, { clone: { url } }, "the written frame authorizes exactly that URL");
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  assert.deepEqual((actions[0] as { createWorkspace?: unknown }).createWorkspace, { clone: { url } });
});

test("a mid-field paste keeps the caret where the operator left it", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/ab");
  harness.send("\x1b[D"); // the caret now sits between "a" and "b"
  harness.send(`${PASTE_START}X${PASTE_END}`);
  harness.send("Y"); // the keystroke after the paste lands right behind the X
  const texts = paneTexts(harness);
  const row = texts[urlRow(texts)]!;
  assert.ok(row.endsWith("/aXYb"), `the typed Y follows the pasted X: ${JSON.stringify(row)}`);
  settleNewForm(harness);
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  assert.deepEqual((actions[0] as { createWorkspace?: unknown }).createWorkspace,
    { clone: { url: "https://example.com/aXYb" } });
});

test("a clone failure keeps its full fixed advice and the footer at 87 columns", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE);
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  harness.send(ENTER);
  assert.equal(harness.focusedActions().length, 1);
  harness.controller.failCreate(1, cloneFailureNotice("git"));
  const texts = paneTexts(harness, 87, 12);
  const joined = texts.join(" ").replace(/\s+/gu, " ");
  assert.ok(joined.includes(cloneFailureNotice("git")),
    `the full fixed reason must be readable: ${JSON.stringify(texts)}`);
  assert.ok(joined.includes("before retrying."),
    "the advice about a checkout that may remain on disk is never cut off");
  assert.ok(joined.includes("create"), "the footer survives the wrapped feedback");
});

// ---------------------------------------------------------------------------
// Review pass 3 (new sequence) regressions: a too-small frame revokes hidden
// clone controls, and the pending proof validates the supplied intent.
// ---------------------------------------------------------------------------

test("a too-small pane revokes keyboard and pointer access to the hidden clone controls", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checked: the keyboard lands in the URL row
  harness.send("https://example.com/team/repo.git");
  harness.send(TAB);
  harness.send("v1.2.3"); // the branch draft too
  const shown = harness.controller.captureMousePresentation();
  const row = cloneRow(paneTexts(harness));
  // Shrink below any drawable form: the presentation is invalidated, and the
  // previous render's clone visibility flags must not survive it.
  void harness.controller.render(87, 5);
  assert.equal(shown.activateFormCloneWorkspaceAt?.(4, row, COLS, ROWS), false,
    "the old checkbox press is refused once the row is gone, even at its old geometry");
  // Shift+Tab twice, then a keystroke, BEFORE the next paint: the ring may
  // never reacquire a hidden clone field (#857 review).
  harness.send(SHIFT_TAB);
  harness.send(SHIFT_TAB);
  harness.send("X");
  const texts = paneTexts(harness, 87, 20);
  assert.ok(texts[urlRow(texts)]!.includes("https://example.com/team/repo.git")
    && !texts[urlRow(texts)]!.includes("X"),
    `the URL draft is untouched: ${JSON.stringify(texts)}`);
  assert.ok(texts[branchRow(texts)]!.includes("v1.2.3") && !texts[branchRow(texts)]!.includes("X"),
    `the branch draft is untouched: ${JSON.stringify(texts)}`);
});

// ---------------------------------------------------------------------------
// Review pass 1 (gate o4oIff) regressions: paste ownership across the redraw
// for both invalidated focus targets — the URL field and the Clone toggle.
// ---------------------------------------------------------------------------

test("a paste opened on the invalidated URL field never reaches Workspace across the redraw", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checking enters the URL field
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  harness.controller.invalidateCreateFormPresentation();
  // The stream OPENS while the invalidated URL slot still owns the keyboard.
  harness.send(`${PASTE_START}https://evil.example/`);
  // The redraw resolves the focus: no clone row fits this pane, so the
  // Workspace editor takes the keyboard.
  void harness.controller.render(87, 8);
  // The tail and the closer arrive with Workspace focused.
  harness.send("leak.git");
  harness.send(PASTE_END);
  settleNewForm(harness); // a fresh complete frame
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  const action = actions[0] as Extract<SidebarAction, { type: "create" }>;
  assert.equal(action.workspace, "/srv/repo", "the paste tail never edited the destination");
  assert.deepEqual(action.createWorkspace, { clone: { url: "https://example.com/team/repo.git" } },
    "the invalidated field kept exactly its last drawn value");
});

test("input to the invalidated Clone toggle is consumed and its paste never reaches Workspace", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.send("/srv/repo");
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checking enters the URL field
  harness.send("https://example.com/team/repo.git");
  settleNewForm(harness);
  harness.send(SHIFT_TAB); // back up onto the drawn Clone toggle
  harness.controller.invalidateCreateFormPresentation();
  harness.send("X"); // consumed by the invalidated toggle, never Workspace
  harness.send(`${PASTE_START}https://evil.example/`);
  // The redraw resolves the focus: this pane draws no clone checkbox row, so
  // the invalidated toggle releases the keyboard to the Workspace editor.
  void harness.controller.render(87, 7);
  harness.send("leak.git");
  harness.send(PASTE_END);
  settleNewForm(harness); // a fresh complete frame
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, JSON.stringify(actions));
  const action = actions[0] as Extract<SidebarAction, { type: "create" }>;
  assert.equal(action.workspace, "/srv/repo", "neither X nor the paste tail edited the destination");
  assert.deepEqual(action.createWorkspace, { clone: { url: "https://example.com/team/repo.git" } },
    "the toggle's invalidated stream left the URL field exactly as drawn");
});
