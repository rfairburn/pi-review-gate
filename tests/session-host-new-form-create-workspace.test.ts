/**
 * Focused regressions for the New form's Workspace selector "Create directory"
 * choice (#493 terminal UI slice, revised by the #857 Workspace selector).
 *
 * The choice is a request-specific operator intent: every form opens on "Use
 * existing directory", the selector is drawn directly above the Path field for a
 * Host that supports creation (always Local; a remote destination only while its
 * coordinator reports `createWorkspaceSupported`), and a selected "Create
 * directory" is kept — visible, changeable, and refused at submit — when a Host
 * change lands on a destination that cannot honor it. A selected creation rides
 * the exact written frame that drew it into the local create, the remote Pi
 * create, and the remote native create; a "Use existing directory" submission
 * keeps every existing action shape byte for byte.
 *
 * These tests drive the real `SidebarController` with the real pinned native
 * field (or a deterministic stand-in where a full-budget field is needed), and
 * settle writer receipts exactly the way Main does.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "pi-session-host-tui";

import type { SessionHostFieldRender, SessionHostFieldSubmission } from "../src/session-host/field-editor";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import {
  CREATE_ON_PEER_UNCERTAIN_NOTICE,
  CREATE_ON_PEER_UNWRITTEN_NOTICE,
  CREATE_WORKSPACE_NOT_DRAWN_NOTICE,
  SIDEBAR_GENERATED_SGR_ALLOWLIST,
  createWorkspaceUnsupportedNotice,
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
const ESCAPE = "\x1b";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

const COLS = 87;
const ROWS = 20;
const EXISTING = "Use existing directory";
const DIRECTORY = "Create directory";

/** One drawn selector row at a pane at least 60 columns wide. */
const choiceRow = (name: string, value: string, focused = false): string =>
  `${focused ? ">" : " "} ${name.padEnd(15)}[ ${value.padEnd(Math.max(26, value.length))} ]`;
const workspaceChoice = (value: string, focused = false): string => choiceRow("Workspace", value, focused);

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

function workspaceRow(texts: readonly string[]): number {
  return rowOf(texts, (line) => /^[ >] Workspace /u.test(line));
}

