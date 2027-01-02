/**
 * Focused regressions for the New form's "Clone Git repository" Workspace
 * mode (#857 terminal UI slice).
 *
 * The New form draws Host, an optional Provider, and a Workspace selector
 * (Use existing directory by default, then Create directory and Clone Git
 * repository, each only while the selected Host offers it) above the Path
 * field. Clone draws Repository, Branch/tag (empty shows "(default)") and
 * Destination in that order with shared horizontal rules; the destination is
 * the exact path. One request carries ONE creation intent. A selected clone
 * rides the exact written frame that drew the selector AND both field rows
 * into the local create, the remote Pi create, and the remote native create;
 * every non-clone submission keeps its exact existing action shape, and the
 * requester's workspace text is never touched. An unsupported intent stays
 * visible until the operator changes it; it is never downgraded.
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
const ESC = "\x1b";
const ALT_LEFT = "\x1b[1;3D";
const SHIFT_TAB = "\x1b[Z";
const TAB = "\t";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const SPACE = " ";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

const COLS = 87;
const ROWS = 20;
/** Every label column, focused or not, is padded to this width; values start here. */
const LEFT = 17;
const MODES = {
  existing: "Use existing directory",
  directory: "Create directory",
  clone: "Clone Git repository",
} as const;
type Mode = keyof typeof MODES;
const UNSUPPORTED_CLONE = `[ ${MODES.clone} (unsupported here)`;
const PI_LANE_REFUSAL = "cannot start a Pi session";
const LOCAL_PATH_FOOTER = " Tab complete · Shift+Tab previous · Enter next · Esc cancel";

const REPO_URL = "https://example.com/team/repo.git";
const TWO_ROW_URL = `https://example.com/${"a".repeat(80)}/tail.git`; // wraps to two rows at 87 columns

/** One drawn selector row, as trimmed by `paneTexts`. */
const selector = (name: string, value: string, focused = false): string =>
  `${focused ? ">" : " "} ${name.padEnd(LEFT - 2)}[ ${value.padEnd(26)} ]`;
/** One drawn text-field row; an empty value trims to the bare label. */
const fieldRow = (name: string, value: string, focused = false): string =>
  value === "" ? `${focused ? ">" : " "} ${name}` : `${focused ? ">" : " "} ${name.padEnd(LEFT - 2)}${value}`;
