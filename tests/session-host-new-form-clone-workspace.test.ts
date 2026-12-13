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
// Rows are compared with trailing blanks trimmed, so an empty focused field ends at its colon.
const URL_FOCUSED = "> Git URL:";
const BRANCH_FOCUSED = "> Branch or tag (optional):";
const PI_LANE_REFUSAL = "cannot start a Pi session";

const REPO_URL = "https://example.com/team/repo.git";
const TWO_ROW_URL = `https://example.com/${"a".repeat(80)}/tail.git`; // wraps to two rows at 87 columns

const TARGETS: readonly SidebarNativeCliTarget[] = [
  { id: "claude", backend: "claude", label: "Claude Code (default)" },
];
const NATIVE_OWNER: Partial<PeerUiHost> = {
  nativeCli: { supported: true, targets: [{ id: "claude", backend: "claude", label: "Claude (owner)" }] },
};

type CreateAction = Extract<SidebarAction, { type: "create" | "create-on-peer" | "create-native-on-peer" }>;
type CreateWorkspace = NonNullable<CreateAction["createWorkspace"]>;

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
  assert.ok(rendered.lines.length <= rows, `the frame overflows its height: ${rendered.lines.length}`);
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

const rowOf = (texts: readonly string[], pattern: RegExp): number => texts.findIndex((line) => pattern.test(line));
const cloneRow = (texts: readonly string[]): number => rowOf(texts, /^\s*>? \[[ x]\] Clone Git repository/);
const urlRow = (texts: readonly string[]): number => rowOf(texts, /^>? Git URL:/);
const branchRow = (texts: readonly string[]): number => rowOf(texts, /^>? Branch or tag \(optional\):/);
const workspaceRow = (texts: readonly string[]): number => rowOf(texts, /^(> | {2})Workspace:/);
const providerRow = (texts: readonly string[]): number => rowOf(texts, /^ {2}Provider:/);

/** The URL value as drawn: the focused first row plus its indented continuation rows. */
function shownUrl(texts: readonly string[]): string {
  const first = urlRow(texts);
  assert.ok(first > 0 && texts[first]!.startsWith(URL_FOCUSED), `no focused URL row: ${JSON.stringify(texts)}`);
  const indent = " ".repeat(`${URL_FOCUSED} `.length);
  let shown = texts[first]!.slice(indent.length);
  for (let row = first + 1; row < texts.length && texts[row]!.startsWith(indent); row += 1) {
    shown += texts[row]!.slice(indent.length);
  }
  return shown;
}

/** Give the currently drawn New form the writer receipt Main would report; returns that written frame. */
function settleNewForm(harness: Harness, cols = COLS, rows = ROWS) {
  void paneTexts(harness, cols, rows);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.ok(drawn !== undefined, "the drawn New form must be capturable");
  assert.equal(harness.controller.settleCreateFormRender(drawn.renderToken), true);
  return drawn;
}

/** The clone intent the current frame's written witness advertises, after drawing it. */
function witnessedClone(harness: Harness, cols = COLS, rows = ROWS): unknown {
  void paneTexts(harness, cols, rows);
  return harness.controller.captureCreateFormPresentation()?.createWorkspace;
}

function showsNotice(texts: readonly string[], fragment: string): boolean {
  return texts.join(" ").replace(/\s+/gu, " ").includes(fragment.slice(0, 30));
}

/** Press Enter and require exactly one create action. */
function submitOne(harness: Harness): CreateAction {
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, `expected exactly one create: ${JSON.stringify(actions)}`);
  return actions[0] as CreateAction;
}

/** Press Enter and require that nothing is sent; optionally require the fixed refusal notice. */
function assertRefused(harness: Harness, message: string, notice?: string, cols = COLS, rows = ROWS): void {
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], message);
  if (notice === undefined) return;
  const texts = paneTexts(harness, cols, rows);
  assert.ok(showsNotice(texts, notice), `missing notice ${JSON.stringify(notice)}: ${JSON.stringify(texts)}`);
}

/** Settle a dispatched create the way an owner refusal does, and start counting afresh. */
function failAndRearm(harness: Harness, action: CreateAction, reason = "refused"): void {
  if (action.type === "create") harness.controller.failCreate(action.requestId, reason);
  else harness.controller.failCreateOnPeer(action.requestId, reason);
  harness.baseline = harness.actions.length;
}

