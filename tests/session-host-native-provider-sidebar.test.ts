/**
 * Focused UI tests for the New form's native provider selection and the honest
 * display of native Claude/Codex rows (issue #277 host-UI slice).
 *
 * Everything here is pure frontend: the controller only renders and emits action
 * DTOs, so no process, PTY, filesystem, config, or provider work happens. The
 * assertions pin the four behaviours the feature promises:
 *
 * - a host that offers no native target draws the exact pre-native New form;
 * - a host that offers targets defaults to Pi at EVERY opening and only an
 *   explicit native choice travels on the create action;
 * - a native row's card states its provider and nothing invented, with every
 *   Pi-only control refused truthfully;
 * - the Provider line offers only the CHOSEN destination's own targets, so a
 *   native-less remote owner keeps Pi-only behavior, an explicit native choice is
 *   never reinterpreted for another destination or owner run, and nothing is ever
 *   silently converted into a Pi submission.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { visibleWidth } from "pi-session-host-tui";
import { MAX_NATIVE_CLI_TARGET_CHARS } from "../src/session-host/session-backend";
import {
  SIDEBAR_GENERATED_SGR_ALLOWLIST,
  type SidebarAction,
  type SidebarControllerOptions,
  type SidebarItem,
  type SidebarNativeCliTarget,
  SidebarController,
} from "../src/session-host/sidebar";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";

const SGR_PATTERN = /\x1b\[[0-9;]*m/g;
const ALT_LEFT = "\x1b[1;3D";
const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";

/** The two default targets plus one explicit configured shared-CLI target. */
const TARGETS: readonly SidebarNativeCliTarget[] = [
  { id: "claude", backend: "claude", label: "Claude Code (default)" },
  { id: "codex", backend: "codex", label: "Codex CLI (default)" },
  { id: "external:review-box", backend: "codex", label: "review-box (Codex CLI)" },
];

interface Harness {
  controller: SidebarController;
  actions: SidebarAction[];
  baseline: number;
  send(data: string): void;
  focusedActions(): SidebarAction[];
}