function pathRow(texts: readonly string[]): number {
  return rowOf(texts, (line) => /^[ >] Path(?: |$)/u.test(line));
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

/** A connected destination whose owner negotiated workspace creation (#493). */
function creatingHost(id = "lab-a", label = "Lab Alpha", overrides: Partial<PeerUiHost> = {}): PeerUiHost {
  return peerHost(id, label, { createWorkspaceSupported: true, ...overrides });
}

const CREATE_FOCUSED = `${">".padEnd(17)}[ Create session ]`;

/** From Path or Create session, Shift+Tab reaches the Workspace selector drawn directly above Path. */
function focusWorkspace(harness: Harness, cols = COLS, rows = ROWS): void {
  if (paneTexts(harness, cols, rows).some((line) => /^> +\[ Create session \]/.test(line))) harness.send(SHIFT_TAB);
  harness.send(SHIFT_TAB);
  const texts = paneTexts(harness, cols, rows);
  assert.ok(texts[workspaceRow(texts)]?.startsWith("> Workspace"),
    `the Workspace selector did not take the focus: ${JSON.stringify(texts)}`);
}

/** From Path, focus Workspace, cycle it once to Create directory, and return to Path. */
function chooseCreateDirectory(harness: Harness): void {
  focusWorkspace(harness);
  harness.send(DOWN);
  harness.send(ESCAPE);
  const texts = paneTexts(harness);
  assert.equal(texts[workspaceRow(texts)], workspaceChoice(DIRECTORY), JSON.stringify(texts));
}

/** From Path, walk Shift+Tab up to Host, select the n-th next destination, and return to Path. */
function chooseRemoteHost(harness: Harness, steps = 1): void {
  for (let guard = 0; guard < 3 && !paneTexts(harness).some((line) => line.startsWith("> Host")); guard += 1) {
    harness.send(SHIFT_TAB);
  }
  assert.ok(paneTexts(harness).some((line) => line.startsWith("> Host")), "Host never took the focus");
  for (let step = 0; step < steps; step += 1) harness.send(DOWN);
  harness.send(ESCAPE); // a selector's Escape returns to Path
  assert.ok(paneTexts(harness).some((line) => line.startsWith("> Path")));
}

// ---------------------------------------------------------------------------
// Default Use existing, request specific, drawn directly above the Path field.
// ---------------------------------------------------------------------------

test("every New form opens on Use existing directory, drawn directly above the Path field", () => {
  const harness = newForm();
  const texts = paneTexts(harness);
  const row = workspaceRow(texts);
  assert.ok(row > 0, JSON.stringify(texts));
  // Workspace, a blank row, the Path field's top rule, then the focused Path row.
  assert.equal(texts[row], workspaceChoice(EXISTING), JSON.stringify(texts));
  assert.equal(texts[row + 1], "");
  assert.equal(texts[row + 3], "> Path", JSON.stringify(texts));
  // The Path editor — not the selector — owns the caret.
  const rendered = harness.controller.render(COLS, ROWS);
  assert.deepEqual(rendered.cursor, { column: 17, row: row + 3 });

  // Choose Create directory, abandon the form, and reopen: the intent is never remembered.
  focusWorkspace(harness);
  harness.send(DOWN);
  assert.equal(paneTexts(harness)[row], workspaceChoice(DIRECTORY, true), "the selector keeps the focus");
  harness.send(ESCAPE); // leaves the selector for Path (no cancel)
  assert.equal(harness.controller.focus, "form", "Escape on the selector only leaves the control");
  assert.equal(paneTexts(harness)[row + 3], "> Path");
  harness.send(ESCAPE); // a fresh Escape in Path cancels the form
  assert.notEqual(harness.controller.focus, "form");
  void harness.controller.render(40, 20);
  harness.send(ENTER);
  assert.equal(harness.controller.focus, "form");
  const reopened = paneTexts(harness);
  assert.equal(reopened[workspaceRow(reopened)], workspaceChoice(EXISTING), "a reopened New form uses existing again");
  assert.deepEqual(harness.focusedActions().filter((action) => action.type !== "visibility"), [],
    "cycling and leaving the selector emitted nothing");
});

test("Use existing directory keeps the exact Local create action", () => {
  const harness = newForm();
  harness.send("/workspace");
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [{ type: "create", requestId: 1, workspace: "/workspace" }],
    "no createWorkspace, formGeneration, or renderToken travels for Use existing directory");
});

// ---------------------------------------------------------------------------
// Keyboard: the ring follows the drawn order; the editor's own keys are intact.
// ---------------------------------------------------------------------------

test("Shift+Tab walks Workspace, Host, then Create session; Space and arrows cycle Workspace, and nothing reaches the hidden editor", () => {
  const harness = newForm();
  harness.send("/draft");
  focusWorkspace(harness);
  let texts = paneTexts(harness);
  const row = workspaceRow(texts);
  // The caret belongs to the drawn control while it owns the focus.
  assert.equal(harness.controller.render(COLS, ROWS).cursor?.row, row);

  harness.send(SPACE);
  assert.equal(paneTexts(harness)[row], workspaceChoice(DIRECTORY, true), "Space cycles Workspace");
  // Typing and a paste are consumed by the focused control: the Path underneath
  // is never edited.
  harness.send("zz");
  harness.send(`${PASTE_START}/pasted${PASTE_END}`);
  texts = paneTexts(harness);
  assert.ok(texts.some((line) => line.startsWith("  Path           /draft") && !line.includes("zz") && !line.includes("pasted")),
    JSON.stringify(texts));
  harness.send(DOWN); // Local offers only Use existing and Create directory here: wraps
  assert.equal(paneTexts(harness)[row], workspaceChoice(EXISTING, true));
  harness.send("\x1b[A"); // Up steps back
  assert.equal(paneTexts(harness)[row], workspaceChoice(DIRECTORY, true));

  // Shift+Tab steps up to Host and then wraps through Create session to Path; Tab
  // from Host walks down.
  harness.send(SHIFT_TAB);
  assert.ok(paneTexts(harness).includes(choiceRow("Host", "Local", true)));
  harness.send(SHIFT_TAB);
  assert.ok(paneTexts(harness).includes(CREATE_FOCUSED));
  harness.send(SHIFT_TAB);
  texts = paneTexts(harness);
  assert.equal(texts.some((line) => line.startsWith("> ") && !line.startsWith("> Path")), false, JSON.stringify(texts));
  assert.equal(texts[row], workspaceChoice(DIRECTORY), "leaving the control keeps the chosen intent");
  harness.send("/x");
  assert.ok(paneTexts(harness).some((line) => line.startsWith("> Path           /draft/x")),
    "the editor owns typing again");
  harness.send(SHIFT_TAB); // Workspace
  harness.send(SHIFT_TAB); // Host
  harness.send(TAB);
  assert.equal(paneTexts(harness)[row], workspaceChoice(DIRECTORY, true), "Tab from Host reaches Workspace");
  harness.send(TAB);
  assert.ok(paneTexts(harness).some((line) => line.startsWith("> Path")), "Tab from Workspace enters Path");
  assert.deepEqual(harness.focusedActions(), [], "focus moves and cycles never submit anything");
});