/** Whether the pending request still owns the form when re-proved with `createWorkspace`. */
function proofHolds(harness: Harness, action: CreateAction, createWorkspace?: unknown): boolean {
  const intent = createWorkspace === undefined ? {} : { createWorkspace: createWorkspace as CreateWorkspace };
  const { requestId, workspace } = action;
  if (action.type === "create") {
    return harness.controller.createStillCurrent({ requestId, formGeneration: action.formGeneration!, workspace, ...intent });
  }
  const { formGeneration, hostId, hostRunId } = action;
  return harness.controller.createOnPeerStillCurrent({ requestId, formGeneration, hostId, hostRunId, workspace, ...intent });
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
function cloningHost(overrides: Partial<PeerUiHost> = {}): PeerUiHost {
  return {
    ...peerHost("lab-a", "Lab Alpha"),
    createWorkspaceSupported: true,
    cloneWorkspaceSupported: true,
    createSupported: true,
    ...overrides,
  };
}

/** Report the one remote destination "Lab Alpha" with `overrides` applied. */
function setLabAlpha(harness: Harness, overrides: Partial<PeerUiHost> = {}): void {
  harness.controller.setPeerUiSnapshot(peerSnapshot([cloningHost(overrides)]));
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

/** Check the clone box from the workspace editor, then type the URL and optional branch drafts. */
function checkClone(harness: Harness, url?: string, branch?: string): void {
  focusCloneCheckbox(harness);
  harness.send(SPACE); // checking moves the keyboard into the URL row
  if (url !== undefined) harness.send(url);
  if (branch === undefined) return;
  harness.send(TAB);
  harness.send(branch);
}

/** From the focused URL row, step back over the clone and directory boxes into the workspace editor. */
function backToWorkspace(harness: Harness): void {
  harness.send(SHIFT_TAB); // URL row -> clone checkbox
  harness.send(SHIFT_TAB); // clone checkbox -> directory box (drawn: the Host supports both)
  harness.send(SHIFT_TAB); // directory box -> workspace editor
}

/** A Local New form with the managed fact and "/srv/repo" typed. */
function localForm(options: SidebarControllerOptions = {}): Harness {
  const harness = newForm({ cloneWorkspaceSupported: true, ...options });
  harness.send("/srv/repo");
  return harness;
}

/** A Local New form whose clone box is checked, with the given drafts typed. */
function localClone(url?: string, branch?: string): Harness {
  const harness = localForm();
  checkClone(harness, url, branch);
  return harness;
}

/** Select the remote destination on the Host line (and its advertised provider when `native`), then return to the editor. */
function chooseRemoteHost(harness: Harness, native = false): void {
  harness.send(SHIFT_TAB);
  if (!paneTexts(harness).some((line) => line.startsWith("> Host:"))) harness.send(SHIFT_TAB);
  harness.send(DOWN);
  harness.send(TAB);
  if (paneTexts(harness).some((line) => line.startsWith("> Provider:"))) {
    if (native) harness.send(DOWN); // -> the owner's advertised target
    harness.send(TAB);
  } else {
    assert.equal(native, false, "the owner's native provider row is not drawn");
  }
  void paneTexts(harness);
}

/** A New form on the remote destination "Lab Alpha" with "/srv/owner/new" typed. */
function remoteForm(overrides: Partial<PeerUiHost> = {}, native = false, options: SidebarControllerOptions = {}): Harness {
  const harness = newForm(options);
  setLabAlpha(harness, overrides);
  chooseRemoteHost(harness, native);
  harness.send("/srv/owner/new");
  return harness;
}

/** Cycle the drawn Provider line with a pointer press. */
function pressProvider(harness: Harness): void {
  const texts = paneTexts(harness);
  const row = providerRow(texts);
  assert.ok(row > 0, `no drawn Provider row: ${JSON.stringify(texts)}`);
  assert.equal(harness.controller.captureMousePresentation().activateFormProviderAt?.(30, row, COLS, ROWS), true,
    "the press on the drawn Provider row cycles the provider");
  void paneTexts(harness);
}

// ---------------------------------------------------------------------------
// Default off; the ordinary form is untouched; editing stays plain text.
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

  checkClone(harness);
  texts = paneTexts(harness);
  assert.equal(texts[cloneRow(texts)], CLONE_ON,
    "checking the box moves the keyboard into the URL row, which takes the marker");
  assert.ok(texts[urlRow(texts)]!.startsWith(URL_FOCUSED), JSON.stringify(texts));
  assert.ok(urlRow(texts) > cloneRow(texts), `the URL row must follow the checkbox: ${JSON.stringify(texts)}`);
  assert.ok(branchRow(texts) > urlRow(texts), `the branch row must follow the URL row: ${JSON.stringify(texts)}`);

  // Tab from the focused checked box steps into the drawn URL row, not past it.
  harness.send(SHIFT_TAB);
  texts = paneTexts(harness);
  assert.equal(texts[cloneRow(texts)], CLONE_ON_FOCUSED, JSON.stringify(texts));
  harness.send(TAB);
  texts = paneTexts(harness);
  assert.ok(texts[urlRow(texts)]!.startsWith(URL_FOCUSED),
    `the drawn order continues into the URL row: ${JSON.stringify(texts)}`);

  // Reopen: never remembered.
  backToWorkspace(harness);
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

test("URL and branch are plain text rows; the workspace draft and its text are never touched", () => {
  const harness = localClone(REPO_URL);
  let texts = paneTexts(harness);
  assert.ok(texts[urlRow(texts)]!.startsWith(URL_FOCUSED) && texts[urlRow(texts)]!.includes(REPO_URL),
    JSON.stringify(texts));
  assert.ok(texts.some((line) => line.startsWith("> Workspace: /srv/repo")),
    "the workspace row still shows exactly the operator's own text");
  // The branch row takes an optional value through the same plain editor.
  harness.send(TAB);
  harness.send("v1.2.3");
  texts = paneTexts(harness);
  assert.ok(texts[branchRow(texts)]!.startsWith(BRANCH_FOCUSED) && texts[branchRow(texts)]!.includes("v1.2.3"),
    JSON.stringify(texts));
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
  harness.send(SHIFT_TAB); // wrap: the clone box is the drawn bottom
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
// Submission per Host type: the exact clone request rides the exact written
// frame, and every non-clone submission keeps its exact existing shape.
// ---------------------------------------------------------------------------

const HOST_KINDS: ReadonlyArray<{
  name: string;
  type: CreateAction["type"];
  url: string;
  backend?: string;
  open(): Harness;
}> = [
  {
    name: "Local Pi", type: "create", url: "git@github.com:team/repo.git",
    open: () => localForm(),
  },
  {
    name: "Local native", type: "create", url: REPO_URL, backend: "claude",
    open: () => {
      const harness = localForm({ nativeCliTargets: TARGETS });
      pressProvider(harness); // every frame below carries the same native provider identity
      return harness;
    },
  },
  {
    name: "remote Pi", type: "create-on-peer", url: "ssh://git@example.com:7999/team/repo.git",
    open: () => remoteForm({}, false, { nativeCliTargets: TARGETS }),
  },
  {
    name: "remote native", type: "create-native-on-peer", url: "git@example.com:team/repo.git", backend: "claude",
    open: () => remoteForm(NATIVE_OWNER, true, { nativeCliTargets: TARGETS }),
  },
];

for (const kind of HOST_KINDS) {
  test(`${kind.name}: a clone rides its written frame; unchecking needs a written unchecked frame`, () => {
    const harness = kind.open();
    const assertOrdinary = (action: CreateAction, when: string): void => {
      assert.equal(action.type, kind.type, `${when}: wrong lane`);
      assert.equal(Object.hasOwn(action, "createWorkspace"), false, `${when}: the ordinary action keeps its exact shape`);
      if (kind.backend !== undefined) assert.equal((action as { backend?: string }).backend, kind.backend);
      else if (kind.type === "create") {
        assert.deepEqual(action, { type: "create", requestId: action.requestId, workspace: "/srv/repo" }, when);
      }
    };

    // Unchecked first: the exact existing shape, no clone field (a remote lane
    // also needs its written frame; an untouched Local form has none to settle).
    if (kind.type !== "create") settleNewForm(harness);
    const ordinary = submitOne(harness);
    assertOrdinary(ordinary, "before Clone");
    failAndRearm(harness, ordinary);

    // Checked: the clone request rides the written frame that drew box and fields;
    // an omitted branch travels as no branch at all and the URL travels verbatim.
    checkClone(harness, kind.url);
    const drawn = settleNewForm(harness);
    assert.deepEqual(drawn.createWorkspace, { clone: { url: kind.url } }, "the written frame records the drawn clone");
    const clone = submitOne(harness);
    assert.equal(clone.type, kind.type);
    assert.deepEqual(clone.createWorkspace, { clone: { url: kind.url } }, `the ${kind.name} lane carries the clone request`);
    assert.equal(clone.renderToken, drawn.renderToken);
    assert.equal(proofHolds(harness, clone, clone.createWorkspace), true, "the cloning request owns the form");
    const staleProofs: ReadonlyArray<[unknown, string]> = [
      [undefined, "dropped the intent"],
      [true, "the directory intent"],
      [{ clone: { url: kind.url, branch: "" } }, "an explicit empty branch"],
      [{ clone: { url: kind.url, extra: "x" } }, "an extra clone key"],
    ];
    for (const [stale, why] of staleProofs) {
      assert.equal(proofHolds(harness, clone, stale), false, `a proof with ${why} never holds`);
    }

    // A fresh form that selected Clone and left it before dispatching anything:
    // unchecked with no repaint and no new receipt in between, nothing travels
    // as another mode until the unchecked frame is actually written.
    const fresh = kind.open();
    checkClone(fresh, kind.url);
    settleNewForm(fresh); // the checked frame earns its receipt
    fresh.send(SHIFT_TAB); // URL field -> clone checkbox
    const texts = paneTexts(fresh);
    assert.equal(texts[cloneRow(texts)], CLONE_ON_FOCUSED, JSON.stringify(texts));
    fresh.send(SPACE);
    fresh.send(SHIFT_TAB); // checkbox -> directory box
    fresh.send(SHIFT_TAB); // directory box -> workspace editor (Enter on a checkbox never submits)
    assertRefused(fresh, "Enter right after the uncheck sends nothing while any frame may show Clone");
    void paneTexts(fresh); // an UNWRITTEN redraw of the unchecked frame
    assertRefused(fresh, "an unwritten redraw does not launder the unchecked frame");
    settleNewForm(fresh); // now the unchecked frame is actually written
    assertOrdinary(submitOne(fresh), "after leaving Clone");
  });
}

test("a Local clone with a branch needs its written frame and owns the form only with that branch", () => {
  const harness = localClone(REPO_URL, "v1.2.3");
  void paneTexts(harness);
  assertRefused(harness, "an unwritten checked frame sends nothing, never an ordinary create",
    CREATE_ON_PEER_UNWRITTEN_NOTICE);

  const drawn = settleNewForm(harness);
  const expected = { clone: { url: REPO_URL, branch: "v1.2.3" } };
  assert.equal(drawn.hostKind, "local");
  assert.deepEqual(drawn.createWorkspace, expected, "the written frame records the drawn clone choice exactly");
  const action = submitOne(harness);
  assert.equal(action.type, "create");
  assert.equal(action.workspace, "/srv/repo", "the exact destination folder travels unchanged");
  assert.deepEqual(action.createWorkspace, expected);
  assert.equal(action.formGeneration, drawn.formGeneration);
  assert.equal(action.renderToken, drawn.renderToken);
  assert.equal(proofHolds(harness, action, expected), true, "the pending cloning request owns the form");
  assert.equal(proofHolds(harness, action, { clone: { url: REPO_URL } }), false, "a proof that dropped the branch never holds");
});

// ---------------------------------------------------------------------------
// Rendering: a URL certifies exactly when the written frame shows it whole.
// ---------------------------------------------------------------------------

const FULLY_DRAWN: ReadonlyArray<{ name: string; url: string; rows: number; paste?: boolean }> = [
  { name: "a two-row URL at 87x20", url: TWO_ROW_URL, rows: 20 },
  { name: "a two-row URL with the branch row at 87x11", url: TWO_ROW_URL, rows: 11 },
  { name: "a 900-character URL at 87x30", url: `https://example.com/${"a".repeat(900)}.git`, rows: 30 },
  // Over the editor's 1,000-character paste-marker bound: the clone field stays literal.
  { name: "a pasted 1,300-character URL at 87x30", url: `https://example.com/${"c".repeat(1300)}.git`, rows: 30, paste: true },
];

for (const { name, url, rows, paste } of FULLY_DRAWN) {
  test(`${name} is shown completely beside the other rows and certifies exactly`, () => {
    const harness = localClone();
    harness.send(paste ? `${PASTE_START}${url}${PASTE_END}` : url);
    const texts = paneTexts(harness, COLS, rows);
    assert.ok(!texts.some((line) => line.includes("[paste #")), `the clone field never shows a paste marker: ${JSON.stringify(texts)}`);
    assert.equal(shownUrl(texts), url, `the whole URL must sit on the written pane: ${JSON.stringify(texts)}`);
    assert.ok(branchRow(texts) > urlRow(texts), `the branch row keeps its place below the full URL: ${JSON.stringify(texts)}`);
    assert.ok(workspaceRow(texts) >= 0, "the workspace row stays visible");
    assert.ok(texts.some((line) => line.includes("create")), "the submit hints stay visible");
    assert.deepEqual(settleNewForm(harness, COLS, rows).createWorkspace, { clone: { url } },
      "the fully drawn URL certifies exactly");
    assert.deepEqual(submitOne(harness).createWorkspace, { clone: { url } }, "the complete drawn value travels");
    assert.ok(paneTexts(harness, COLS, rows).some((line) => line.includes("Starting")),
      "the pending feedback row stays reachable with the full URL drawn");
  });
}

const CLIPPED: ReadonlyArray<{ url: string; rows: number }> = [
  { url: `https://example.com/${"a".repeat(1200)}.git`, rows: 20 },
  { url: `https://example.com/${"b".repeat(2000)}.git`, rows: 30 },
];

for (const { url, rows } of CLIPPED) {
  test(`a ${url.length}-character URL clipped at 87x${rows} is editable but never certifies`, () => {
    const harness = localClone(url);
    // The field keeps its caret-following viewport row for editing, but no
    // frame contains the whole value, so no frame may certify it (#857 review).
    assert.ok(urlRow(paneTexts(harness, COLS, rows)) > 0, "the editable viewport row stays");
    assert.equal(witnessedClone(harness, COLS, rows), undefined, "the witness never claims a partly shown value");
    settleNewForm(harness, COLS, rows);
    assertRefused(harness, "a scrolled or clipped frame never authorizes a clone", CLONE_WORKSPACE_NOT_DRAWN_NOTICE, COLS, rows);
  });
}

test("a width-only squeeze that hides the tag row retires the witness and the settled frame", () => {
  const harness = localClone(REPO_URL, "v1.2.3");
  const expected = { clone: { url: REPO_URL, branch: "v1.2.3" } };
  assert.deepEqual(settleNewForm(harness).createWorkspace, expected, "a fully drawn valid clone is advertised exactly");
  // At 25 columns the branch label eats the whole row, so the tag is invisible
  // even though a row could nominally be allocated.
  const texts = paneTexts(harness, 25, 20);
  assert.equal(branchRow(texts), -1, `the squeezed pane drew a tag row anyway: ${JSON.stringify(texts)}`);
  assert.equal(witnessedClone(harness, 25, 20), undefined,
    "the witness never claims a clone whose field row the frame does not contain");
  assertRefused(harness, "a hidden tag never rides the squeezed frame", CLONE_WORKSPACE_NOT_DRAWN_NOTICE);
  // Widened and rewritten, the very same intent submits again.
  settleNewForm(harness);
  assert.deepEqual(submitOne(harness).createWorkspace, expected);
});

/** A deterministic field that fills its whole render budget when `full` is set. */
class BudgetField {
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
    if (!data.startsWith("\x1b") && data !== TAB) this.text += data;
  }
  getValue(): string { return this.text; }
  dispose(): void { /* owns nothing */ }
  render(cols: number, rows: number): SessionHostFieldRender {
    const count = this.full ? Math.max(3, rows) : 3;
    const lines = ["─".repeat(cols), `${this.text}`.padEnd(cols).slice(0, cols)];
    while (lines.length < count - 1) lines.push(" ".repeat(cols));
    lines.push("─".repeat(cols));
    return { lines, cursor: { column: 1, row: 1, visible: true }, contentRow: 1 };
  }
}

/** A checked Local clone form whose fields are budget stand-ins, with the URL (and optional branch) typed. */
function budgetClone(branch?: string): { harness: Harness; primary: () => BudgetField } {
  const fields = new Map<string, BudgetField>();
  const harness = newForm({
    cloneWorkspaceSupported: true,
    createTextField: (options: SidebarFieldFactoryOptions): SidebarFieldFactoryResult => {
      const field = new BudgetField(options.initialText ?? "", options.onSubmit);
      fields.set(options.purpose ?? "primary", field);
      return { field: field as unknown as SidebarFieldFactoryResult["field"] };
    },
  });
  harness.send("/srv/repo");
  checkClone(harness);
  fields.get("cloneUrl")!.handleInput(REPO_URL);
  if (branch !== undefined) fields.get("cloneBranch")!.handleInput(branch);
  return { harness, primary: () => fields.get("primary")! }; // the workspace field may be recreated
}

test("a clone choice whose field rows this pane cannot fit is never submitted", () => {
  const { harness, primary } = budgetClone();
  settleNewForm(harness); // the fully drawn 87x20 frame earns its receipt
  failAndRearm(harness, submitOne(harness), "workspace could not be opened"); // a status row now exists
  // The same form in a short pane: the checkboxes fit but the branch row does not.
  const texts = paneTexts(harness, COLS, 10);
  assert.ok(cloneRow(texts) > 0, JSON.stringify(texts));
  assert.ok(urlRow(texts) > 0, JSON.stringify(texts));
  assert.equal(branchRow(texts), -1, `a squeezed pane drew the branch row anyway: ${JSON.stringify(texts)}`);
  assertRefused(harness, "a clone choice with a hidden field row sends nothing, and never as another intent",
    CLONE_WORKSPACE_NOT_DRAWN_NOTICE, COLS, 10);

  // A field that fills its whole budget hides the rows entirely; the intent is
  // kept, the refusal stands, and the workspace editor keeps its exact budget.
  primary().full = true;
  const full = paneTexts(harness, COLS, 10);
  assert.equal(cloneRow(full), -1, `the clone box survived a full pane: ${JSON.stringify(full)}`);
  assertRefused(harness, "a full pane refuses the hidden clone too", CLONE_WORKSPACE_NOT_DRAWN_NOTICE, COLS, 10);
  assert.ok(full.some((line) => line.includes("Workspace: /srv/repo")),
    "the workspace row keeps its row; the one status row carries the newest refusal");
});

test("a pending status row that hides the branch row still settles the owner reply", () => {
  const { harness } = budgetClone("v1.2.3");
  settleNewForm(harness);
  const action = submitOne(harness);
  // The pending status row itself squeezes the branch row out of this pane.
  const texts = paneTexts(harness, COLS, 10);
  assert.equal(branchRow(texts), -1, JSON.stringify(texts));
  assert.ok(texts.some((line) => line.includes("Starting")), "the form shows the request in flight");
  assert.equal(proofHolds(harness, action, action.createWorkspace), true,
    "ownership of the dispatched result survives the squeeze");
  harness.controller.failCreate(action.requestId, "clone failed");
  const after = paneTexts(harness, COLS, 10);
  assert.ok(after.some((line) => line.includes("clone failed")), JSON.stringify(after));
  assert.ok(!after.some((line) => line.includes("Starting")), "the reply settled; nothing is stuck");
});

test("a zero-row budget hides the URL row, keeps the footer, and releases its focus", () => {
  const harness = localClone();
  const texts = paneTexts(harness, COLS, 8); // both checkboxes fit; no clone field row is left
  assert.ok(texts.some((line) => line.includes("create")), "the submit footer survives");
  assert.equal(urlRow(texts), -1, "no URL row is drawn on a zero-row budget");
  // The hidden field released the keyboard in the same render: typing edits the workspace.
  harness.send("X");
  const after = paneTexts(harness, COLS, 8);
  assert.ok(after.some((line) => line.startsWith("> Workspace: /srv/repoX")), JSON.stringify(after));
});

test("a too-small pane revokes keyboard and pointer access to the hidden clone controls", () => {
  const harness = localClone(REPO_URL, "v1.2.3");
  const shown = harness.controller.captureMousePresentation();
  const row = cloneRow(paneTexts(harness));
  // Shrink below any drawable form: the presentation is invalidated, and the
  // previous render's clone visibility flags must not survive it.
  void harness.controller.render(COLS, 5);
  assert.equal(shown.activateFormCloneWorkspaceAt?.(4, row, COLS, ROWS), false,
    "the old checkbox press is refused once the row is gone, even at its old geometry");
  // Shift+Tab twice, then a keystroke, BEFORE the next paint: the ring may
  // never reacquire a hidden clone field (#857 review).
  harness.send(SHIFT_TAB);
  harness.send(SHIFT_TAB);
  harness.send("X");
  const texts = paneTexts(harness);
  assert.ok(texts[urlRow(texts)]!.includes(REPO_URL) && !texts[urlRow(texts)]!.includes("X"),
    `the URL draft is untouched: ${JSON.stringify(texts)}`);
  assert.ok(texts[branchRow(texts)]!.includes("v1.2.3") && !texts[branchRow(texts)]!.includes("X"),
    `the branch draft is untouched: ${JSON.stringify(texts)}`);
});

test("a clone failure keeps its full fixed advice and the footer at 87 columns", () => {
  const harness = localClone(REPO_URL);
  settleNewForm(harness);
  harness.controller.failCreate(submitOne(harness).requestId, cloneFailureNotice("git"));
  const texts = paneTexts(harness, COLS, 12);
  const joined = texts.join(" ").replace(/\s+/gu, " ");
  assert.ok(joined.includes(cloneFailureNotice("git")), `the full fixed reason must be readable: ${JSON.stringify(texts)}`);
  assert.ok(joined.includes("before retrying."), "the advice about a checkout that may remain on disk is never cut off");
  assert.ok(joined.includes("create"), "the footer survives the wrapped feedback");
});

// ---------------------------------------------------------------------------
// Invalid drafts and stale proofs on Local.
// ---------------------------------------------------------------------------

const INVALID_URLS: ReadonlyArray<[string, string]> = [
  ["a malformed URL", "not a url"],
  ["a URL with inline credentials", "https://user:secret@example.com/team/repo.git"], // no secret-bearing URL travels
];

for (const [name, url] of INVALID_URLS) {
  test(`${name} is refused with fixed text; it is never advertised, echoed, or downgraded`, () => {
    const harness = localClone(url);
    assert.equal(witnessedClone(harness), undefined, "an invalid drawn draft is not a creation intent the writer vouches for");
    settleNewForm(harness);
    assertRefused(harness, "an invalid clone request sends nothing", CLONE_WORKSPACE_INVALID_NOTICE);
    const texts = paneTexts(harness);
    assert.ok(texts[urlRow(texts)]!.includes(url), "the draft survives untouched for correction");
    assert.equal(texts.filter((line) => line.includes(url)).length, 1, `the notice never echoes the draft: ${JSON.stringify(texts)}`);
  });
}

test("editing a clone draft after the written frame retires the receipt", () => {
  const harness = localClone(REPO_URL);
  settleNewForm(harness);
  // A later edit mints a new unwritten token: the old receipt authorizes nothing.
  harness.send("/extra");
  void paneTexts(harness);
  assertRefused(harness, "nothing rides the receipt of the earlier text", CREATE_ON_PEER_UNWRITTEN_NOTICE);
});

test("a full redraw after invalidation lets the URL field submit again", () => {
  const harness = localClone(REPO_URL);
  settleNewForm(harness);
  harness.controller.invalidateCreateFormPresentation();
  harness.send("X"); // the last drawn Git URL still owns focus; Workspace is never edited
  assertRefused(harness, "the invalidated URL field cannot submit before a repaint");
  assert.equal(shownUrl(paneTexts(harness)), REPO_URL, "the full redraw keeps URL focus and the original draft");
  settleNewForm(harness); // the repaint earns a fresh receipt
  const action = submitOne(harness);
  assert.equal(action.workspace, "/srv/repo", "the invalidated input did not edit Workspace");
  assert.deepEqual(action.createWorkspace, { clone: { url: REPO_URL } });
});

// Each invalidated focus target consumes input until the next render resolves
// the focus, and a paste it opened keeps that ownership across the redraw.
const INVALIDATED_TARGETS: ReadonlyArray<{ name: string; onToggle: boolean; rows: number }> = [
  { name: "URL field", onToggle: false, rows: 8 }, // no clone field row fits this pane
  { name: "Clone toggle", onToggle: true, rows: 7 }, // no clone checkbox row fits this pane
];

for (const { name, onToggle, rows } of INVALIDATED_TARGETS) {
  test(`input to the invalidated ${name} edits nothing and its paste never reaches Workspace`, () => {
    const harness = localClone(REPO_URL);
    settleNewForm(harness);
    if (onToggle) harness.send(SHIFT_TAB); // back up onto the drawn Clone toggle
    harness.controller.invalidateCreateFormPresentation();
    harness.send("X");
    assertRefused(harness, "a retired receipt authorizes nothing before a repaint");
    harness.send(`${PASTE_START}https://evil.example/`); // the stream OPENS on the invalidated target
    // The redraw resolves the focus: the Workspace editor takes the keyboard.
    void harness.controller.render(COLS, rows);
    harness.send("leak.git"); // the tail and the closer arrive with Workspace focused
    harness.send(PASTE_END);
    settleNewForm(harness); // a fresh complete frame may authorize again
    const action = submitOne(harness);
    assert.equal(action.workspace, "/srv/repo", "neither X nor the paste tail edited the destination");
    assert.deepEqual(action.createWorkspace, { clone: { url: REPO_URL } },
      "the invalidated target left the URL field exactly as drawn");
  });
}

// ---------------------------------------------------------------------------
// Paste: whole, literal, owned until the closer, and refused rather than repaired.
// ---------------------------------------------------------------------------

const REFUSED_PASTES: ReadonlyArray<{ name: string; inBranch?: boolean; chunks: string[]; probe: string }> = [
  { name: "a newline the single-line editor would rewrite",
    chunks: [`${PASTE_START}https://example.com/team/\nrepo.git${PASTE_END}`], probe: "repo.git" },
  { name: "a lone surrogate", chunks: [`${PASTE_START}git@example.com:team/\ud800repo.git`, PASTE_END], probe: "repo.git" },
  { name: "a control character", inBranch: true, chunks: [`${PASTE_START}v1\u0007.2${PASTE_END}`], probe: "v1" },
];

for (const { name, inBranch, chunks, probe } of REFUSED_PASTES) {
  test(`a clone paste with ${name} is refused whole and leaves the editor usable`, () => {
    const harness = localClone();
    if (inBranch) harness.send(TAB);
    const row = inBranch ? branchRow : urlRow;
    for (const chunk of chunks) harness.send(chunk);
    let texts = paneTexts(harness);
    assert.ok(!texts[row(texts)]!.includes(probe), `the malformed paste must never be repaired into the field: ${JSON.stringify(texts)}`);
    assert.ok(showsNotice(texts, CLONE_WORKSPACE_INVALID_NOTICE), JSON.stringify(texts));
    // The editor never saw a fragment, so it is not stuck in paste mode.
    harness.send("Q");
    texts = paneTexts(harness);
    assert.ok(texts[row(texts)]!.endsWith("Q"), `typing after the refused paste lands normally: ${JSON.stringify(texts)}`);
    settleNewForm(harness);
    assertRefused(harness, "nothing is submitted after a refused paste");
  });
}

test("a streamed clone paste is delivered once, whole; a refused stream leaves the draft and editor usable", () => {
  const harness = localClone();
  // Until the closer lands, none of it may reach the single-line editor: a
  // fragment would latch it into paste mode, and a swallowed closer would
  // wedge it (#857 review).
  harness.send(`${PASTE_START}git@example.com:team/`);
  let texts = paneTexts(harness);
  assert.ok(!texts[urlRow(texts)]!.includes("git@"), `no fragment of an incomplete paste reaches the field: ${JSON.stringify(texts)}`);
  harness.send("repo.git");
  harness.send(PASTE_END);
  texts = paneTexts(harness);
  assert.equal(shownUrl(texts), "git@example.com:team/repo.git", "the completed paste lands whole");
  // A stream the gate must refuse — newline in the body — is refused whole,
  // and because the editor never saw a fragment it is not stuck in paste mode.
  harness.send(`${PASTE_START}https://x.example/a\nb`);
  harness.send(PASTE_END);
  texts = paneTexts(harness);
  assert.ok(showsNotice(texts, CLONE_WORKSPACE_INVALID_NOTICE), JSON.stringify(texts));
  assert.equal(shownUrl(texts), "git@example.com:team/repo.git", "the refused stream leaves the existing draft intact");
  harness.send("X");
  assert.equal(shownUrl(paneTexts(harness)), "git@example.com:team/repo.gitX", "typing after the refused stream appends normally");
});

test("a mid-field paste keeps the caret where the operator left it", () => {
  const harness = localClone("https://example.com/ab");
  harness.send("\x1b[D"); // the caret now sits between "a" and "b"
  harness.send(`${PASTE_START}X${PASTE_END}`);
  harness.send("Y"); // the keystroke after the paste lands right behind the X
  const texts = paneTexts(harness);
  assert.equal(shownUrl(texts), "https://example.com/aXYb", "the typed Y follows the pasted X");
  settleNewForm(harness);
  assert.deepEqual(submitOne(harness).createWorkspace, { clone: { url: "https://example.com/aXYb" } });
});

test("an interrupted partial paste opener is dropped and its keystroke never edits the field", () => {
  const harness = localClone();
  // A partial bracketed-paste opener parks in the carry and opens the buffer.
  // The next event is NOT paste data, so the whole buffered stream is dropped
  // — and the buffered text and the keystroke alike never reach the field.
  harness.send("\x1b[20");
  harness.send("X");
  const texts = paneTexts(harness);
  assert.ok(!texts[urlRow(texts)]!.includes("X"), `the keystroke that dropped the stream is consumed: ${JSON.stringify(texts)}`);
  assert.ok(!texts[urlRow(texts)]!.includes("\x1b"), "no buffered paste bytes reached the field");
});

test("a paste arriving while a clone request is pending is consumed and dropped", () => {
  const harness = localClone(REPO_URL);
  settleNewForm(harness);
  submitOne(harness);
  const before = paneTexts(harness);
  assert.ok(before.some((line) => line.includes("Starting (request 1)")), "the clone create is pending");
  harness.send(`${PASTE_START}https://evil.example/other${PASTE_END}`);
  assert.deepEqual(paneTexts(harness), before,
    "a paste cannot move the proof of a dispatched request; the pending form is untouched while the owner settles");
});

test("clicking Clone off between paste chunks leaves the Workspace draft untouched", () => {
  const harness = localClone();
  harness.send(`${PASTE_START}git@example.com:team/`);
  // The operator clicks the checked box OFF while the paste stream is open:
  // the fields go away, but the stream's bytes still belong to the paste gate.
  let texts = paneTexts(harness);
  assert.equal(harness.controller.captureMousePresentation().activateFormCloneWorkspaceAt?.(4, cloneRow(texts), COLS, ROWS),
    true, "the drawn checked box still toggles");
  harness.send("repo.git"); // the body's tail arrives after the dismissal
  harness.send(PASTE_END);
  texts = paneTexts(harness);
  assert.ok(!texts.some((line) => line.includes("git@example.com")), `the abandoned stream reaches nothing: ${JSON.stringify(texts)}`);
  const row = workspaceRow(texts);
  assert.ok(texts[row]!.includes("/srv/repo"), "the Workspace draft is exactly what the operator typed");
  harness.send("X"); // the first ordinary key after the closer routes normally
  texts = paneTexts(harness);
  assert.ok(texts[row]!.includes("/srv/repoX"), `typing after the drained stream lands in the workspace editor: ${JSON.stringify(texts)}`);
});

test("a settled Local clone between paste chunks forwards nothing to the newly focused child", () => {
  const harness = localClone(REPO_URL);
  settleNewForm(harness);
  submitOne(harness);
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

// ---------------------------------------------------------------------------
// Pointer: only the drawn row, its drawn state, and its drawn geometry.
// ---------------------------------------------------------------------------

for (const branch of [undefined, "topic"]) {
  test(`clicking Clone off before redraw preserves the last ${branch ? "branch" : "URL"} edit`, () => {
    const harness = localClone(REPO_URL, branch);
    const row = cloneRow(paneTexts(harness));
    const shown = harness.controller.captureMousePresentation();
    harness.send("X");
    assert.equal(shown.activateFormCloneWorkspaceAt?.(4, row, COLS, ROWS), true);
    const offRow = cloneRow(paneTexts(harness));
    assert.equal(harness.controller.captureMousePresentation().activateFormCloneWorkspaceAt?.(4, offRow, COLS, ROWS), true);
    const clone = branch ? { url: REPO_URL, branch: branch + "X" } : { url: REPO_URL + "X" };
    assert.deepEqual(witnessedClone(harness), { clone });
  });
}

test("a press on the drawn clone box toggles exactly the drawn state; anything else refuses", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  const row = cloneRow(paneTexts(harness));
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
  assert.equal(harness.controller.captureMousePresentation().activateFormRowAt(2, row, COLS, ROWS), true);
  assert.equal(paneTexts(harness)[row], CLONE_OFF);
  const again = harness.controller.captureMousePresentation();
  assert.equal(again.activateFormRowAt(0, row, COLS, ROWS), true, "a prefix press focuses");
  assert.equal(paneTexts(harness)[row], CLONE_OFF_FOCUSED);
  // The authorization identity changes with the drawn state, so Main needs a
  // new written boundary before a press can act on the toggled row.
  harness.send(SPACE);
  void paneTexts(harness);
  assert.notEqual(harness.controller.captureMousePresentation().authorizationKey, again.authorizationKey);
  assert.deepEqual(harness.focusedActions(), [], "pointer toggles submit nothing");
});

test("mouse-enabled clone takes the keyboard from every sibling and each drawn field row takes it back", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  const press = (column: number, row: number): void => {
    assert.equal(harness.controller.captureMousePresentation().activateFormRowAt(column, row, COLS, ROWS), true,
      `the press at row ${row}, column ${column} must act`);
  };
  const row = cloneRow(paneTexts(harness));
  for (const column of [0, 4]) { // a prefix press focuses the box, then a value press toggles it ON
    assert.equal(harness.controller.captureMousePresentation().activateFormCloneWorkspaceAt?.(column, row, COLS, ROWS), true);
    void paneTexts(harness);
  }
  let shown = paneTexts(harness);
  assert.ok(shown[urlRow(shown)]!.startsWith(URL_FOCUSED),
    `the mouse-enabled clone owns the keyboard in its URL row: ${JSON.stringify(shown)}`);
  assert.ok(!shown.some((line) => line.startsWith("> Host:") || line.startsWith("> [")),
    "no Host line or checkbox keeps the focus while a field owns the keyboard");
  // The workspace row keeps a written target: a press returns the keyboard.
  press(20, workspaceRow(shown));
  shown = paneTexts(harness);
  assert.ok(shown[workspaceRow(shown)]!.startsWith("> Workspace:"), JSON.stringify(shown));
  assert.ok(!shown.some((line) => line.startsWith("> Host:")));
  // The URL and branch rows are clickable too, in either order.
  for (const [find, prefix, column, key] of [[urlRow, URL_FOCUSED, 20, "Z"], [branchRow, BRANCH_FOCUSED, 40, "q"]] as const) {
    press(column, find(shown));
    harness.send(key);
    shown = paneTexts(harness);
    assert.ok(shown[find(shown)]!.startsWith(prefix) && shown[find(shown)]!.includes(key),
      `a press on the drawn row takes the keyboard back: ${JSON.stringify(shown)}`);
  }
});

test("a directory-row pointer focus takes the keyboard from the URL field", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  checkClone(harness); // the keyboard is in the URL field
  const dirRow = rowOf(paneTexts(harness), /Create missing workspace directory/);
  assert.equal(harness.controller.captureMousePresentation().activateFormCreateWorkspaceAt?.(0, dirRow, COLS, ROWS), true,
    "a prefix press focuses the directory box");
  const focused = paneTexts(harness);
  assert.ok(focused[dirRow]!.startsWith("> [ ]"), `the directory box shows the focus marker: ${JSON.stringify(focused)}`);
  harness.send(SPACE);
  const after = paneTexts(harness);
  assert.ok(after[dirRow]!.includes("[x]"), "Space toggles the choice the operator sees focused");
  assert.ok(after[cloneRow(after)]!.includes("[ ]"), "checking the directory box cleared the clone choice");
});

// ---------------------------------------------------------------------------
// Remote capabilities: the box and its proof follow the owner's reported lanes.
// ---------------------------------------------------------------------------

test("an unsupported destination shows no clone box; a checked box moves with the Host and refuses", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  checkClone(harness); // checked on Local
  backToWorkspace(harness);
  chooseRemoteHost(harness);
  const notice = cloneWorkspaceUnsupportedNotice("Lab Alpha");
  let texts = paneTexts(harness);
  const row = cloneRow(texts);
  assert.ok(row > 0, `a checked clone box was silently dropped by a Host change: ${JSON.stringify(texts)}`);
  assert.ok(texts[row]!.startsWith(`${CLONE_ON} (uns`), JSON.stringify(texts));
  assert.ok(showsNotice(texts, notice), JSON.stringify(texts));
  settleNewForm(harness);
  assertRefused(harness, "an unsupported checked box sends nothing", notice);
  // Clearing it clears the notice and the row. With the box checked the drawn
  // bottom is the branch field, so the ring is Host, branch, URL, clone box.
  harness.send(SHIFT_TAB); // editor -> Host
  harness.send(SHIFT_TAB); // Host -> branch field (the drawn bottom)
  harness.send(SHIFT_TAB); // branch -> URL
  harness.send(SHIFT_TAB); // URL -> clone checkbox
  texts = paneTexts(harness);
  assert.ok(texts[cloneRow(texts)]!.startsWith("> [x]"), JSON.stringify(texts));
  harness.send(SPACE);
  texts = paneTexts(harness);
  assert.equal(cloneRow(texts), -1, "an unchecked box on a Host that cannot clone is not shown");
  assert.equal(showsNotice(texts, notice), false);
});

// Each capability the remote clone builds on: clone support itself, the
// existing-workspace creation lane, and the owner's affirmative Pi lane.
const WITHDRAWALS: ReadonlyArray<{ name: string; withdrawn: PeerUiHost; refusal: string; boxUnsupported: boolean }> = [
  { name: "clone support", withdrawn: peerHost("lab-a", "Lab Alpha"),
    refusal: cloneWorkspaceUnsupportedNotice("Lab Alpha"), boxUnsupported: true },
  { name: "existing-workspace support alone", withdrawn: cloningHost({ createWorkspaceSupported: false }),
    refusal: cloneWorkspaceUnsupportedNotice("Lab Alpha"), boxUnsupported: true },
  { name: "the Pi lane alone", withdrawn: cloningHost({ createSupported: false }),
    refusal: PI_LANE_REFUSAL, boxUnsupported: false },
];

for (const { name, withdrawn, refusal, boxUnsupported } of WITHDRAWALS) {
  test(`withdrawing ${name} retires the written receipt and fails an in-flight clone as uncertain`, () => {
    const harness = remoteForm();
    const withdraw = (): void => harness.controller.setPeerUiSnapshot(peerSnapshot([withdrawn]));
    checkClone(harness, REPO_URL);
    const written = settleNewForm(harness);
    assert.deepEqual(written.createWorkspace, { clone: { url: REPO_URL } });
    // The capability disappears and returns with nothing painted in between.
    withdraw();
    assert.equal(harness.controller.isCreateFormRenderCurrent(written.renderToken), false,
      `withdrawing ${name} retires the receipt before the capability returns`);
    setLabAlpha(harness);
    assert.equal(harness.controller.isCreateFormRenderCurrent(written.renderToken), false,
      "the frame written under the earlier observation stays retired");
    assertRefused(harness, "nothing is sent from the retired receipt");
    // While withdrawn, the invalidated slot consumes input until the next render
    // resolves the focus; that render redraws the refusing form, then Enter runs.
    withdraw();
    void harness.controller.render(COLS, ROWS);
    assertRefused(harness, `a destination without ${name} never receives a clone`, refusal);

    // In flight: the last-instant proof is lost the same way, as uncertainty,
    // and the capability's return does not resurrect the request.
    setLabAlpha(harness);
    void paneTexts(harness);
    settleNewForm(harness);
    const action = submitOne(harness);
    assert.deepEqual(action.createWorkspace, { clone: { url: REPO_URL } });
    withdraw();
    assert.equal(proofHolds(harness, action, action.createWorkspace), false, `withdrawing ${name} retires the pending clone`);
    let texts = paneTexts(harness);
    assert.ok(showsNotice(texts, CREATE_ON_PEER_UNCERTAIN_NOTICE),
      `withdrawing ${name} shows uncertainty before the capability returns: ${JSON.stringify(texts)}`);
    if (boxUnsupported) {
      assert.ok(texts[cloneRow(texts)]!.startsWith(`${CLONE_ON} (uns`),
        `the intent is kept, visibly unsupported, for an explicit retry: ${JSON.stringify(texts)}`);
    }
    setLabAlpha(harness);
    texts = paneTexts(harness);
    assert.ok(showsNotice(texts, CREATE_ON_PEER_UNCERTAIN_NOTICE), JSON.stringify(texts));
  });
}

test("a remote clone offer requires the creation lane, and a Pi clone the owner's affirmative Pi lane", () => {
  // Clone support alone: an unchecked box on that destination is not drawn at all.
  const bare = remoteForm({ createWorkspaceSupported: false });
  assert.equal(cloneRow(paneTexts(bare)), -1, "clone support alone never offers the box without the creation lane");

  // An absent lane flag keeps its legacy meaning for ordinary creates but
  // never vouches for a Pi clone: the box is offered, the submission refuses.
  const missing = remoteForm({ createSupported: undefined });
  checkClone(missing, REPO_URL);
  settleNewForm(missing);
  assertRefused(missing, "an owner without an affirmative Pi lane never receives a Pi clone", PI_LANE_REFUSAL);

  // A frame that drew a native provider never authorizes a Pi clone
  // submitted before the new provider is written.
  const switched = remoteForm(NATIVE_OWNER);
  pressProvider(switched); // selects the owner's native provider
  checkClone(switched, REPO_URL);
  settleNewForm(switched); // the written frame drew the NATIVE provider
  pressProvider(switched); // cycles back to Pi
  assertRefused(switched, "a written frame that drew a native provider never authorizes a Pi clone");
});

test("an early provider refusal from the URL field re-arms it for the next Enter", () => {
  const harness = remoteForm(NATIVE_OWNER, true, { nativeCliTargets: TARGETS });
  checkClone(harness, REPO_URL);
  // The owner withdraws the advertised native target: Enter from the URL field
  // is refused by the provider-scope fence before any frame proof.
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  void paneTexts(harness);
  assertRefused(harness, "the refusal sends nothing");
  // Re-advertised, and the provider re-selected with a pointer press (which
  // leaves the keyboard in the URL field): the SAME field must submit on the
  // next Enter — a refusal never leaves it latched as settled.
  setLabAlpha(harness, NATIVE_OWNER);
  void paneTexts(harness);
  pressProvider(harness);
  settleNewForm(harness);
  assert.deepEqual(submitOne(harness).createWorkspace, { clone: { url: REPO_URL } },
    "a refusal never leaves a settled clone field that silently swallows the next Enter");
});

test("an early provider refusal from the Workspace row leaves that row ready for the retry", () => {
  const harness = remoteForm();
  checkClone(harness, REPO_URL);
  backToWorkspace(harness);
  // The owner withdraws the Pi lane; Enter FROM THE WORKSPACE ROW is refused
  // early — before any frame proof — and must not settle the submitting row.
  setLabAlpha(harness, { createSupported: false });
  void paneTexts(harness);
  assertRefused(harness, "the refusal sends nothing", PI_LANE_REFUSAL);
  // The SAME Workspace row must still accept edits...
  harness.send("Z");
  const texts = paneTexts(harness);
  assert.ok(texts[workspaceRow(texts)]!.startsWith("> Workspace:") && texts[workspaceRow(texts)]!.includes("newZ"),
    `the Workspace row still takes keystrokes after the refusal: ${JSON.stringify(texts)}`);
  harness.send("\x7f"); // remove the probe keystroke
  // ...and a fresh written frame must let it submit the retry.
  setLabAlpha(harness);
  void paneTexts(harness);
  settleNewForm(harness);
  assert.deepEqual(submitOne(harness).createWorkspace, { clone: { url: REPO_URL } },
    "the refusal never leaves the Workspace editor swallowing Enter");
});