function makeController(options: SidebarControllerOptions = {}): Harness {
  const actions: SidebarAction[] = [];
  const controller = new SidebarController({
    workspaceBasePath: join(process.cwd(), ".pi-session-host-test-missing-workspace"),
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

function makeItem(overrides: Partial<SidebarItem> & { id: string }): SidebarItem {
  return {
    label: `label-${overrides.id}`,
    workspace: `/ws/${overrides.id}`,
    agentDir: `/agents/${overrides.id}`,
    lifecycle: "alive",
    busy: false,
    pendingInput: false,
    inputSurface: false,
    activity: [],
    ...overrides,
  };
}

/** Show the roster (sidebar focus) with the given rows already drawn. */
function rosterWith(items: SidebarItem[], options: SidebarControllerOptions = {}): Harness {
  const harness = makeController({ initialVisible: false, ...options });
  harness.controller.updateItems(items);
  harness.send(ALT_LEFT);
  assert.equal(harness.controller.focus, "sidebar");
  void harness.controller.render(40, 30);
  harness.baseline = harness.actions.length;
  return harness;
}

/** Open the New form and return the drawn pane text plus the harness. */
function newForm(options: SidebarControllerOptions = {}, cols = 87, rows = 20): { harness: Harness; texts: string[] } {
  const harness = makeController({ initialVisible: false, ...options });
  harness.controller.updateItems([makeItem({ id: "a" })]);
  harness.send(ALT_LEFT); // show -> focus sidebar (New row selected)
  void harness.controller.render(40, 20);
  harness.send(ENTER); // New session -> the form
  assert.equal(harness.controller.focus, "form");
  const texts = paneTexts(harness, cols, rows);
  harness.baseline = harness.actions.length;
  return { harness, texts };
}

function paneTexts(harness: Harness, cols = 87, rows = 20): string[] {
  const rendered = harness.controller.render(cols, rows);
  for (const line of rendered.lines) {
    for (const sgr of line.match(SGR_PATTERN) ?? []) {
      assert.ok(
        SIDEBAR_GENERATED_SGR_ALLOWLIST.has(sgr.slice(2, -1)),
        `unexpected generated SGR ${JSON.stringify(sgr)} in ${JSON.stringify(line)}`,
      );
    }
    const text = line.replace(SGR_PATTERN, "");
    assert.ok(!text.includes("\x1b"), `raw ESC outside generated SGR: ${JSON.stringify(line)}`);
    assert.ok(visibleWidth(text) <= cols, `rendered row wider than the pane: ${JSON.stringify(line)}`);
  }
  return rendered.lines.map((line) => line.replace(SGR_PATTERN, ""));
}

/** The complete `! <message>` refusal drawn in a pane, across word wraps. */
function drawnNotice(texts: string[], message: string): boolean {
  const target = `! ${message}`;
  const rows = texts.map((line) => line.trim());
  for (let start = 0; start < rows.length; start += 1) {
    if (!rows[start]!.startsWith("! ")) continue;
    let joined = rows[start]!;
    if (joined === target) return true;
    for (let cursor = start + 1; cursor < rows.length && rows[cursor] !== ""; cursor += 1) {
      joined = `${joined} ${rows[cursor]}`;
      if (joined === target) return true;
      if (joined.length > target.length) break;
    }
  }
  return false;
}

/**
 * True when a drawn row shows the named selector control with this exact
 * bracketed value (#857 draws `  Name           [ value ]` with a `> ` focus
 * marker replacing the leading spaces on the focused control's row).
 */
function drawsSelector(
  texts: string[], name: string, value: string, focused: boolean | "any" = "any",
): boolean {
  const marker = focused === "any" ? "[> ] " : focused ? "> " : "  ";
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${marker}${name}\\s+\\[\\s*${escaped}\\s*\\]`, "u");
  return texts.some((line) => re.test(line));
}

/** The drawn row index of the named selector control, or -1 when not drawn. */
function selectorRowIndex(texts: string[], name: string): number {
  return texts.findIndex((line) => new RegExp(`^(?:  |> )${name}\\s+\\[`, "u").test(line));
}

/** Shift+Tab back along the DRAWN focus ring until the named selector owns it. */
function focusSelector(harness: Harness, which: "Host" | "Provider" | "Workspace"): void {
  const re = new RegExp(`^> ${which}\\s+\\[`, "u");
  for (let step = 0; step < 5; step += 1) {
    if (paneTexts(harness).some((line) => re.test(line))) return;
    harness.send(SHIFT_TAB);
  }
  assert.fail(`the New form never drew a focused ${which} selector`);
}

/** Tab forward along the DRAWN focus ring until the Path/Destination field owns it. */
function focusPath(harness: Harness): void {
  for (let step = 0; step < 5; step += 1) {
    if (paneTexts(harness).some((line) => /^> (?:Path|Destination)\s/u.test(line))) return;
    harness.send(TAB);
  }
  assert.fail("the New form never returned its focus to the Path field");
}

function peerHost(id: string, label: string): PeerUiHost {
  return {
    id, label, host: "10.0.0.5", port: 8443, state: "connected", fingerprint: null,
    message: null, reconnectSuppressed: false, previouslyConnected: true,
    roster: { state: "current", rows: [], hostRunId: "run-a" },
  };
}

/**
 * A destination whose owner really negotiated the native lane and advertises this
 * catalog, so its New form can offer those owner targets and only those.
 */
function peerHostNative(
  id: string,
  label: string,
  targets: readonly SidebarNativeCliTarget[] = [
    { id: "claude", backend: "claude", label: "Claude (owner)" },
  ],
  state: PeerUiHost["state"] = "connected",
): PeerUiHost {
  return { ...peerHost(id, label), state, nativeCli: { supported: true, targets } };
}

function peerSnapshot(hosts: readonly PeerUiHost[]): PeerUiSnapshot {
  return {
    revision: 1, status: "ready", settings: null, identityFingerprint: null,
    listener: { state: "off", host: null, port: null, message: null },
    hosts, trustedPeers: [], consents: [], notice: null,
  };
}

// --- The New form's Provider line. ---

test("a host with no native target draws no Provider line and submits the unchanged Pi create", () => {
  const { harness, texts } = newForm();
  assert.ok(texts.some((line) => line.includes("New session")));
  assert.ok(drawsSelector(texts, "Host", "Local"), JSON.stringify(texts));
  assert.ok(selectorRowIndex(texts, "Provider") < 0,
    "without an offered target the New form keeps its exact pre-native layout");

  harness.send("/workspace");
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [{ type: "create", requestId: 1, workspace: "/workspace" }],
    "an ordinary submission is byte-for-byte the existing local create action");
});

test("the Provider line offers Pi first and an ordinary submission still carries no provider", () => {
  const { harness, texts } = newForm({ nativeCliTargets: TARGETS });
  assert.ok(drawsSelector(texts, "Provider", "Pi"), JSON.stringify(texts));
  assert.equal(texts.some((line) => line.includes("Claude Code")), false,
    "the default choice is Pi, not the first offered native target");

  harness.send("/workspace");
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [{ type: "create", requestId: 1, workspace: "/workspace" }],
    "a default Pi submission keeps the exact existing action shape");
});

test("Shift+Tab walks Provider then Host, cycles the drawn choice, and Tab follows the drawn order", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.send("/draft");
  // The drawn order is Header, Host, Provider, Workspace, Path, and the focus
  // ring follows it: Shift+Tab from the Path field walks back over the drawn
  // controls — first the Workspace selector, then the Provider line, then Host.
  harness.send(SHIFT_TAB);
  let texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Host", "Local"), JSON.stringify(texts));
  assert.ok(drawsSelector(texts, "Workspace", "Use existing directory", true),
    `the first Shift+Tab owns the control drawn above the field: ${JSON.stringify(texts)}`);

  harness.send(SHIFT_TAB);
  texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Provider", "Pi", true),
    "the next step of the focus ring owns the Provider line");

  harness.send(SHIFT_TAB);
  texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Host", "Local", true),
    "continuing the focus ring reaches the Host line");
  assert.ok(drawsSelector(texts, "Provider", "Pi"), JSON.stringify(texts));

  // Tab forward from Host steps down onto the Provider line, not past it.
  harness.send(TAB);
  texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Provider", "Pi", true),
    `Tab follows the drawn order into the Provider line: ${JSON.stringify(texts)}`);

  harness.send(DOWN);
  texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Provider", "Claude Code (default)", true), JSON.stringify(texts));
  harness.send(DOWN);
  texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Provider", "Codex CLI (default)", true), JSON.stringify(texts));
  harness.send(DOWN);
  texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Provider", "review-box (Codex CLI)", true), JSON.stringify(texts));
  harness.send(UP);
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Codex CLI (default)", true),
    "the cycle is bounded and reversible");

  // Tab follows the drawn order back down: Provider -> Workspace -> the Path field.
  harness.send(TAB);
  texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Workspace", "Use existing directory", true),
    `Tab follows the drawn order onto the Workspace selector: ${JSON.stringify(texts)}`);
  harness.send(TAB);
  texts = paneTexts(harness);
  assert.ok(texts.some((line) => /^> Path\s/u.test(line)),
    "Tab returns the focus to the workspace editor without changing the choice");
  assert.equal(drawsSelector(texts, "Provider", "Codex CLI (default)", true), false);
  assert.equal(harness.focusedActions().length, 0, "cycling a provider emits no backend action by itself");

  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [{
    type: "create",
    requestId: 1,
    workspace: "/draft",
    backend: "codex",
    nativeCliTarget: "codex",
  }], "the selected default target travels as its own stable id plus the backend");
});

test("an explicit configured target travels unchanged as backend plus target id", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.send("/srv/app");
  focusSelector(harness, "Provider"); // walk back over the drawn controls
  harness.send(DOWN); // claude
  harness.send(DOWN); // codex
  harness.send(DOWN); // external:review-box
  focusPath(harness); // Tab follows the drawn order back into the Path field
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [{
    type: "create",
    requestId: 1,
    workspace: "/srv/app",
    backend: "codex",
    nativeCliTarget: "external:review-box",
  }], "the operator's exact target id and backend are echoed, never re-derived");
});

test("every New opening resets the provider to Pi", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.send("/keep");
  focusSelector(harness, "Provider");
  harness.send(DOWN);
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Claude Code (default)", true));

  harness.send(ESC); // leave the selection control: focus returns to the Path field
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Claude Code (default)"));
  harness.send(ESC); // cancel the form back to the visible roster
  assert.equal(harness.controller.focus, "sidebar");
  void harness.controller.render(40, 20);
  harness.send(ENTER); // reopen New
  assert.equal(harness.controller.focus, "form");
  const texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Provider", "Pi"),
    `a native choice is never the remembered default of the next New form: ${JSON.stringify(texts)}`);
  assert.ok(texts.some((line) => /^> Path\s/u.test(line)),
    "the reopened form opens with the Path field focused");
  harness.baseline = harness.actions.length;
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [{ type: "create", requestId: 1, workspace: "/keep" }],
    "the retained workspace draft still submits as plain Pi");
});

test("a drawn Provider value click cycles only the drawn provider control", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  const texts = paneTexts(harness);
  const providerRow = selectorRowIndex(texts, "Provider");
  assert.ok(providerRow >= 0, JSON.stringify(texts));
  const presentation = harness.controller.captureMousePresentation();
  assert.equal(presentation.activateFormRowAt?.(4, providerRow, 87, 20), true,
    "a press on the drawn row focuses the control");
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Pi", true));

  const focused = harness.controller.captureMousePresentation();
  assert.equal(focused.activateFormRowAt?.(20, providerRow, 87, 20), true,
    "a press on the drawn value span cycles the provider");
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Claude Code (default)", true));
  assert.equal(focused.activateFormRowAt?.(20, providerRow, 87, 20), false,
    "the same written frame cannot cycle the provider again after its option list changed");
  assert.equal(focused.activateFormProviderAt?.(20, providerRow + 1, 87, 20), false,
    "a press on another row acts on nothing");
});

/** Which of the selector lines the drawn frame marks as focused. */
function focusedSelectors(lines: string[]): string[] {
  return lines
    .filter((line) => /^> (?:Host|Provider|Workspace)\s+\[/u.test(line))
    .map((line) => line.slice(2).trim().split(/\s+/u)[0]!);
}

test("a label click owns exactly one selector, and the keys follow the drawn marker", () => {
  const { harness, texts } = newForm({ nativeCliTargets: TARGETS });
  // The destination advertises its OWN native lane, so the Provider line stays
  // drawn across the Host cycle and this test keeps exercising focus ownership.
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha")]));
  const drawn = paneTexts(harness);
  const hostRow = selectorRowIndex(drawn, "Host");
  const providerRow = selectorRowIndex(drawn, "Provider");
  assert.ok(hostRow >= 0 && providerRow >= 0, JSON.stringify(drawn));

  // Keyboard focus reaches the Provider line, then a mouse press on the HOST
  // label transfers the single focus: the drawn marker moves, and the very same
  // keys now act on Host instead of the previously focused Provider.
  focusSelector(harness, "Provider"); // walk back over the drawn controls
  assert.deepEqual(focusedSelectors(paneTexts(harness)), ["Provider"]);
  const shown = harness.controller.captureMousePresentation();
  assert.equal(shown.activateFormRowAt?.(0, hostRow, 87, 20), true,
    "a press on the drawn Host label focuses that control");
  assert.deepEqual(focusedSelectors(paneTexts(harness)), ["Host"],
    "the Provider line loses its focus in the same act, so one control owns the keys");
  harness.send(DOWN); // must act on Host, not on the previously focused Provider
  const afterHostCycle = paneTexts(harness);
  assert.ok(drawsSelector(afterHostCycle, "Host", "Lab Alpha", true),
    JSON.stringify(afterHostCycle));
  assert.ok(drawsSelector(afterHostCycle, "Provider", "Pi"),
    "a Host change never reinterprets the provider selection: it stays Pi");

  // The reverse transition: a forward Tab from the Host line steps back down
  // onto the Provider line it precedes, and a mouse press on the Host label
  // again leaves exactly one focused control.
  harness.send(TAB); // Host -> Provider (keyboard, following the drawn order)
  assert.deepEqual(focusedSelectors(paneTexts(harness)), ["Provider"]);
  const relabel = harness.controller.captureMousePresentation();
  assert.equal(relabel.activateFormRowAt?.(0, hostRow, 87, 20), true);
  assert.deepEqual(focusedSelectors(paneTexts(harness)), ["Host"]);
  harness.send(DOWN); // cycles Host back to Local; the provider never moves
  const afterSecondHostCycle = paneTexts(harness);
  assert.ok(drawsSelector(afterSecondHostCycle, "Host", "Local", true),
    JSON.stringify(afterSecondHostCycle));
  assert.ok(drawsSelector(afterSecondHostCycle, "Provider", "Pi"));

  // A Provider label click transfers focus the other way, and its keys act on
  // the Provider line alone.
  const providerShown = harness.controller.captureMousePresentation();
  assert.equal(providerShown.activateFormRowAt?.(0, providerRow, 87, 20), true,
    "a press on the drawn Provider label focuses that control");
  assert.deepEqual(focusedSelectors(paneTexts(harness)), ["Provider"]);
  harness.send(DOWN); // -> Claude, and Host stays Local
  const afterProviderCycle = paneTexts(harness);
  assert.ok(drawsSelector(afterProviderCycle, "Provider", "Claude Code (default)", true),
    JSON.stringify(afterProviderCycle));
  assert.ok(drawsSelector(afterProviderCycle, "Host", "Local"));

  // Tab from a mouse-focused control returns to the ordinary workspace field,
  // following the drawn order back down through the Workspace selector.
  focusPath(harness);
  assert.equal(harness.controller.focus, "form");
  harness.baseline = harness.actions.length;
  harness.send("/srv/app");
  assert.ok(paneTexts(harness).some((line) => line.includes("/srv/app")),
    "the field owns typing again after the selector focus");
  assert.deepEqual(harness.focusedActions(), [],
    "focus transfers and cycles never submit or launch anything");
});

/** Give the currently drawn New form the writer receipt Main would report. */
function settleNewForm(harness: Harness): void {
  void paneTexts(harness);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.ok(drawn !== undefined, "the drawn New form must be capturable");
  assert.equal(harness.controller.settleCreateFormRender(drawn!.renderToken), true);
}

/** Give the currently drawn REMOTE Edit form the writer receipt Main would report. */
function settleEditForm(harness: Harness): void {
  void paneTexts(harness);
  const drawn = harness.controller.captureEditFormPresentation();
  assert.ok(drawn !== undefined, "the drawn remote Edit form must be capturable");
  assert.equal(harness.controller.settleEditFormRender(drawn!.renderToken), true);
}

/** True when a drawn notice line contains this exact phrase (notices clip). */
function showsNotice(texts: string[], phrase: string): boolean {
  return texts.map((line) => line.trim()).some((line) => line.startsWith("! ") && line.includes(phrase));
}

test("a native-less remote owner offers no native choice and keeps Pi-only behavior", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  void paneTexts(harness);
  focusSelector(harness, "Host"); // walk back over the drawn controls to Host
  harness.send(DOWN); // -> Lab Alpha
  focusPath(harness); // the ring skips the undrawn Provider and Workspace
  harness.baseline = harness.actions.length;
  harness.send("/srv/app");
  settleNewForm(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  // This owner never advertised native targets, so the form drew no Provider line
  // for it at all: no native choice exists to make, and the submission stays the
  // ordinary Pi remote create this owner has always answered.
  const drawn = paneTexts(harness);
  assert.equal(selectorRowIndex(drawn, "Provider") < 0,
    true, `a native-less owner draws no Provider line: ${JSON.stringify(drawn)}`);
  const actions = harness.focusedActions();
  assert.deepEqual(actions.map((action) => action.type), ["create-on-peer"],
    `an unchanged remote submission keeps its exact Pi shape: ${JSON.stringify(actions)}`);
});

test("an explicit native choice is never reinterpreted for another destination", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHost("lab-a", "Lab Alpha")]));
  void paneTexts(harness);
  // Choose a LOCAL native target first.
  focusSelector(harness, "Provider"); // walk back over the drawn controls
  harness.send(DOWN); // -> Claude (this host's own target)
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Claude Code (default)", true));
  harness.baseline = harness.actions.length;
  // Now change the Host to an owner that never advertised native targets. The
  // explicit choice is dropped AND stated: it is never quietly kept as if the
  // owner had a same-named configuration, and never quietly relabelled as Pi.
  focusSelector(harness, "Host"); // one more step back along the drawn ring
  harness.send(DOWN); // -> Lab Alpha
  const drawn = paneTexts(harness);
  assert.ok(showsNotice(drawn, "Provider is Pi again: Lab Alpha does not offer"),
    JSON.stringify(drawn));
  assert.equal(selectorRowIndex(drawn, "Provider"), -1,
    `the stale native choice is not drawn as if it still applied: ${JSON.stringify(drawn)}`);
  assert.deepEqual(harness.focusedActions(), [],
    "a Host change never submits or launches anything");
});

test("a target the owner withdrew is refused instead of silently becoming Pi", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha")]));
  void paneTexts(harness);
  // Select the OWNER destination first, then pick the target it advertises.
  focusSelector(harness, "Host"); // walk back over the drawn controls to Host
  harness.send(DOWN); // -> Lab Alpha
  focusSelector(harness, "Provider"); // the drawn order now includes the Provider line
  harness.send(DOWN); // -> Claude (owner)
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Claude (owner)", true),
    JSON.stringify(paneTexts(harness)));
  focusPath(harness); // back to the workspace field
  harness.send("/srv/app");
  // The owner still advertises the native lane, but no longer this target.
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha", [])]));
  harness.baseline = harness.actions.length;
  settleNewForm(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const drawn = paneTexts(harness);
  assert.deepEqual(harness.focusedActions(), [],
    "a withdrawn owner target is never submitted, and never quietly answered by a Pi create");
  assert.ok(showsNotice(drawn, "Provider choice no longer applies to this"),
    JSON.stringify(drawn));
});

test("an older owner's advertised named worker profile is never a remote NEW choice (#493)", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha", [
    { id: "external:workhorse", backend: "codex", label: "workhorse (Codex CLI)" },
    { id: "claude", backend: "claude", label: "Claude (owner)" },
  ])]));
  void paneTexts(harness);
  focusSelector(harness, "Host"); // walk back over the drawn controls to Host
  harness.send(DOWN); // -> Lab Alpha
  focusSelector(harness, "Provider"); // Tab-free: the ring still owns the keys
  // The remote cycle is Pi plus the owner's default target only.
  for (const expected of ["Claude (owner)", "Pi", "Claude (owner)"]) {
    harness.send(DOWN);
    assert.ok(drawsSelector(paneTexts(harness), "Provider", expected, true),
      JSON.stringify(paneTexts(harness)));
  }
  assert.equal(paneTexts(harness).join("\n").includes("workhorse"), false,
    "the named profile is never drawn");

  // An owner advertising ONLY named profiles draws the exact Pi-only form and
  // submits the ordinary Pi remote create.
  const pi = newForm({ nativeCliTargets: TARGETS }).harness;
  pi.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha", [
    { id: "external:workhorse", backend: "codex", label: "workhorse (Codex CLI)" },
  ])]));
  void paneTexts(pi);
  focusSelector(pi, "Host"); // walk back over the drawn controls to Host
  pi.send(DOWN); // -> Lab Alpha
  focusPath(pi); // no Provider line is drawn, so the ring reaches the Path field
  pi.baseline = pi.actions.length;
  pi.send("/srv/app");
  settleNewForm(pi);
  pi.send(ENTER); // move to Create session
  pi.send(ENTER);
  const drawn = paneTexts(pi);
  assert.equal(selectorRowIndex(drawn, "Provider") < 0, true, JSON.stringify(drawn));
  assert.deepEqual(pi.focusedActions().map((action) => action.type), ["create-on-peer"]);
});

/**
 * Select one owner destination and the native target it advertises, then fill the
 * workspace. Leaves the form open with the native choice held.
 */
function chooseNativeOnOwner(harness: Harness, label = "Claude (owner)"): void {
  void paneTexts(harness);
  focusSelector(harness, "Host"); // walk back over the drawn controls to Host
  harness.send(DOWN); // -> the owner destination
  focusSelector(harness, "Provider"); // the Provider line is drawn for this owner
  harness.send(DOWN); // -> the owner's advertised target
  assert.ok(drawsSelector(paneTexts(harness), "Provider", label, true),
    JSON.stringify(paneTexts(harness)));
  focusPath(harness); // back to the workspace field
  harness.send("/srv/app");
  void paneTexts(harness);
}

test("reconnecting the same owner run never revives a native provider choice", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha")]));
  chooseNativeOnOwner(harness);
  // The destination drops and comes straight back with the SAME owner run, state,
  // fingerprint, and advertised catalog. Every value the choice is compared against
  // is identical again, so a comparison of present values would call it current.
  harness.controller.setPeerUiSnapshot(
    peerSnapshot([peerHostNative("lab-a", "Lab Alpha", [], "disconnected")]),
  );
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha")]));
  harness.baseline = harness.actions.length;
  // Redraw and settle exactly as Main would, so the refusal below cannot be blamed
  // on a missing writer receipt.
  void paneTexts(harness);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.ok(drawn !== undefined, "the drawn New form must be capturable");
  assert.equal(harness.controller.settleCreateFormRender(drawn!.renderToken), true);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const after = paneTexts(harness);
  assert.deepEqual(harness.focusedActions(), [],
    "a reconnect to the same run submits nothing, and never quietly becomes a Pi create");
  assert.ok(showsNotice(after, "Provider choice no longer applies to this"),
    JSON.stringify(after));
});

test("a target withdrawn and then restored never revives a native provider choice", () => {
  const catalog = [{ id: "claude", backend: "claude" as const, label: "Claude (owner)" }];
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha", catalog)]));
  chooseNativeOnOwner(harness);
  // Withdraw the target, then advertise it again byte-for-byte.
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha", [])]));
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha", catalog)]));
  harness.baseline = harness.actions.length;
  // The scope move already retired the receipt the earlier frame had earned, so the
  // form is redrawn and settled again here: the refusal below is the provider-scope
  // latch, never a missing writer receipt.
  void paneTexts(harness);
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.ok(drawn !== undefined, "the drawn New form must be capturable");
  assert.equal(harness.controller.settleCreateFormRender(drawn!.renderToken), true);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const after = paneTexts(harness);
  assert.deepEqual(harness.focusedActions(), [],
    "a restored target is not the same grant as the withdrawn one, and nothing is sent");
  assert.ok(showsNotice(after, "Provider choice no longer applies to this"),
    JSON.stringify(after));
});

/**
 * The #857 layout yields the optional selectors before the field, a
 * pending/error status, and the hint footer: with a status row present, a
 * pane this short drops the Provider line while still holding the provider
 * selection underneath — the layout condition these two tests exercise.
 */
const SUPPRESSING_ROWS = 7;

test("a provider scope that moves after submission retires the in-flight native create", () => {
  const catalog = [{ id: "claude", backend: "claude" as const, label: "Claude (owner)" }];
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha", catalog)]));
  chooseNativeOnOwner(harness);
  settleNewForm(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const actions = harness.focusedActions();
  assert.deepEqual(actions.map((action) => action.type), ["create-native-on-peer"],
    JSON.stringify(actions));
  const submitted = actions[0] as Extract<SidebarAction, { type: "create-native-on-peer" }>;
  const proof = (): boolean => harness.controller.createOnPeerStillCurrent({
    requestId: submitted.requestId,
    formGeneration: submitted.formGeneration,
    hostId: submitted.hostId,
    hostRunId: submitted.hostRunId,
    workspace: submitted.workspace,
  });
  // Main evaluates exactly this proof inside the ordered write that reaches the
  // transport, so it starts out true for the request that owns this form.
  assert.equal(proof(), true, "the submitted request owns this form before anything moves");
  // Withdraw the advertised target and advertise it again, byte for byte. The owner
  // run, the connection state, and the destination fingerprint never change, so the
  // run/connection retirement branch alone would never notice this transition.
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha", [])]));
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha", catalog)]));
  // The in-flight native create is retired through the existing uncertainty path, so
  // a held or delayed write can no longer launch on a choice the operator never
  // re-confirmed. Nothing is re-sent, retried, or retargeted by this side.
  assert.equal(proof(), false,
    "a provider scope that moved retires the pending native create's last-instant proof");
});

test("a Provider line this pane suppressed never authorizes a native create", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha")]));
  chooseNativeOnOwner(harness);
  // An earlier failed create leaves a status row. Neither the status nor the
  // footer may be displaced, so the provider control is what disappears from a
  // pane that still holds the native selection underneath.
  settleNewForm(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const first = harness.focusedActions();
  assert.deepEqual(first.map((action) => action.type), ["create-native-on-peer"],
    JSON.stringify(first));
  harness.controller.failCreateOnPeer(
    (first[0] as { readonly requestId: number }).requestId,
    "the owner refused that session",
  );
  const narrow = paneTexts(harness, 87, SUPPRESSING_ROWS);
  assert.equal(selectorRowIndex(narrow, "Provider") < 0, true,
    `a pane this short with a status row must suppress the Provider line: ${JSON.stringify(narrow)}`);
  harness.baseline = harness.actions.length;
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.ok(drawn !== undefined, "the drawn New form must be capturable");
  // The receipt describes what was DRAWN: no Provider line means no provider.
  assert.equal(drawn!.providerKey, undefined,
    `a suppressed Provider line leaves no provider receipt: ${JSON.stringify(drawn)}`);
  assert.equal(harness.controller.settleCreateFormRender(drawn!.renderToken), true);
  harness.send(ENTER);
  const after = paneTexts(harness, 87, SUPPRESSING_ROWS);
  assert.deepEqual(harness.focusedActions(), [],
    "a frame that never displayed the provider launches nothing");
  assert.ok(showsNotice(after, "No Provider line is drawn here"), JSON.stringify(after));
});

test("a suppressed Provider line still submits the ordinary Pi remote create", () => {
  const { harness } = newForm({ nativeCliTargets: TARGETS });
  harness.controller.setPeerUiSnapshot(peerSnapshot([peerHostNative("lab-a", "Lab Alpha")]));
  // Select the owner WITHOUT touching the provider, so the choice stays Pi.
  void paneTexts(harness);
  focusSelector(harness, "Host"); // walk back over the drawn controls to Host
  harness.send(DOWN); // -> the owner destination
  focusPath(harness); // Tab past the still-Pi Provider line into the Path field
  harness.send("/srv/app");
  settleNewForm(harness);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const first = harness.focusedActions();
  assert.deepEqual(first.map((action) => action.type), ["create-on-peer"], JSON.stringify(first));
  harness.controller.failCreateOnPeer(
    (first[0] as { readonly requestId: number }).requestId,
    "the owner refused that session",
  );
  const narrow = paneTexts(harness, 87, SUPPRESSING_ROWS);
  assert.equal(selectorRowIndex(narrow, "Provider") < 0, true,
    `a pane this short with a status row must suppress the Provider line: ${JSON.stringify(narrow)}`);
  harness.baseline = harness.actions.length;
  const drawn = harness.controller.captureCreateFormPresentation();
  assert.ok(drawn !== undefined, "the drawn New form must be capturable");
  assert.equal(harness.controller.settleCreateFormRender(drawn!.renderToken), true);
  harness.send(ENTER);
  // A Pi submission is what this frame always was: the suppressed line names no
  // provider, and the ordinary remote create is unaffected.
  assert.deepEqual(harness.focusedActions().map((action) => action.type), ["create-on-peer"],
    JSON.stringify(harness.focusedActions()));
});

// --- Native row display and the Pi-only controls. ---

const NATIVE_ITEM: SidebarItem = {
  id: "native-1",
  label: "Claude",
  backend: "claude",
  workspace: "/srv/app",
  agentDir: "",
  lifecycle: "alive",
  hasLiveProcess: true,
  busy: null,
  pendingInput: null,
  inputSurface: false,
  activity: [],
  nativeSession: null,
};

function rosterText(harness: Harness, cols = 32, rows = 24): string {
  return harness.controller.renderRoster(cols, rows).lines.map((line) => line.replace(SGR_PATTERN, "")).join("\n");
}

test("a native row is titled by its provider and stays honestly unknown", () => {
  const harness = rosterWith([NATIVE_ITEM]);
  const text = rosterText(harness, 40);
  assert.ok(text.split("\n").some((line) => line.trimEnd() === "Claude"), `the provider names the card: ${JSON.stringify(text)}`);
  assert.ok(text.includes("Claude unknown | input unknown"),
    "missing telemetry is never rendered as idle or none");
  assert.ok(text.includes("bg tasks unknown | shells unknown"),
    "both missing counts keep their own labeled cells and are never rendered as zero");

  // The same row with the Pi telemetry a native child can never produce.
  const pi = rosterWith([{ ...NATIVE_ITEM, backend: undefined, busy: false, pendingInput: false,
    backgroundTasks: 0, backgroundShells: 0, activeTasks: 0, activeShells: 0 }]);
  const piText = rosterText(pi, 40);
  assert.ok(piText.includes("Pi idle | input none"), piText);
  assert.ok(piText.includes("bg tasks 0 | shells 0"), piText);
});

test("a native row shows its automatic provider title, and an unavailable row still says so", () => {
  // The effective-label states (issue #690) all draw through the ONE existing
  // card-title path: the row's label, with the availability suffix where it applies.
  const longTitle = `census ${"investigation".repeat(5)}`;
  const harness = rosterWith([
    { ...NATIVE_ITEM, label: "Investigate the flaky census" },
    { ...NATIVE_ITEM, id: "native-2", backend: "codex", label: "Codex" },
    { ...NATIVE_ITEM, id: "native-3", label: longTitle },
    {
      ...NATIVE_ITEM,
      id: "native-4",
      label: "Captioned row",
      lifecycle: "error",
      hasLiveProcess: false,
      unavailable: true,
    },
  ]);
  const text = rosterText(harness, 48, 40);
  assert.ok(text.includes("Investigate the flaky census"), text);
  assert.ok(text.split("\n").some((line) => line.trimEnd() === "Codex"), "a row with no title still shows its provider");
  assert.ok(text.includes("Captioned row (unavailable)"), text);
  // A long provider title stays inside the card's own existing width handling: the
  // frame still renders, the title is drawn from its start, and the row never gains a
  // second card-title line.
  assert.ok(text.includes("census investigation"), text);
  assert.equal(text.split("\n").filter((line) => line.trim().startsWith("census")).length, 1, text);
});

/** The real Claude acquisition declaration: every category is reportable. */
const CLAUDE_SUPPORT = {
  agent: "supported",
  input: "supported",
  tasks: "supported",
  shells: "supported",
  activity: "supported",
} as const;

/** The real Codex acquisition declaration: its census categories are N/A. */
const CODEX_SUPPORT = {
  agent: "supported",
  input: "unsupported",
  tasks: "unsupported",
  shells: "unsupported",
  activity: "supported",
} as const;

test("known idle Claude and Codex rows keep Ready beside truthful background counts", () => {
  const harness = rosterWith([
    { ...NATIVE_ITEM, busy: false, pendingInput: false, activeTasks: 1, activeShells: 1,
      activity: ["Ready"], statusSupport: CLAUDE_SUPPORT },
    { ...NATIVE_ITEM, id: "native-2", label: "Codex", backend: "codex", busy: false, pendingInput: null,
      activeTasks: null, activeShells: null, activity: ["Ready"], statusSupport: CODEX_SUPPORT },
  ]);
  const lines = rosterText(harness, 48, 40).split("\n").map((line) => line.trimEnd());
  assert.ok(lines.includes("  Claude bg work | input none"), JSON.stringify(lines));
  assert.ok(lines.includes("  bg tasks 1 | shells 1"),
    "the observed counts stay truthful and are never zeroed");
  assert.ok(lines.includes("  Codex idle | input N/A"), JSON.stringify(lines));
  assert.ok(lines.includes("  bg tasks N/A | shells N/A"), JSON.stringify(lines));
  assert.equal(lines.filter((line) => line === "    Ready").length, 2,
    "both known-idle native rows keep the existing Ready activity line");
});

test("read-only Claude Edit, exited resume refusal, and unavailable activation never use the Pi path", () => {
  const harness = rosterWith([
    NATIVE_ITEM,
    { ...NATIVE_ITEM, id: "native-2", label: "Codex", backend: "codex", lifecycle: "exited", hasLiveProcess: false },
    { ...NATIVE_ITEM, id: "native-3", label: "Claude (unavailable)", backend: "claude", lifecycle: "error",
      hasLiveProcess: false, unavailable: true, activity: ["This remembered Claude session has no known conversation; it was not restarted"] },
  ]);
  void rosterText(harness);

  harness.send(UP); // New -> Saved conversations
  harness.send(UP); // -> the last card (native-3, the unavailable placeholder)
  assert.equal(harness.controller.selectedId, "native-3");
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "an unavailable native placeholder is never activated");
  assert.ok(drawnNotice(
    harness.controller.render(40, 30).lines.map((line) => line.replace(SGR_PATTERN, "")),
    "This Claude conversation is unavailable; remove it to forget it",
  ), "the refusal states what it is, without offering a Pi resume");

  harness.send(UP); // -> native-2 (exited)
  assert.equal(harness.controller.selectedId, "native-2");
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions(), [], "an exited native row emits no resume-row request");
  assert.ok(drawnNotice(
    harness.controller.render(40, 30).lines.map((line) => line.replace(SGR_PATTERN, "")),
    "A Codex row cannot be resumed; open New to start one",
  ));

  harness.send(UP); // -> native-1 (alive)
  assert.equal(harness.controller.selectedId, "native-1");
  harness.send("e");
  // E on a local Claude row opens Edit for display only, without any action.
  assert.deepEqual(harness.focusedActions(), [], "Claude Edit emits no request");
  assert.equal(harness.controller.focus, "form", "the existing Edit form displays the Claude row's name");
  harness.send(ESC);
  assert.equal(harness.controller.focus, "sidebar");
  assert.deepEqual(harness.focusedActions(), [], "closing read-only Edit emits nothing");
  void rosterText(harness); // the roster must be drawn whole again before a row key acts
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions().at(-1), { type: "select", id: "native-1" },
    "selecting a live native row stays the ordinary select");
});

test("E on a remembered native placeholder refuses to open Edit", () => {
  const harness = rosterWith([
    { ...NATIVE_ITEM, id: "native-3", lifecycle: "error", hasLiveProcess: false, unavailable: true,
      activity: ["This remembered Claude session has no known conversation; it was not restarted"] },
  ]);
  void rosterText(harness);
  harness.send(UP); // New -> Saved conversations
  harness.send(UP); // -> the unavailable placeholder
  assert.equal(harness.controller.selectedId, "native-3");
  harness.send("e");
  assert.deepEqual(harness.focusedActions(), [], "a placeholder owns no live session to name");
  assert.equal(harness.controller.focus, "sidebar", "no editor opens on a stale slot");
  assert.ok(drawnNotice(
    harness.controller.render(40, 30).lines.map((line) => line.replace(SGR_PATTERN, "")),
    "A remembered native row is not a live session to name",
  ));
});

test("a live native row still requires the existing stop confirmation", () => {
  const harness = rosterWith([NATIVE_ITEM]);
  void rosterText(harness);
  harness.send(UP); // New -> Saved
  harness.send(UP); // -> native-1
  assert.equal(harness.controller.selectedId, "native-1");
  harness.baseline = harness.actions.length;
  harness.send("d");
  assert.deepEqual(harness.focusedActions(), [],
    "unknown telemetry is never treated as idle, so no unconfirmed stop is requested");
  assert.equal(harness.controller.focus, "confirm", "the frozen confirmation is the ordinary path");
  // The confirmation only confirms from the frame that actually drew it whole.
  assert.ok(paneTexts(harness).some((line) => line.includes("stop")),
    "the drawn warning is the operator's own confirmation target");
  harness.baseline = harness.actions.length;
  harness.send("y");
  assert.deepEqual(harness.focusedActions(), [{ type: "stop-remove", id: "native-1", confirmed: true }],
    "the confirmed stop is the same existing action");
});

test("a malformed provider identity is dropped rather than guessed", () => {
  const harness = makeController({
    initialVisible: false,
    nativeCliTargets: [
      { id: "", backend: "claude", label: "no id" },
      { id: "bad", backend: "kittens", label: "no backend" },
      { id: "dup", backend: "claude", label: "first wins" },
      { id: "dup", backend: "codex", label: "duplicate id" },
      { id: "blank", backend: "codex", label: "   " },
    ] as unknown as readonly SidebarNativeCliTarget[],
  });
  harness.controller.updateItems([makeItem({ id: "a" })]);
  harness.send(ALT_LEFT);
  void harness.controller.render(40, 20);
  harness.send(ENTER);
  const texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Provider", "Pi"), JSON.stringify(texts));
  focusSelector(harness, "Provider"); // walk back over the drawn controls
  harness.send(DOWN);
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "first wins", true),
    "only the first entry of a duplicated id survives, and malformed ids and backends are gone");
  harness.send(DOWN);
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Codex", true),
    "a blank label falls back to the backend's stable provider label");
  harness.send(DOWN);
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Pi", true),
    "the cycle stays bounded to Pi plus the two surviving targets");
  assert.equal(paneTexts(harness).some((line) => line.includes("no id") || line.includes("no backend")), false);
});

test("a target the manager would refuse is dropped at the exact shared bound", () => {
  // The same bound the manager validates a create against: a 128-character id is
  // offered, one character more is not, and neither is a C1 control character.
  const targets: readonly SidebarNativeCliTarget[] = [
    { id: "x".repeat(MAX_NATIVE_CLI_TARGET_CHARS), backend: "claude", label: "at the bound" },
    { id: "x".repeat(MAX_NATIVE_CLI_TARGET_CHARS + 1), backend: "claude", label: "one over" },
    { id: "c1\u0080target", backend: "codex", label: "c1 control" },
    { id: "del\u007ftarget", backend: "codex", label: "del control" },
  ];
  const harness = makeController({ initialVisible: false, nativeCliTargets: targets });
  harness.controller.updateItems([makeItem({ id: "a" })]);
  harness.send(ALT_LEFT);
  void harness.controller.render(40, 20);
  harness.send(ENTER);
  const texts = paneTexts(harness);
  assert.ok(drawsSelector(texts, "Provider", "Pi"), JSON.stringify(texts));
  focusSelector(harness, "Provider"); // walk back over the drawn controls
  harness.send(DOWN);
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "at the bound", true),
    "an id exactly at the manager's bound is a real offer");
  harness.send(DOWN);
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Pi", true),
    "the cycle holds only Pi plus the one target inside the bound");
  const drawn = paneTexts(harness).join("\n");
  assert.equal(drawn.includes("one over"), false, "an id past the bound would fail create, so it is never drawn");
  assert.equal(drawn.includes("c1 control"), false, "a C1 control character is not a target id");
  assert.equal(drawn.includes("del control"), false, "DEL is not a target id");
});

test("fresh native choices: a New form offers none until its own refresh settles, and stale answers change nothing (#493)", () => {
  const { harness, texts } = newForm({ freshNativeTargets: true, nativeCliTargets: TARGETS });
  const refreshes = harness.actions.filter((action) => action.type === "new-form-native-refresh");
  assert.equal(refreshes.length, 1, "opening the New form asks Main for one fresh observation");
  const first = refreshes[0] as Extract<SidebarAction, { type: "new-form-native-refresh" }>;
  assert.equal(first.hostId, undefined, "the form opens on Local");
  assert.ok(selectorRowIndex(texts, "Provider") < 0, "no unprobed static target is drawn before the probe settles");
  assert.equal(harness.controller.focus, "form", "the workspace field keeps its initial focus");

  assert.equal(harness.controller.settleNewFormNativeRefresh(first.refreshId + 1, { kind: "local", targets: TARGETS }), false,
    "an answer for another request is ignored");
  assert.equal(harness.controller.settleNewFormNativeRefresh(first.refreshId, { kind: "remote", hostRunId: "run" }), true,
    "the outstanding request is consumed");
  assert.ok(selectorRowIndex(paneTexts(harness), "Provider") < 0, "a remote-shaped answer offers nothing for Local");
  assert.equal(harness.controller.settleNewFormNativeRefresh(first.refreshId, { kind: "local", targets: TARGETS }), false,
    "a request settles at most once");

  // Reopen: a fresh request; its local answer offers exactly the probed targets with Pi first.
  harness.send(ESC); // cancel the form back to the visible roster
  assert.equal(harness.controller.focus, "sidebar");
  void harness.controller.render(40, 20); // the roster must be drawn before a row key acts
  harness.send(ENTER); // reopen New
  assert.equal(harness.controller.focus, "form");
  const second = harness.actions.filter((action) => action.type === "new-form-native-refresh").at(-1) as
    Extract<SidebarAction, { type: "new-form-native-refresh" }>;
  assert.ok(second.refreshId > first.refreshId);
  assert.equal(harness.controller.settleNewFormNativeRefresh(second.refreshId, { kind: "local", targets: [TARGETS[1]!] }), true);
  assert.ok(drawsSelector(paneTexts(harness), "Provider", "Pi"), "Pi stays the default once a native choice appears");
  assert.equal(harness.controller.focus, "form", "settling moves no focus");
  assert.deepEqual(harness.actions.filter((action) => action.type === "create" || action.type === "select"), [],
    "settling submits and selects nothing");

  // A late answer for a closed form is ignored.
  harness.send(ESC);
  assert.equal(harness.controller.settleNewFormNativeRefresh(second.refreshId, { kind: "local", targets: TARGETS }), false);
});

test("an owner that cannot create Pi still lets the operator select and submit its sole native target by key or click", () => {
  const sole = [{ id: "claude", backend: "claude" as const, label: "Claude (owner)" }];
  const noPi = (): PeerUiHost => ({ ...peerHostNative("lab-a", "Lab Alpha", sole), createSupported: false });
  for (const gesture of ["key", "click"] as const) {
    const { harness } = newForm();
    harness.controller.setPeerUiSnapshot(peerSnapshot([noPi()]));
    void paneTexts(harness);
    focusSelector(harness, "Host"); // walk back over the drawn controls to Host
    harness.send(DOWN); // -> Lab Alpha
    const drawn = paneTexts(harness);
    const providerRow = selectorRowIndex(drawn, "Provider");
    assert.ok(providerRow >= 0 && drawsSelector(drawn, "Provider", "choose"),
      `an unoffered Pi is never drawn as the choice: ${JSON.stringify(drawn)}`);
    assert.equal(drawsSelector(drawn, "Provider", "Pi"), false);
    if (gesture === "key") {
      harness.send(TAB); // Host -> Provider
      harness.send(DOWN); // the sole native target
    } else {
      const shown = harness.controller.captureMousePresentation();
      assert.equal(shown.activateFormRowAt?.(20, providerRow, 87, 20), true, "a press on the drawn value selects");
    }
    assert.ok(drawsSelector(paneTexts(harness), "Provider", "Claude (owner)"),
      `${gesture}: the sole native provider is selectable`);
    // Back to the workspace field: Tab leaves the focused Provider line; after a
    // value click the Host line still owns the keys, and Escape leaves it.
    harness.send(gesture === "key" ? TAB : ESC);
    harness.send("/srv/app");
    settleNewForm(harness);
    harness.baseline = harness.actions.length;
    harness.send(ENTER); // move to Create session
    harness.send(ENTER);
    const actions = harness.focusedActions();
    assert.deepEqual(actions.map((action) => action.type), ["create-native-on-peer"], `${gesture}: ${JSON.stringify(actions)}`);
    const submitted = actions[0] as Extract<SidebarAction, { type: "create-native-on-peer" }>;
    assert.deepEqual([submitted.hostId, submitted.backend, submitted.targetId, submitted.workspace],
      ["lab-a", "claude", "claude", "/srv/app"]);
  }
});