/** The one horizontal rule drawn above, between, and below the text fields. */
const rule = (cols = COLS): string => " ".repeat(LEFT) + "─".repeat(cols - LEFT);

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
const modeRow = (texts: readonly string[]): number => rowOf(texts, /^[> ] Workspace +\[/);
const providerRow = (texts: readonly string[]): number => rowOf(texts, /^[> ] Provider +\[/);
const urlRow = (texts: readonly string[]): number => rowOf(texts, /^[> ] Repository(?: |$)/);
const branchRow = (texts: readonly string[]): number => rowOf(texts, /^[> ] Branch\/tag(?: |$)/);
/** The Path field row, labelled Destination while Clone is selected. */
const workspaceRow = (texts: readonly string[]): number => rowOf(texts, /^[> ] (?:Path|Destination)(?: |$)/);

/** The one control that carries the focus marker, by its drawn label. */
function focused(harness: Harness, cols = COLS, rows = ROWS): string {
  const marked = paneTexts(harness, cols, rows).filter((line) => line.startsWith("> "));
  assert.equal(marked.length, 1, `exactly one control is focused: ${JSON.stringify(marked)}`);
  return marked[0]!.includes("[ Create session ]") ? "Create" : marked[0]!.slice(2).split(/\s+/u)[0]!;
}

const CREATE_BUTTON = `${" ".repeat(LEFT)}[ Create session ]`;

/** Press `key` once per expected label, requiring the focus to land on each in turn. */
function walk(harness: Harness, key: string, labels: readonly string[]): void {
  for (const label of labels) {
    harness.send(key);
    assert.equal(focused(harness), label, `${JSON.stringify(key)} should focus ${label}`);
  }
}

/** Shift+Tab through the drawn order until the control labelled `label` is focused. */
function focusBack(harness: Harness, label: string): void {
  for (let step = 0; step < 8 && focused(harness) !== label; step += 1) harness.send(SHIFT_TAB);
  assert.equal(focused(harness), label);
}

/** Focus the Workspace selector and cycle it with Down until it shows `mode`; it keeps the focus. */
function selectMode(harness: Harness, mode: Mode): void {
  focusBack(harness, "Workspace");
  for (let step = 0; step < 3; step += 1) {
    const texts = paneTexts(harness);
    if (texts[modeRow(texts)]!.includes(`[ ${MODES[mode]}`)) return;
    harness.send(DOWN);
  }
  assert.fail(`the selector never offered ${mode}: ${JSON.stringify(paneTexts(harness))}`);
}

/** Select Clone, Tab into Repository, then type the URL and optional branch drafts. */
function checkClone(harness: Harness, url?: string, branch?: string): void {
  selectMode(harness, "clone");
  harness.send(TAB); // Tab from the selector enters the first clone field
  if (url !== undefined) harness.send(url);
  if (branch === undefined) return;
  harness.send(TAB);
  harness.send(branch);
}

/** From a clone field, step back to the selector and Esc into Destination. */
function toDestination(harness: Harness): void {
  focusBack(harness, "Workspace");
  harness.send(ESC);
  assert.equal(focused(harness), "Destination");
}

/** The URL value as drawn: the focused first row plus its indented continuation rows (never a rule). */
function shownUrl(texts: readonly string[]): string {
  const first = urlRow(texts);
  assert.ok(first > 0 && texts[first]!.startsWith("> Repository"), `no focused Repository row: ${JSON.stringify(texts)}`);
  const indent = " ".repeat(LEFT);
  let shown = texts[first]!.slice(LEFT);
  for (let row = first + 1; row < texts.length && texts[row]!.startsWith(indent) && texts[row]![LEFT] !== "─"; row += 1) {
    shown += texts[row]!.slice(LEFT);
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

/** The creation intent the current frame's written witness advertises, after drawing it. */
function witnessedClone(harness: Harness, cols = COLS, rows = ROWS): unknown {
  void paneTexts(harness, cols, rows);
  return harness.controller.captureCreateFormPresentation()?.createWorkspace;
}

function showsNotice(texts: readonly string[], fragment: string): boolean {
  return texts.join(" ").replace(/\s+/gu, " ").includes(fragment.slice(0, 30));
}

/**
 * Enter through the remaining fields to Create session, then press it. Focus is
 * read without rendering, so this never writes a frame the test did not.
 */
function pressCreate(harness: Harness): void {
  const { newSession } = harness.controller as unknown as { readonly newSession: { readonly focus: string } };
  for (let step = 0; step < 3 && newSession.focus !== "create"; step += 1) harness.send(ENTER);
  harness.send(ENTER);
}

/** Press Create session and require exactly one create action. */
function submitOne(harness: Harness): CreateAction {
  pressCreate(harness);
  const actions = harness.focusedActions();
  assert.equal(actions.length, 1, `expected exactly one create: ${JSON.stringify(actions)}`);
  return actions[0] as CreateAction;
}

/** Press Create session and require that nothing is sent; optionally require the fixed refusal notice. */
function assertRefused(harness: Harness, message: string, notice?: string, cols = COLS, rows = ROWS): void {
  pressCreate(harness);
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

/** A Local New form with the managed fact and "/srv/repo" typed. */
function localForm(options: SidebarControllerOptions = {}): Harness {
  const harness = newForm({ cloneWorkspaceSupported: true, ...options });
  harness.send("/srv/repo");
  return harness;
}

/** A Local New form in Clone mode, with the given drafts typed. */
function localClone(url?: string, branch?: string): Harness {
  const harness = localForm();
  checkClone(harness, url, branch);
  return harness;
}

/** Select the remote destination on the Host line (and its advertised provider when `native`), then Esc to the path. */
function chooseRemoteHost(harness: Harness, native = false): void {
  focusBack(harness, "Host");
  harness.send(DOWN);
  if (providerRow(paneTexts(harness)) >= 0) {
    if (native) walk(harness, TAB, ["Provider"]);
    if (native) harness.send(DOWN); // -> the owner's advertised target
  } else {
    assert.equal(native, false, "the owner's native provider row is not drawn");
  }
  harness.send(ESC); // a selector's Esc returns to the path field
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

/** Press the drawn Workspace selector: its value (column 20) cycles, its label (column 0) focuses. */
function pressWorkspace(harness: Harness, column = 20): boolean {
  const row = modeRow(paneTexts(harness));
  return harness.controller.captureMousePresentation().activateFormWorkspaceAt?.(column, row, COLS, ROWS) === true;
}

// ---------------------------------------------------------------------------
// The approved layout, focus order, and mode cycling.
// ---------------------------------------------------------------------------

test("without the managed startup fact no clone row is drawn and the ordinary form is unchanged", () => {
  const harness = newForm();
  harness.send("/workspace");
  const texts = paneTexts(harness);
  assert.equal(texts[modeRow(texts)], selector("Workspace", MODES.existing));
  assert.equal(urlRow(texts), -1);
  assert.equal(branchRow(texts), -1);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [{ type: "create", requestId: 1, workspace: "/workspace" }],
    "an ordinary submission keeps the exact existing create action");
});

test("the approved layout at 87x20 and 84x23 draws selectors, shared rules, and the (default) placeholder", () => {
  const blank = (count: number): string[] => Array.from({ length: count }, () => "");
  const harness = newForm({ cloneWorkspaceSupported: true });
  assert.deepEqual(paneTexts(harness), [
    " New session", "",
    selector("Host", "Local"),
    selector("Workspace", MODES.existing),
    "", rule(), fieldRow("Path", "", true), rule(), CREATE_BUTTON,
    ...blank(10),
    LOCAL_PATH_FOOTER,
  ], "the initial focus is Path, below Host and Workspace");
  harness.send("/srv/repo");
  assert.equal(paneTexts(harness)[6], `${"> Path".padEnd(LEFT)}/srv/repo`, "the path label pads to the value column");

  checkClone(harness, REPO_URL);
  const clone = paneTexts(harness, 84, 23);
  assert.deepEqual(clone.slice(0, -1), [
    " New session", "",
    selector("Host", "Local"),
    selector("Workspace", MODES.clone),
    "", rule(84),
    fieldRow("Repository", REPO_URL, true), rule(84),
    fieldRow("Branch/tag", "(default)"), rule(84),
    fieldRow("Destination", "/srv/repo"), rule(84), CREATE_BUTTON,
    ...blank(9),
  ], "Clone draws Repository, Branch/tag and Destination with one shared rule between each");
  harness.send(TAB);
  assert.equal(paneTexts(harness)[8], fieldRow("Branch/tag", "(default)", true), "the focused empty branch shows the placeholder");
  harness.send("v1");
  assert.equal(paneTexts(harness)[8], fieldRow("Branch/tag", "v1", true), "a typed branch replaces the placeholder");
  harness.send(TAB);
  assert.equal(paneTexts(harness).at(-1), LOCAL_PATH_FOOTER, "the local Destination keeps native Tab completion");

  // With a Provider line the selectors keep their order and the path moves down one row.
  const provider = paneTexts(newForm({ cloneWorkspaceSupported: true, nativeCliTargets: TARGETS }));
  assert.deepEqual(provider.slice(0, 9), [
    " New session", "",
    selector("Host", "Local"), selector("Provider", "Pi"), selector("Workspace", MODES.existing),
    "", rule(), fieldRow("Path", "", true), rule(),
  ]);
});

test("Shift+Tab follows the drawn order and wraps; selectors keep the focus; Tab enters the first field", () => {
  const harness = localForm({ nativeCliTargets: TARGETS });
  assert.equal(focused(harness), "Path");
  harness.send(TAB);
  assert.equal(focused(harness), "Path", "a local Path keeps native Tab completion");
  walk(harness, SHIFT_TAB, ["Workspace", "Provider", "Host", "Create", "Path"]);
  harness.send(SHIFT_TAB);
  for (const [key, mode] of [[DOWN, "directory"], [DOWN, "clone"], [UP, "directory"], [SPACE, "clone"]] as const) {
    harness.send(key);
    const texts = paneTexts(harness);
    assert.equal(texts[modeRow(texts)], selector("Workspace", MODES[mode], true), "a cycled selector keeps the focus");
  }
  walk(harness, TAB, ["Repository", "Branch/tag", "Destination"]);
  harness.send(TAB);
  assert.equal(focused(harness), "Destination", "a local Destination keeps native Tab completion too");
  walk(harness, SHIFT_TAB, ["Branch/tag", "Repository", "Workspace", "Provider", "Host", "Create", "Destination"]);
  walk(harness, SHIFT_TAB, ["Branch/tag", "Repository", "Workspace"]);
  walk(harness, ESC, ["Destination"]); // Esc from a selector returns to the path field
  walk(harness, SHIFT_TAB, ["Branch/tag", "Repository", "Workspace", "Provider"]);
  walk(harness, ESC, ["Destination"]);
  assert.deepEqual(harness.focusedActions().filter((action) => action.type !== "visibility"), [],
    "moving the focus and cycling the selector emitted nothing");
});

test("the Workspace selector cycles existing, directory, clone in that order and only when offered", () => {
  const cycle = (harness: Harness, key: string): string => {
    harness.send(key);
    const texts = paneTexts(harness);
    return texts[modeRow(texts)]!.slice(LEFT + 2).replace(/\s*\]$/u, "");
  };
  const local = localForm();
  focusBack(local, "Workspace");
  assert.deepEqual([DOWN, DOWN, DOWN].map((key) => cycle(local, key)), [MODES.directory, MODES.clone, MODES.existing]);
  assert.deepEqual([UP, SPACE].map((key) => cycle(local, key)), [MODES.clone, MODES.existing]);

  const noFact = newForm();
  focusBack(noFact, "Workspace");
  assert.deepEqual([DOWN, DOWN].map((key) => cycle(noFact, key)), [MODES.directory, MODES.existing],
    "Clone is skipped without the managed startup fact");
  const noClone = remoteForm({ cloneWorkspaceSupported: false });
  focusBack(noClone, "Workspace");
  assert.deepEqual([DOWN, DOWN].map((key) => cycle(noClone, key)), [MODES.directory, MODES.existing],
    "Clone is skipped on an owner that does not report it");
  assert.equal(modeRow(paneTexts(remoteForm({ createWorkspaceSupported: false }))), -1,
    "an owner without the creation lane draws no Workspace selector at all");

  // One request, one creation intent: the selector names exactly one.
  const harness = localClone(REPO_URL);
  assert.deepEqual(witnessedClone(harness), { clone: { url: REPO_URL } });
  selectMode(harness, "directory");
  assert.equal(witnessedClone(harness), true, "Create directory carries only the directory intent");
  assert.equal(urlRow(paneTexts(harness)), -1, "leaving Clone removes its rows");
});

test("Clone is off at every opening, its rows sit above Destination, and it is never remembered", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  let texts = paneTexts(harness);
  assert.equal(texts[modeRow(texts)], selector("Workspace", MODES.existing));
  assert.equal(urlRow(texts), -1, "the field rows appear only while Clone is selected");
  checkClone(harness);
  texts = paneTexts(harness);
  assert.ok(modeRow(texts) < urlRow(texts) && urlRow(texts) < branchRow(texts) && branchRow(texts) < workspaceRow(texts),
    `selector, Repository, Branch/tag, Destination: ${JSON.stringify(texts)}`);
  // Reopen: never remembered.
  toDestination(harness);
  harness.send(ESC); // a fresh Escape in the path editor cancels the form
  void harness.controller.render(40, 20);
  harness.send(ENTER);
  assert.equal(harness.controller.focus, "form");
  texts = paneTexts(harness);
  assert.equal(texts[modeRow(texts)], selector("Workspace", MODES.existing), "a reopened New form is back on Use existing");
  assert.equal(urlRow(texts), -1);
  assert.deepEqual(harness.focusedActions().filter((action) => action.type !== "visibility"), [],
    "selecting and leaving Clone emitted nothing");
});

test("URL and branch are plain text rows; the workspace draft and its text are never touched", () => {
  const harness = localClone(REPO_URL);
  let texts = paneTexts(harness);
  assert.equal(texts[urlRow(texts)], fieldRow("Repository", REPO_URL, true));
  assert.equal(texts[workspaceRow(texts)], fieldRow("Destination", "/srv/repo"),
    "the destination row still shows exactly the operator's own text");
  harness.send(TAB);
  harness.send("v1.2.3");
  // A paste belongs to the field being typed in, never the hidden workspace editor.
  harness.send(`${PASTE_START}feature/x${PASTE_END}`);
  texts = paneTexts(harness);
  assert.equal(texts[branchRow(texts)], fieldRow("Branch/tag", "v1.2.3feature/x", true));
  assert.equal(texts[workspaceRow(texts)], fieldRow("Destination", "/srv/repo"));
  assert.deepEqual(harness.focusedActions(), [], "editing clone fields never submits anything");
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
  test(`${kind.name}: a clone rides its written frame; leaving Clone needs a written frame without it`, () => {
    const harness = kind.open();
    const assertOrdinary = (action: CreateAction, when: string): void => {
      assert.equal(action.type, kind.type, `${when}: wrong lane`);
      assert.equal(Object.hasOwn(action, "createWorkspace"), false, `${when}: the ordinary action keeps its exact shape`);
      if (kind.backend !== undefined) assert.equal((action as { backend?: string }).backend, kind.backend);
      else if (kind.type === "create") {
        assert.deepEqual(action, { type: "create", requestId: action.requestId, workspace: "/srv/repo" }, when);
      }
    };

    // Use existing first: the exact existing shape, no clone field (a remote
    // lane also needs its written frame; an untouched Local form has none).
    if (kind.type !== "create") settleNewForm(harness);
    const ordinary = submitOne(harness);
    assertOrdinary(ordinary, "before Clone");
    failAndRearm(harness, ordinary);

    // Clone: the request rides the written frame that drew the selector and fields;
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
    // with no repaint and no new receipt in between, nothing travels as another
    // mode until the frame without Clone is actually written.
    const fresh = kind.open();
    checkClone(fresh, kind.url);
    settleNewForm(fresh); // the Clone frame earns its receipt
    fresh.send(SHIFT_TAB); // Repository -> Workspace selector
    fresh.send(DOWN); // Clone -> Use existing (wraps)
    fresh.send(ESC); // back to Path, with no repaint in between
    assertRefused(fresh, "Enter right after leaving Clone sends nothing while any frame may show Clone");
    void paneTexts(fresh); // an UNWRITTEN redraw without Clone
    assertRefused(fresh, "an unwritten redraw does not launder the frame without Clone");
    settleNewForm(fresh); // now the frame without Clone is actually written
    assertOrdinary(submitOne(fresh), "after leaving Clone");
  });
}

test("a Local clone with a branch needs its written frame and owns the form only with that branch", () => {
  const harness = localClone(REPO_URL, "v1.2.3");
  void paneTexts(harness);
  assertRefused(harness, "an unwritten Clone frame sends nothing, never an ordinary create",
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
  { name: "a two-row URL with the branch row at 87x12", url: TWO_ROW_URL, rows: 12 },
  { name: "a 900-character URL at 87x30", url: `https://example.com/${"a".repeat(900)}.git`, rows: 30 },
  // Over the editor's 1,000-character paste-marker bound: the clone field stays literal.
  { name: "a pasted 1,300-character URL at 87x32", url: `https://example.com/${"c".repeat(1300)}.git`, rows: 32, paste: true },
];

for (const { name, url, rows, paste } of FULLY_DRAWN) {
  test(`${name} is shown completely beside the other rows and certifies exactly`, () => {
    const harness = localClone();
    harness.send(paste ? `${PASTE_START}${url}${PASTE_END}` : url);
    const texts = paneTexts(harness, COLS, rows);
    assert.ok(!texts.some((line) => line.includes("[paste #")), `the clone field never shows a paste marker: ${JSON.stringify(texts)}`);
    assert.equal(shownUrl(texts), url, `the whole URL must sit on the written pane: ${JSON.stringify(texts)}`);
    assert.ok(branchRow(texts) > urlRow(texts), `the branch row keeps its place below the full URL: ${JSON.stringify(texts)}`);
    assert.ok(workspaceRow(texts) > branchRow(texts), "the destination row stays visible below the clone rows");
    assert.ok(texts.some((line) => line.includes("Enter next")), "the submit hints stay visible");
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

test("a width-only squeeze that clips the URL retires the witness and the settled frame", () => {
  const url = `https://example.com/${"w".repeat(180)}.git`; // three rows at 87 columns, far more at 25
  const harness = localClone(url, "v1.2.3");
  const expected = { clone: { url, branch: "v1.2.3" } };
  assert.deepEqual(settleNewForm(harness).createWorkspace, expected, "a fully drawn valid clone is advertised exactly");
  const texts = paneTexts(harness, 25, ROWS);
  assert.ok(urlRow(texts) > 0, `the narrow pane still draws the URL viewport: ${JSON.stringify(texts)}`);
  assert.equal(witnessedClone(harness, 25, ROWS), undefined,
    "the witness never claims a clone whose value the frame does not show whole");
  assertRefused(harness, "a clipped URL never rides the squeezed frame", CLONE_WORKSPACE_NOT_DRAWN_NOTICE);
  // Widened and rewritten, the very same intent submits again.
  settleNewForm(harness);
  assert.deepEqual(submitOne(harness).createWorkspace, expected);
});

/** A deterministic three-row field stand-in whose text is set directly. */
class BudgetField {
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
  render(cols: number): SessionHostFieldRender {
    const lines = ["─".repeat(cols), `${this.text}`.padEnd(cols).slice(0, cols), "─".repeat(cols)];
    return { lines, cursor: { column: 1, row: 1, visible: true }, contentRow: 1 };
  }
}

/** A Local Clone form whose fields are budget stand-ins, with the URL (and optional branch) typed. */
function budgetClone(branch?: string): { harness: Harness } {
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
  return { harness };
}

// Short panes: a status row plus this height leaves the selector and URL but no branch row.
const SHORT_ROWS = 10;

test("a clone choice whose field rows this pane cannot fit is never submitted", () => {
  const { harness } = budgetClone();
  settleNewForm(harness); // the fully drawn 87x20 frame earns its receipt
  failAndRearm(harness, submitOne(harness), "workspace could not be opened"); // a status row now exists
  const texts = paneTexts(harness, COLS, SHORT_ROWS);
  assert.ok(modeRow(texts) > 0, JSON.stringify(texts));
  assert.ok(urlRow(texts) > 0, JSON.stringify(texts));
  assert.equal(branchRow(texts), -1, `a squeezed pane drew the branch row anyway: ${JSON.stringify(texts)}`);
  assert.ok(texts[workspaceRow(texts)]!.endsWith("/srv/repo"), "the destination keeps its row");
  assertRefused(harness, "a clone choice with a hidden field row sends nothing, and never as another intent",
    CLONE_WORKSPACE_NOT_DRAWN_NOTICE, COLS, SHORT_ROWS);
});

test("a pending status row that hides the branch row still settles the owner reply", () => {
  const { harness } = budgetClone("v1.2.3");
  settleNewForm(harness);
  const action = submitOne(harness);
  // The pending status row itself squeezes the branch row out of this pane.
  const texts = paneTexts(harness, COLS, SHORT_ROWS);
  assert.equal(branchRow(texts), -1, JSON.stringify(texts));
  assert.ok(texts.some((line) => line.includes("Starting")), "the form shows the request in flight");
  assert.equal(proofHolds(harness, action, action.createWorkspace), true,
    "ownership of the dispatched result survives the squeeze");
  harness.controller.failCreate(action.requestId, "clone failed");
  const after = paneTexts(harness, COLS, SHORT_ROWS);
  assert.ok(after.some((line) => line.includes("clone failed")), JSON.stringify(after));
  assert.ok(!after.some((line) => line.includes("Starting")), "the reply settled; nothing is stuck");
});

test("a zero-row budget hides the URL row, keeps the footer, and releases its focus", () => {
  const harness = localClone();
  const texts = paneTexts(harness, COLS, 8); // the selector fits; no clone field row is left
  assert.ok(modeRow(texts) > 0, JSON.stringify(texts));
  assert.ok(texts.some((line) => line.includes("Enter next")), "the submit footer survives");
  assert.equal(urlRow(texts), -1, "no URL row is drawn on a zero-row budget");
  // The hidden field released the keyboard in the same render: typing edits the destination.
  harness.send("X");
  const after = paneTexts(harness, COLS, 8);
  assert.equal(after[workspaceRow(after)], fieldRow("Destination", "/srv/repoX", true), JSON.stringify(after));
});

test("a too-small pane revokes keyboard and pointer access to the hidden clone controls", () => {
  const harness = localClone(REPO_URL, "v1.2.3");
  const row = modeRow(paneTexts(harness));
  const shown = harness.controller.captureMousePresentation();
  // Shrink below any drawable form: the presentation is invalidated, and the
  // previous render's clone visibility flags must not survive it.
  assert.equal(modeRow(paneTexts(harness, COLS, 4)), -1, "the 4-row pane draws no form");
  assert.equal(shown.activateFormWorkspaceAt?.(20, row, COLS, ROWS), false,
    "the old selector press is refused once the row is gone, even at its old geometry");
  // Shift+Tab twice, then a keystroke, BEFORE the next paint: the ring may
  // never reacquire a hidden clone field (#857 review).
  harness.send(SHIFT_TAB);
  harness.send(SHIFT_TAB);
  harness.send("X");
  const texts = paneTexts(harness);
  assert.equal(texts[urlRow(texts)]!.slice(LEFT), REPO_URL, `the URL draft is untouched: ${JSON.stringify(texts)}`);
  assert.equal(texts[branchRow(texts)]!.slice(LEFT), "v1.2.3", `the branch draft is untouched: ${JSON.stringify(texts)}`);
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
  harness.send("X"); // the last drawn Repository still owns focus; Destination is never edited
  assertRefused(harness, "the invalidated URL field cannot submit before a repaint");
  assert.equal(shownUrl(paneTexts(harness)), REPO_URL, "the full redraw keeps URL focus and the original draft");
  settleNewForm(harness); // the repaint earns a fresh receipt
  const action = submitOne(harness);
  assert.equal(action.workspace, "/srv/repo", "the invalidated input did not edit Destination");
  assert.deepEqual(action.createWorkspace, { clone: { url: REPO_URL } });
});

// Each invalidated focus target consumes input until the next render resolves
// the focus, and a paste it opened keeps that ownership across the redraw.
const INVALIDATED_TARGETS: ReadonlyArray<{ name: string; onSelector: boolean; rows: number }> = [
  { name: "URL field", onSelector: false, rows: 7 }, // no clone field row fits this pane
  { name: "Workspace selector", onSelector: true, rows: 6 }, // no selector row fits this pane
];

for (const { name, onSelector, rows } of INVALIDATED_TARGETS) {
  test(`input to the invalidated ${name} edits nothing and its paste never reaches Workspace`, () => {
    const harness = localClone(REPO_URL);
    settleNewForm(harness);
    if (onSelector) harness.send(SHIFT_TAB); // back up onto the drawn Workspace selector
    harness.controller.invalidateCreateFormPresentation();
    harness.send("X");
    assertRefused(harness, "a retired receipt authorizes nothing before a repaint");
    harness.send(`${PASTE_START}https://evil.example/`); // the stream OPENS on the invalidated target
    // The redraw resolves the focus: the Destination editor takes the keyboard.
    const texts = paneTexts(harness, COLS, rows);
    assert.equal((onSelector ? modeRow : urlRow)(texts), -1, `the ${name} is hidden here: ${JSON.stringify(texts)}`);
    harness.send("leak.git"); // the tail and the closer arrive with Destination focused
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
    assert.ok(texts[row(texts)]!.endsWith(" Q"), `typing after the refused paste lands normally: ${JSON.stringify(texts)}`);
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
  // The operator clicks the selector value OFF Clone while the paste stream is
  // open: the fields go away, but the stream's bytes still belong to the paste gate.
  assert.equal(pressWorkspace(harness), true, "the drawn selector value still cycles");
  harness.send("repo.git"); // the body's tail arrives after the dismissal
  harness.send(PASTE_END);
  let texts = paneTexts(harness);
  assert.ok(!texts.some((line) => line.includes("git@example.com")), `the abandoned stream reaches nothing: ${JSON.stringify(texts)}`);
  assert.equal(texts[workspaceRow(texts)], fieldRow("Path", "/srv/repo", true),
    "leaving Clone by pointer focuses Path, whose draft is exactly what the operator typed");
  harness.send("X"); // the first ordinary key after the closer routes normally
  texts = paneTexts(harness);
  assert.equal(texts[workspaceRow(texts)], fieldRow("Path", "/srv/repoX", true),
    "typing after the drained stream lands in the path editor");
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
    const row = modeRow(paneTexts(harness));
    const shown = harness.controller.captureMousePresentation();
    harness.send("X");
    assert.equal(shown.activateFormWorkspaceAt?.(20, row, COLS, ROWS), true, "Clone -> Use existing");
    for (const mode of ["directory", "clone"] as const) {
      assert.equal(pressWorkspace(harness), true);
      const texts = paneTexts(harness);
      assert.equal(texts[modeRow(texts)], selector("Workspace", MODES[mode]));
    }
    const clone = branch ? { url: REPO_URL, branch: branch + "X" } : { url: REPO_URL + "X" };
    assert.deepEqual(witnessedClone(harness), { clone });
  });
}

test("a press on the drawn Workspace selector cycles exactly the drawn state; anything else refuses", () => {
  const harness = localForm();
  const row = modeRow(paneTexts(harness));
  const shown = harness.controller.captureMousePresentation();
  assert.equal(shown.activateFormWorkspaceAt?.(20, row + 1, COLS, ROWS), false, "another row refuses");
  assert.equal(shown.activateFormWorkspaceAt?.(20, row, COLS - 1, ROWS), false, "another geometry refuses");
  assert.equal(shown.activateFormWorkspaceAt?.(20, row, COLS, ROWS), true, "the drawn value cycles");
  assert.equal(paneTexts(harness)[row], selector("Workspace", MODES.directory));
  assert.equal(focused(harness), "Path", "a value press that does not enter Clone leaves the keyboard on Path");
  // The same captured presentation drew Use existing; replaying it can never
  // cycle from a state that frame did not show.
  assert.equal(shown.activateFormWorkspaceAt?.(20, row, COLS, ROWS), false,
    "a stale presentation whose drawn state changed refuses");
  assert.equal(shown.activateFormRowAt(20, row, COLS, ROWS), false, "the form-row dispatcher refuses it too");
  assert.equal(harness.controller.captureMousePresentation().activateFormRowAt(20, row, COLS, ROWS), true);
  assert.equal(focused(harness), "Repository", "a value press that enters Clone focuses Repository");
  const again = harness.controller.captureMousePresentation();
  assert.equal(again.activateFormRowAt(0, row, COLS, ROWS), true, "a label press focuses");
  assert.equal(paneTexts(harness)[row], selector("Workspace", MODES.clone, true));
  // The authorization identity changes with the drawn state, so Main needs a
  // new written boundary before a press can act on the cycled row.
  harness.send(SPACE);
  void paneTexts(harness);
  assert.notEqual(harness.controller.captureMousePresentation().authorizationKey, again.authorizationKey);
  assert.equal(focused(harness), "Workspace", "a key-cycled selector keeps the focus");
  assert.deepEqual(harness.focusedActions(), [], "pointer cycling submits nothing");
});

test("mouse-enabled clone takes the keyboard from every sibling and each drawn field row takes it back", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  const press = (column: number, row: number): void => {
    assert.equal(harness.controller.captureMousePresentation().activateFormRowAt(column, row, COLS, ROWS), true,
      `the press at row ${row}, column ${column} must act`);
  };
  assert.equal(pressWorkspace(harness, 0), true, "a label press focuses the selector");
  assert.equal(focused(harness), "Workspace");
  for (let step = 0; step < 2; step += 1) assert.equal(pressWorkspace(harness), true); // -> directory -> clone
  assert.equal(focused(harness), "Repository", "the mouse-selected clone owns the keyboard in its first field");
  // The destination row keeps a written target: a press returns the keyboard.
  let shown = paneTexts(harness);
  press(20, workspaceRow(shown));
  assert.equal(focused(harness), "Destination");
  // The URL and branch rows are clickable too, in either order.
  for (const [find, label, column, key] of [[urlRow, "Repository", 20, "Z"], [branchRow, "Branch/tag", 40, "q"]] as const) {
    press(column, find(shown));
    harness.send(key);
    shown = paneTexts(harness);
    assert.equal(shown[find(shown)], fieldRow(label, key, true), `a press on the drawn row takes the keyboard back`);
  }
  // A label press from a field takes the keyboard; Space then leaves Clone with the selector still focused.
  assert.equal(pressWorkspace(harness, 0), true);
  harness.send(SPACE);
  shown = paneTexts(harness);
  assert.equal(shown[modeRow(shown)], selector("Workspace", MODES.existing, true));
  assert.equal(urlRow(shown), -1, "leaving Clone removes its rows");
  walk(harness, TAB, ["Path"]);
});

// ---------------------------------------------------------------------------
// Remote capabilities: the selector and its proof follow the owner's reported lanes.
// ---------------------------------------------------------------------------

test("an unsupported destination keeps a selected Clone visible and refuses it until changed", () => {
  const harness = newForm({ cloneWorkspaceSupported: true });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  checkClone(harness); // selected on Local
  chooseRemoteHost(harness);
  const notice = cloneWorkspaceUnsupportedNotice("Lab Alpha");
  let texts = paneTexts(harness);
  assert.ok(texts[modeRow(texts)]?.startsWith(`  Workspace      ${UNSUPPORTED_CLONE}`),
    `a selected Clone was silently dropped or downgraded by a Host change: ${JSON.stringify(texts)}`);
  assert.ok(showsNotice(texts, notice), JSON.stringify(texts));
  settleNewForm(harness);
  assertRefused(harness, "an unsupported Clone sends nothing", notice);
  // Changing it clears the notice; this Host offers no other mode, so the selector goes.
  focusBack(harness, "Workspace");
  harness.send(DOWN);
  texts = paneTexts(harness);
  assert.equal(modeRow(texts), -1, "Use existing on a Host that cannot create draws no selector");
  assert.equal(showsNotice(texts, notice), false);
  assert.equal(focused(harness), "Path");
});

// Each capability the remote clone builds on: clone support itself, the
// existing-workspace creation lane, and the owner's affirmative Pi lane.
const WITHDRAWALS: ReadonlyArray<{ name: string; withdrawn: PeerUiHost; refusal: string; modeUnsupported: boolean }> = [
  { name: "clone support", withdrawn: peerHost("lab-a", "Lab Alpha"),
    refusal: cloneWorkspaceUnsupportedNotice("Lab Alpha"), modeUnsupported: true },
  { name: "existing-workspace support alone", withdrawn: cloningHost({ createWorkspaceSupported: false }),
    refusal: cloneWorkspaceUnsupportedNotice("Lab Alpha"), modeUnsupported: true },
  { name: "the Pi lane alone", withdrawn: cloningHost({ createSupported: false }),
    refusal: PI_LANE_REFUSAL, modeUnsupported: false },
];

for (const { name, withdrawn, refusal, modeUnsupported } of WITHDRAWALS) {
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
    if (modeUnsupported) {
      assert.ok(texts[modeRow(texts)]!.includes(UNSUPPORTED_CLONE),
        `the intent is kept, visibly unsupported, for an explicit retry: ${JSON.stringify(texts)}`);
    }
    setLabAlpha(harness);
    texts = paneTexts(harness);
    assert.ok(showsNotice(texts, CREATE_ON_PEER_UNCERTAIN_NOTICE), JSON.stringify(texts));
  });
}

test("a remote clone offer requires the creation lane, and a Pi clone the owner's affirmative Pi lane", () => {
  // Clone support alone: no Workspace selector is drawn on that destination at all.
  const bare = remoteForm({ createWorkspaceSupported: false });
  assert.equal(modeRow(paneTexts(bare)), -1, "clone support alone never offers Clone without the creation lane");

  // An absent lane flag keeps its legacy meaning for ordinary creates but
  // never vouches for a Pi clone: Clone is offered, the submission refuses.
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
  toDestination(harness);
  // The owner withdraws the Pi lane; Enter FROM THE DESTINATION ROW is refused
  // early — before any frame proof — and must not settle the submitting row.
  setLabAlpha(harness, { createSupported: false });
  void paneTexts(harness);
  assertRefused(harness, "the refusal sends nothing", PI_LANE_REFUSAL);
  // The SAME Destination row must still accept edits...
  harness.send(SHIFT_TAB);
  harness.send("Z");
  const texts = paneTexts(harness);
  assert.equal(texts[workspaceRow(texts)], fieldRow("Destination", "/srv/owner/newZ", true),
    `the Destination row still takes keystrokes after the refusal: ${JSON.stringify(texts)}`);
  harness.send("\x7f"); // remove the probe keystroke
  // ...and a fresh written frame must let it submit the retry.
  setLabAlpha(harness);
  void paneTexts(harness);
  settleNewForm(harness);
  assert.deepEqual(submitOne(harness).createWorkspace, { clone: { url: REPO_URL } },
    "the refusal never leaves the Destination editor swallowing Enter");
});