test("with a Provider line Shift+Tab from Path walks Workspace, Provider, Host, then wraps through Create session", () => {
  const harness = newForm({ nativeCliTargets: TARGETS });
  harness.send(SHIFT_TAB);
  assert.ok(paneTexts(harness).includes(workspaceChoice(EXISTING, true)));
  harness.send(SHIFT_TAB);
  assert.ok(paneTexts(harness).includes(choiceRow("Provider", "Pi", true)));
  harness.send(SHIFT_TAB);
  assert.ok(paneTexts(harness).includes(choiceRow("Host", "Local", true)));
  harness.send(SHIFT_TAB);
  assert.ok(paneTexts(harness).includes(CREATE_FOCUSED));
  harness.send(SHIFT_TAB);
  assert.equal(paneTexts(harness).some((line) => line.startsWith("> ") && !line.startsWith("> Path")), false,
    "the ring returned to Path");
  // Forward Tab from the Host line walks the drawn order down to Path.
  for (let step = 0; step < 3; step += 1) harness.send(SHIFT_TAB);
  harness.send(TAB);
  assert.ok(paneTexts(harness).includes(choiceRow("Provider", "Pi", true)));
  harness.send(TAB);
  assert.ok(paneTexts(harness).includes(workspaceChoice(EXISTING, true)));
  harness.send(TAB);
  assert.ok(paneTexts(harness).some((line) => line.startsWith("> Path")));
});

// ---------------------------------------------------------------------------
// Local Create directory submission rides the exact written frame.
// ---------------------------------------------------------------------------

test("Local Create directory requires a written frame showing that choice", () => {
  const harness = newForm();
  chooseCreateDirectory(harness);
  harness.send("/srv/new");
  // Not yet written: the drawn creating frame has no receipt, so nothing is sent
  // and the request is never quietly sent as an ordinary create.
  void paneTexts(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  let texts = paneTexts(harness);
  assert.deepEqual(harness.focusedActions(), [], "an unwritten creating frame sends nothing");
  assert.ok(showsNotice(texts, CREATE_ON_PEER_UNWRITTEN_NOTICE), JSON.stringify(texts));
  assert.equal(texts[workspaceRow(texts)], workspaceChoice(DIRECTORY), "the refusal keeps the chosen intent");

  settleNewForm(harness);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.equal(drawn?.hostKind, "local");
  assert.equal(drawn?.createWorkspace, true, "the written frame records the drawn Create directory");
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [{
    type: "create",
    requestId: 1,
    workspace: "/srv/new",
    createWorkspace: true,
    formGeneration: drawn!.formGeneration,
    renderToken: drawn!.renderToken,
  }]);
  assert.equal(harness.controller.createStillCurrent({
    requestId: 1, formGeneration: drawn!.formGeneration, workspace: "/srv/new", createWorkspace: true,
  }), true, "the pending creating request owns the form");
  assert.equal(harness.controller.createStillCurrent({
    requestId: 1, formGeneration: drawn!.formGeneration, workspace: "/srv/new",
  }), false, "a proof for the other intent never holds");
  texts = paneTexts(harness);
  assert.ok(texts.some((line) => line.includes("Starting (request 1)")), JSON.stringify(texts));
});

test("Use existing directory adds no Local receipt or writer boundary", () => {
  const harness = newForm();
  void paneTexts(harness);
  assert.equal(harness.controller.captureCreateFormPresentation(), undefined);
  focusWorkspace(harness);
  harness.send(SPACE);
  void paneTexts(harness);
  const directory = harness.controller.captureCreateFormPresentation();
  assert.equal(directory?.createWorkspace, true, "choosing Create directory mints a Local candidate");
  harness.send(SPACE);
  void paneTexts(harness);
  assert.equal(harness.controller.captureCreateFormPresentation(), undefined,
    "returning to Use existing directory restores the unchanged receipt-free Local path");
});

// ---------------------------------------------------------------------------
// Pointer: only the drawn row, its drawn state, and its drawn geometry.
// ---------------------------------------------------------------------------

test("a click cycles the drawn Workspace value and refuses stale clicks", () => {
  const harness = newForm();
  const texts = paneTexts(harness);
  const row = workspaceRow(texts);
  const value = 19; // inside the drawn bracketed value
  const shown = harness.controller.captureMousePresentation();
  assert.equal(shown.activateFormWorkspaceAt?.(value, row + 1, COLS, ROWS), false, "another row refuses");
  assert.equal(shown.activateFormWorkspaceAt?.(value, row, COLS - 1, ROWS), false, "another geometry refuses");
  assert.equal(shown.activateFormWorkspaceAt?.(value, row, COLS, ROWS + 1), false);
  assert.equal(shown.activateFormWorkspaceAt?.(value, row, COLS, ROWS), true, "the drawn value cycles");
  let after = paneTexts(harness);
  assert.equal(after[row], workspaceChoice(DIRECTORY), "a value press cycles and leaves Path focused");
  assert.equal(after[pathRow(after)], "> Path");
  // The same captured presentation drew Use existing; replaying it can never act
  // on a selection that frame did not show.
  assert.equal(shown.activateFormWorkspaceAt?.(value, row, COLS, ROWS), false,
    "a stale presentation whose drawn state changed refuses");
  assert.equal(shown.activateFormRowAt(value, row, COLS, ROWS), false, "the form-row dispatcher refuses it too");
  // A fresh presentation cycles through the form-row dispatcher Main uses, and a
  // press on the label only focuses the control.
  const fresh = harness.controller.captureMousePresentation();
  assert.equal(fresh.activateFormRowAt(value, row, COLS, ROWS), true);
  assert.equal(paneTexts(harness)[row], workspaceChoice(EXISTING));
  const again = harness.controller.captureMousePresentation();
  assert.equal(again.activateFormRowAt(2, row, COLS, ROWS), true, "a label press focuses");
  after = paneTexts(harness);
  assert.equal(after[row], workspaceChoice(EXISTING, true));
  assert.equal(after[pathRow(after)], "  Path");
  // The authorization identity changes with the drawn state, so Main needs a new
  // written boundary before a press can act on the changed row.
  harness.send(SPACE);
  void paneTexts(harness);
  assert.notEqual(harness.controller.captureMousePresentation().authorizationKey, again.authorizationKey);
  assert.deepEqual(harness.focusedActions(), [], "pointer cycles submit nothing");
});

// ---------------------------------------------------------------------------
// Remote: supported owners show it; a Host change keeps the intent.
// ---------------------------------------------------------------------------

test("only a supporting host offers the Workspace selector on a fresh form", () => {
  const harness = newForm();
  harness.controller.setPeerUiSnapshot(peerSnapshot([
    peerHost("lab-a", "Lab Alpha"),
    creatingHost("lab-b", "Lab Beta"),
    peerHost("lab-c", "Lab Gamma", { createWorkspaceSupported: false }),
  ]));
  chooseRemoteHost(harness, 1);
  let texts = paneTexts(harness);
  assert.ok(texts.includes(choiceRow("Host", "Lab Alpha")), JSON.stringify(texts));
  assert.equal(workspaceRow(texts), -1, "an owner that never reported support (legacy) offers no selector");
  harness.send(SHIFT_TAB); // Host
  harness.send(SHIFT_TAB); // Create session
  harness.send(SHIFT_TAB); // no selector to stop on: straight back to Path
  assert.equal(paneTexts(harness).some((line) => line.startsWith("> ") && !line.startsWith("> Path")), false,
    "the ring never stops on an absent selector");

  chooseRemoteHost(harness, 1);
  texts = paneTexts(harness);
  assert.ok(texts.includes(choiceRow("Host", "Lab Beta")), JSON.stringify(texts));
  assert.equal(texts[workspaceRow(texts)], workspaceChoice(EXISTING));

  chooseRemoteHost(harness, 1);
  texts = paneTexts(harness);
  assert.ok(texts.includes(choiceRow("Host", "Lab Gamma")), JSON.stringify(texts));
  assert.equal(workspaceRow(texts), -1, "an owner that reports false offers no selector");
});

test("changing Host keeps Create directory visible and clearable but blocks unsupported submission", () => {
  const harness = newForm();
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  chooseCreateDirectory(harness);
  chooseRemoteHost(harness, 1);
  let texts = paneTexts(harness);
  const row = workspaceRow(texts);
  assert.ok(row > 0, `a chosen Create directory was silently dropped by a Host change: ${JSON.stringify(texts)}`);
  // The row itself says why it cannot be honored, and is never downgraded.
  assert.equal(texts[row], workspaceChoice(`${DIRECTORY} (unsupported here)`), JSON.stringify(texts));
  assert.ok(showsNotice(texts, createWorkspaceUnsupportedNotice("Lab Alpha")), JSON.stringify(texts));

  // Submission refuses, and is never sent without the intent.
  harness.send("/srv/owner/new");
  settleNewForm(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  texts = paneTexts(harness);
  assert.deepEqual(harness.focusedActions(), [], "an unsupported Create directory sends nothing");
  assert.ok(showsNotice(texts, createWorkspaceUnsupportedNotice("Lab Alpha")), JSON.stringify(texts));
  assert.ok(texts.some((line) => line.includes("/srv/owner/new")), "the draft survives the refusal");

  // The operator changes it with the drawn control; the row then leaves the screen
  // and takes the keyboard back to Path, and an ordinary create proceeds.
  focusWorkspace(harness);
  harness.send(DOWN);
  texts = paneTexts(harness);
  assert.equal(workspaceRow(texts), -1, "Use existing directory on a Host that cannot create is not shown");
  assert.equal(showsNotice(texts, createWorkspaceUnsupportedNotice("Lab Alpha")), false,
    "changing the selection clears its notice");
  harness.send("x");
  assert.ok(paneTexts(harness).some((line) => line.includes("/srv/owner/newx")),
    "the released focus belongs to Path again");
  settleNewForm(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.type, "create-on-peer");
  assert.equal(Object.hasOwn(actions[0]!, "createWorkspace"), false, "an ordinary remote create keeps its shape");
});

test("only Create directory sends createWorkspace for remote Pi and native launches", () => {
  for (const native of [false, true]) {
    const harness = newForm({ nativeCliTargets: TARGETS });
    const host = creatingHost("lab-a", "Lab Alpha", native
      ? { nativeCli: { supported: true, targets: [{ id: "claude", backend: "claude", label: "Claude (owner)" }] } }
      : {});
    harness.controller.setPeerUiSnapshot(peerSnapshot([host]));
    chooseRemoteHost(harness, 1); // -> Lab Alpha
    if (native) {
      harness.send(SHIFT_TAB); // Workspace
      harness.send(SHIFT_TAB); // the owner's Provider line
      assert.ok(paneTexts(harness).some((line) => line.startsWith("> Provider")));
      harness.send(DOWN); // -> the owner's advertised target
      harness.send(ESCAPE);
    }
    harness.send("/srv/owner/new");
    // Use existing directory first: the exact existing shapes.
    settleNewForm(harness);
    harness.send(ENTER); // move to Create session
    harness.send(ENTER);
    let actions = harness.focusedActions();
    assert.equal(actions.length, 1, JSON.stringify(actions));
    assert.equal(actions[0]?.type, native ? "create-native-on-peer" : "create-on-peer");
    assert.equal(Object.hasOwn(actions[0]!, "createWorkspace"), false);
    harness.controller.failCreateOnPeer((actions[0] as { requestId: number }).requestId, "refused");
    harness.baseline = harness.actions.length;

    // Create directory: the intent rides the written frame that drew it.
    chooseCreateDirectory(harness);
    settleNewForm(harness);
    const drawn = harness.controller.captureCreateFormPresentation();
    assert.equal(drawn?.createWorkspace, true);
    harness.send(ENTER); // move to Create session
    harness.send(ENTER);
    actions = harness.focusedActions();
    assert.equal(actions.length, 1, JSON.stringify(actions));
    const submitted = actions[0] as Extract<SidebarAction, { type: "create-on-peer" | "create-native-on-peer" }>;
    assert.equal(submitted.type, native ? "create-native-on-peer" : "create-on-peer");
    assert.equal(submitted.createWorkspace, true, `the ${native ? "native" : "Pi"} lane carries the chosen intent`);
    assert.equal(submitted.renderToken, drawn!.renderToken);
    const proof = (createWorkspace?: boolean): boolean => harness.controller.createOnPeerStillCurrent({
      requestId: submitted.requestId,
      formGeneration: submitted.formGeneration,
      hostId: submitted.hostId,
      hostRunId: submitted.hostRunId,
      workspace: submitted.workspace,
      ...(createWorkspace === undefined ? {} : { createWorkspace }),
    });
    assert.equal(proof(true), true, "the creating request owns the form");
    assert.equal(proof(), false, "a proof that dropped the intent never holds");
    assert.equal(proof(false), false);
  }
});

test("a remote directory creation requires a written frame showing Create directory", () => {
  const harness = newForm();
  harness.controller.setPeerUiSnapshot(peerSnapshot([creatingHost()]));
  chooseRemoteHost(harness, 1);
  harness.send("/srv/owner/new");
  settleNewForm(harness); // the Use existing frame is written
  chooseCreateDirectory(harness); // re-renders: a new unwritten token for the creating frame
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), []);
  assert.ok(showsNotice(paneTexts(harness), CREATE_ON_PEER_UNWRITTEN_NOTICE));
});

// ---------------------------------------------------------------------------
// Capability changes retire receipts; a legitimate identical redraw keeps one.
// ---------------------------------------------------------------------------

test("a support change retires the written receipt even when it returns before any paint", () => {
  const harness = newForm();
  harness.controller.setPeerUiSnapshot(peerSnapshot([creatingHost()]));
  chooseRemoteHost(harness, 1);
  chooseCreateDirectory(harness);
  harness.send("/srv/owner/new");
  settleNewForm(harness);
  const written = harness.controller.captureCreateFormPresentation()!;
  // An identical redraw keeps the earned receipt (same token, still current).
  void paneTexts(harness);
  assert.equal(harness.controller.captureCreateFormPresentation()?.renderToken, written.renderToken);
  assert.equal(harness.controller.isCreateFormRenderCurrent(written.renderToken), true);

  // Support disappears and returns with nothing painted in between.
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  harness.controller.setPeerUiSnapshot(peerSnapshot([creatingHost()]));
  assert.equal(harness.controller.isCreateFormRenderCurrent(written.renderToken), false,
    "the frame written under the earlier observation is retired");
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "nothing is sent from the retired receipt");
  assert.ok(showsNotice(paneTexts(harness), CREATE_ON_PEER_UNWRITTEN_NOTICE));

  // The destination disappearing from the snapshot entirely and returning is the
  // same transition.
  settleNewForm(harness);
  const rewritten = harness.controller.captureCreateFormPresentation()!;
  harness.controller.setPeerUiSnapshot(peerSnapshot([]));
  harness.controller.setPeerUiSnapshot(peerSnapshot([creatingHost()]));
  assert.equal(harness.controller.isCreateFormRenderCurrent(rewritten.renderToken), false);
});

test("a support change fails an in-flight creating request as uncertain; an ordinary one is untouched", () => {
  const harness = newForm();
  harness.controller.setPeerUiSnapshot(peerSnapshot([creatingHost()]));
  chooseRemoteHost(harness, 1);
  harness.send("/srv/owner/plain");
  settleNewForm(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const ordinary = harness.focusedActions()[0] as Extract<SidebarAction, { type: "create-on-peer" }>;
  assert.equal(ordinary.type, "create-on-peer");
  harness.controller.setPeerUiSnapshot(peerSnapshot([creatingHost("lab-a", "Lab Alpha", { createWorkspaceSupported: false })]));
  assert.equal(harness.controller.createOnPeerStillCurrent(ordinary), true,
    "an ordinary request is not retired by a creation-support change");
  harness.controller.failCreateOnPeer(ordinary.requestId, "refused");
  harness.controller.setPeerUiSnapshot(peerSnapshot([creatingHost()]));
  harness.baseline = harness.actions.length;

  chooseCreateDirectory(harness);
  settleNewForm(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const creating = harness.focusedActions()[0] as Extract<SidebarAction, { type: "create-on-peer" }>;
  assert.equal(creating.createWorkspace, true);
  assert.equal(harness.controller.createOnPeerStillCurrent(creating), true);
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  harness.controller.setPeerUiSnapshot(peerSnapshot([creatingHost()]));
  assert.equal(harness.controller.createOnPeerStillCurrent(creating), false,
    "a creating request loses its last-instant proof even if support comes straight back");
  const texts = paneTexts(harness);
  assert.ok(showsNotice(texts, CREATE_ON_PEER_UNCERTAIN_NOTICE), JSON.stringify(texts));
  assert.equal(texts[workspaceRow(texts)], workspaceChoice(DIRECTORY), "the intent is kept for an explicit retry");
});

// ---------------------------------------------------------------------------
// Tiny layouts: the Path field, status, and footer win; an undrawn selector has
// no authority.
// ---------------------------------------------------------------------------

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

function budgetNewForm(): { harness: Harness; field: () => BudgetField } {
  let field: BudgetField | undefined;
  const harness = newForm({
    createTextField: (options: SidebarFieldFactoryOptions): SidebarFieldFactoryResult => {
      field = new BudgetField(options.initialText ?? "", options.onSubmit);
      return { field: field as unknown as SidebarFieldFactoryResult["field"] };
    },
  });
  return { harness, field: () => field! };
}

// The smallest New form: header, Host, a three-row Path field, one status row,
// and the one-row footer. One more row spares exactly the Workspace selector.
const TIGHT_ROWS = 8;

test("the Workspace selector keeps the field width and yields to the status and footer", () => {
  const { harness, field } = budgetNewForm();
  harness.send("/workspace");
  const before = paneTexts(harness, 87, 47);
  const row = workspaceRow(before);
  assert.equal(before[row], workspaceChoice(EXISTING));
  assert.equal(field().budgets.at(-1)?.split("x")[0], `${87 - 17}`, "the field sits beside the label column");
  assert.equal(before.length, 47);
  assert.ok(before.at(-1)!.includes("Enter next"));

  // A real status plus a field that fills its whole budget still leaves the
  // selector, the status, and the footer drawn: the field only yields height.
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  harness.controller.failCreate(1, "workspace could not be opened");
  field().full = true; // the reopened field now fills its budget
  const full = paneTexts(harness, 87, 47);
  assert.equal(full[workspaceRow(full)], workspaceChoice(EXISTING), JSON.stringify(full));
  assert.ok(full.some((line) => line.includes("! workspace could not be opened")));
  assert.equal(full.length, 47);
  assert.ok(full.at(-1)!.includes("Enter create"));

  // A pane with no spare row beside the status draws no selector at all.
  const tight = paneTexts(harness, 87, TIGHT_ROWS);
  assert.equal(workspaceRow(tight), -1, `a selector was drawn into a full pane: ${JSON.stringify(tight)}`);
  assert.ok(tight.some((line) => line.includes("! workspace could not be opened")));
  assert.ok(tight.some((line) => line.startsWith("  Path           /workspace")), JSON.stringify(tight));
  assert.ok(tight.includes(CREATE_FOCUSED), "the button is never dropped for an optional selector");
  assert.equal(tight.length, TIGHT_ROWS);
  assert.ok(tight.at(-1)!.includes("Enter create"));
  const presentation = harness.controller.captureMousePresentation();
  for (let index = 0; index < TIGHT_ROWS; index += 1) {
    assert.equal(presentation.activateFormWorkspaceAt?.(19, index, 87, TIGHT_ROWS), false,
      "no drawn selector, no pointer target");
  }
  assert.equal(presentation.activateFormRowAt(19, 2, 87, TIGHT_ROWS), false);
});

test("hiding Workspace releases focus and prevents an unseen Create directory submission", () => {
  const { harness, field } = budgetNewForm();
  harness.send("/workspace");
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  harness.controller.failCreate(1, "workspace could not be opened"); // a status row now exists
  let texts = paneTexts(harness, 87, TIGHT_ROWS + 1);
  assert.equal(texts[workspaceRow(texts)], workspaceChoice(EXISTING), "one spare row is enough for the selector");
  focusWorkspace(harness, 87, TIGHT_ROWS + 1);
  harness.send(SPACE);
  texts = paneTexts(harness, 87, TIGHT_ROWS + 1);
  assert.equal(texts[workspaceRow(texts)], workspaceChoice(DIRECTORY, true));

  // One row shorter: the selector is gone, and so is the keyboard ownership it
  // held — in the same render.
  texts = paneTexts(harness, 87, TIGHT_ROWS);
  assert.equal(workspaceRow(texts), -1, `the selector survived a full pane: ${JSON.stringify(texts)}`);
  assert.ok(texts.some((line) => line.includes("! workspace could not be opened")), "the status keeps its row");
  assert.ok(texts.some((line) => line.startsWith("> Path")), JSON.stringify(texts));
  harness.send(SPACE); // reaches the editor, never cycles an invisible selector
  assert.equal(field().getValue(), "/workspace ", "Space belongs to the Path editor");
  harness.send(SHIFT_TAB); // Path -> Host
  void paneTexts(harness, 87, TIGHT_ROWS);
  harness.send(SHIFT_TAB); // Create session
  harness.send(SHIFT_TAB); // no drawn selector to stop on, so back to Path
  texts = paneTexts(harness, 87, TIGHT_ROWS);
  assert.equal(texts.some((line) => line.startsWith("> ") && !line.startsWith("> Path")), false,
    `an undrawn selector took the focus ring: ${JSON.stringify(texts)}`);

  // The written frame drew no Workspace selector, so the creating intent cannot
  // ride it, and it is never sent as an ordinary create either.
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.ok(drawn !== undefined, "a creating Local form is captured even when the row is suppressed");
  assert.equal(Object.hasOwn(drawn!, "createWorkspace"), false, "the receipt records no drawn selector");
  assert.equal(harness.controller.settleCreateFormRender(drawn!.renderToken), true);
  harness.baseline = harness.actions.length;
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "an undrawn Create directory never submits, and never as ordinary");
  texts = paneTexts(harness, 87, TIGHT_ROWS);
  assert.ok(showsNotice(texts, CREATE_WORKSPACE_NOT_DRAWN_NOTICE), JSON.stringify(texts));
  texts = paneTexts(harness);
  assert.equal(texts[workspaceRow(texts)], workspaceChoice(DIRECTORY), "the intent survives for a taller pane");
});

test("a too-small fallback retires the Local creation receipt and Workspace focus", () => {
  const harness = newForm();
  focusWorkspace(harness);
  harness.send(SPACE);
  settleNewForm(harness);
  const written = harness.controller.captureCreateFormPresentation()!;
  assert.equal(written.createWorkspace, true);
  void paneTexts(harness, 20, 4); // too small to draw the form at all
  assert.equal(harness.controller.captureCreateFormPresentation(), undefined);
  assert.equal(harness.controller.isCreateFormRenderCurrent(written.renderToken), false);
  harness.send(SPACE); // the hidden selector is not cycled by an invisible control
  const texts = paneTexts(harness);
  assert.equal(texts[workspaceRow(texts)], workspaceChoice(DIRECTORY), "the chosen intent is unchanged");
  assert.equal(texts[pathRow(texts)], "> Path", "the released focus belongs to Path");
});
