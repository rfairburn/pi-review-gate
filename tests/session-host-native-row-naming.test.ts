/**
 * Focused UI tests for read-only local Claude Edit and Codex rename (#903),
 * with the existing Pi edit intent and native roster title display unchanged.
 *
 * Everything here is pure frontend: the controller renders and emits action DTOs,
 * so no process, PTY, filesystem, config, or provider work happens.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { KeybindingsManager } from "pi-session-host-tui";

import type { NativeCodexNameEdit } from "../src/session-host/native-codex-name-edit";
import { MAX_NATIVE_DISPLAY_NAME_CHARS } from "../src/session-host/session-backend";
import {
  SIDEBAR_GENERATED_SGR_ALLOWLIST,
  type SidebarAction,
  type SidebarControllerOptions,
  type SidebarItem,
  SidebarController,
} from "../src/session-host/sidebar";

const SGR_PATTERN = /\x1b\[[0-9;]*m/g;
const ALT_LEFT = "\x1b[1;3D";
const ALT_RIGHT = "\x1b[1;3C";
const ENTER = "\r";
const ESC = "\x1b";
const ESC_REPEAT = "\x1b[27;1:2u";
const ESC_RELEASE = "\x1b[27;1:3u";
const UP = "\x1b[A";

/** One live native Claude row, exactly as the host projects it. */
function nativeItem(overrides: Partial<SidebarItem> = {}): SidebarItem {
  return {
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
    ...overrides,
  };
}

/** One ordinary Pi row with an observed native conversation. */
function piItem(): SidebarItem {
  return {
    id: "pi-1",
    label: "pi-label",
    workspace: "/ws/pi-1",
    agentDir: "/agents/pi-1",
    lifecycle: "alive",
    hasLiveProcess: true,
    busy: false,
    pendingInput: false,
    inputSurface: false,
    activity: [],
    nativeSession: { sessionId: "11111111-1111-4111-8111-111111111111", epoch: 1, name: "old name" },
  };
}

interface Harness {
  controller: SidebarController;
  actions: SidebarAction[];
  baseline: number;
  send(data: string): void;
  focusedActions(): SidebarAction[];
  text(cols?: number, rows?: number): string[];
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
    text: (cols = 60, rows = 30) => {
      const rendered = controller.render(cols, rows).lines;
      for (const line of rendered) {
        for (const sgr of line.match(SGR_PATTERN) ?? []) {
          assert.ok(SIDEBAR_GENERATED_SGR_ALLOWLIST.has(sgr.slice(2, -1)),
            `unexpected generated SGR ${JSON.stringify(sgr)} in ${JSON.stringify(line)}`);
        }
        assert.ok(!line.replace(SGR_PATTERN, "").includes("\x1b"),
          `raw ESC outside a generated SGR: ${JSON.stringify(line)}`);
      }
      return rendered.map((line) => line.replace(SGR_PATTERN, ""));
    },
  };
  return harness;
}

/** Draw the roster with these rows, sidebar-focused, with the LAST card highlighted. */
function rosterWith(items: SidebarItem[], options: SidebarControllerOptions = {}): Harness {
  const harness = makeController({ initialVisible: false, ...options });
  harness.controller.updateItems(items);
  harness.send(ALT_LEFT);
  assert.equal(harness.controller.focus, "sidebar");
  void harness.text();
  // Walk up the action tail onto the last session card.
  for (let step = 0; step < 2; step += 1) harness.send(UP);
  assert.equal(harness.controller.selectedId, items.at(-1)?.id);
  void harness.text();
  harness.baseline = harness.actions.length;
  return harness;
}

const drawnText = (harness: Harness): string => harness.text().join("\n");

test("local Codex E asks Main for exact proof; the form hands it off once without publishing it", () => {
  const harness = rosterWith([nativeItem({ backend: "codex", label: "Provider title" })]);
  const { controller } = harness;
  const admission = Object.freeze({}) as NativeCodexNameEdit;
  harness.send("e");
  assert.deepEqual(harness.focusedActions(), [{ type: "edit-owned-codex", id: "native-1" }]);
  assert.equal(controller.focus, "sidebar", "E never opens a caption editor without Main's proof");
  assert.equal(controller.openOwnedCodexEdit("native-1", admission), true);
  assert.ok(drawnText(harness).includes("Provider title"));
  harness.send("Proposed title");
  harness.send(ENTER);
  assert.deepEqual(harness.focusedActions().at(-1), { type: "rename-owned-codex", requestId: 1, name: "Proposed title" });
  assert.equal(controller.takeOwnedCodexNameAdmission(2), undefined, "another request cannot take the proof");
  assert.equal(controller.takeOwnedCodexNameAdmission(1), admission);
  assert.equal(controller.takeOwnedCodexNameAdmission(1), undefined, "the proof is no longer held by the form");
  harness.send(ESC);
  assert.equal(controller.focus, "sidebar");
  assert.equal(controller.openOwnedCodexEdit("native-1", Object.freeze({}) as NativeCodexNameEdit), true);
  harness.send("x".repeat(MAX_NATIVE_DISPLAY_NAME_CHARS + 1));
  harness.send(ENTER);
  assert.match(drawnText(harness), /Name must be one line/);
  controller.updateItems([]);
  assert.match(drawnText(harness), /Codex rename not sent/, "row loss supersedes the validation error immediately");
  controller.updateItems([nativeItem({ backend: "codex", label: "Provider title" })]);
  harness.send("\x15");
  harness.send("New draft");
  harness.send(ENTER);
  assert.equal(harness.focusedActions().filter((action) => action.type === "rename-owned-codex").length, 1,
    "a removed row cannot revive an admission when its card returns");
  assert.ok(drawnText(harness).includes("Codex rename not sent"));
  assert.match(drawnText(harness), /New draft/);
});

test("local Claude E draws only the current name, guidance, and Escape; keys and paste never write", () => {
  let fieldCreations = 0;
  const harness = rosterWith([piItem(), nativeItem({ label: "Current Claude title" })], {
    createTextField: () => { fieldCreations += 1; throw new Error("unexpected editor"); },
  });
  const { controller } = harness;
  controller.setActiveMainOwner("pi-1");
  harness.send("e");
  assert.equal(controller.focus, "form");
  const frame = harness.text(48, 14);
  const text = frame.map((line) => line.trim()).filter(Boolean);
  assert.deepEqual(text.slice(0, 3), ["Edit native session name", "Current name (display only):", "Current Claude title"]);
  assert.equal(text.slice(3, -1).join(" "),
    "Direct editing of a Claude session name from the sidebar is unsupported. Use /rename from within the session instead.");
  assert.equal(frame.at(-1)?.trim(), "esc close");
  assert.equal(controller.render(48, 14).cursor, undefined);

  for (const input of [ENTER, "/rename Wrong title", ENTER, "\x07", ESC_REPEAT,
    "\x1b[20", "0~", "Pasted title", ENTER, ESC, ALT_LEFT, ALT_RIGHT, "\x1b[20", "1~", ENTER]) {
    harness.send(input);
    assert.equal(controller.focus, "form", `inert input must not dismiss Edit: ${JSON.stringify(input)}`);
  }
  assert.equal(fieldCreations, 0, "read-only Edit never creates an editor");
  assert.deepEqual(harness.text(48, 14), frame, "the rendered title and guidance never become a draft or pending save");
  assert.deepEqual(harness.actions.slice(harness.baseline), [], "no rename, caption, or forwarded child input");

  harness.send(ESC);
  harness.send(ESC_REPEAT);
  assert.equal(controller.focus, "sidebar");
  assert.equal(controller.visible, true);
  assert.equal(controller.selectedId, "native-1");
  assert.equal(controller.activeMainOwnerID, "pi-1");
  assert.equal(controller.items.find((item) => item.id === "native-1")?.label, "Current Claude title");
  assert.doesNotMatch(drawnText(harness), /Edit native session name/);
  harness.send(ALT_RIGHT); // ordinary return to the existing owner, not selection of Claude
  assert.equal(controller.focus, "main");
  harness.send(ESC_REPEAT);
  harness.send(ESC_RELEASE);
  assert.deepEqual(harness.actions.slice(harness.baseline), [], "dismissal and the held Escape never reach Main's child");
});

test("read-only Claude Edit honors the configured interrupt without opening an editor", () => {
  const manager = new KeybindingsManager({
    "app.clear": { defaultKeys: "ctrl+c" },
    "app.editor.external": { defaultKeys: "ctrl+g" },
    "app.interrupt": { defaultKeys: "escape" },
  }, { "app.interrupt": "ctrl+x" });
  let fieldCreations = 0;
  const harness = rosterWith([piItem(), nativeItem()], {
    reviewSettings: {
      open: async () => assert.fail("Edit must not start a review-settings transaction"),
      loadKeybindings: () => ({ manager, run: (operation) => operation() }),
    },
    createTextField: () => { fieldCreations += 1; throw new Error("unexpected editor"); },
  });
  const { controller } = harness;
  controller.setActiveMainOwner("pi-1");
  harness.send("e");
  assert.equal(harness.text().at(-1)?.trim(), "esc close");
  harness.send("\x1b[200~");
  harness.send("\x18"); // Ctrl+X within a streamed paste is opaque.
  harness.send("\x1b[201~");
  assert.equal(controller.focus, "form");
  harness.send("\x18");
  assert.equal(controller.focus, "sidebar");
  assert.equal(controller.visible, true);
  assert.equal(controller.selectedId, "native-1");
  assert.equal(controller.activeMainOwnerID, "pi-1");
  void harness.text();
  harness.send("e");
  assert.equal(controller.focus, "form");
  harness.send(ESC);
  assert.equal(controller.focus, "sidebar", "Escape still closes even when app.interrupt is remapped");
  assert.equal(fieldCreations, 0);
  assert.deepEqual(harness.actions.slice(harness.baseline), [], "neither dismissal emits an action or child input");
});

test("local Claude Edit consumes the return chord and the reserved toggle dismisses normally", () => {
  const harness = rosterWith([nativeItem()]);
  const { controller } = harness;
  controller.setActiveMainOwner("native-1");
  harness.send("e");
  harness.send("\x1b[1;3:1C"); // Kitty Alt+Right press, claimed by the form
  assert.equal(controller.focus, "form");
  harness.send(ALT_LEFT);
  assert.equal(controller.focus, "main");
  assert.equal(controller.visible, false);
  assert.equal(controller.activeMainOwnerID, "native-1");
  harness.send("\x1b[1;3:2C");
  harness.send("\x1b[1;3:3C");
  assert.deepEqual(harness.actions.slice(harness.baseline), [{ type: "visibility", visible: false }]);
  harness.send(ALT_LEFT);
  assert.equal(controller.focus, "sidebar");
  assert.doesNotMatch(drawnText(harness), /Edit native session name/);
});

test("local Claude Edit has no clickable field and retains ordinary wide roster click dismissal", () => {
  const harness = rosterWith([piItem(), nativeItem({ label: "Current Claude title" })]);
  const { controller } = harness;
  harness.send("e");
  const rows = 24;
  const rosterCols = 40;
  const formCols = 48;
  const roster = controller.renderRoster(rosterCols, rows).lines;
  const form = controller.renderForm(formCols, rows);
  const mouse = controller.captureMousePresentation();
  const titleRow = form.lines.findIndex((line) => line.includes("Current Claude title"));
  assert.ok(titleRow >= 0);
  assert.equal(mouse.activateFormRowAt(2, titleRow, formCols, rows), false, "the name is not a mouse target");
  const claudeRow = roster.findIndex((line) => line.includes("Current Claude title"));
  assert.ok(claudeRow >= 0);
  assert.equal(mouse.activateRosterAt(2, claudeRow, rosterCols, rows), true);
  assert.equal(controller.focus, "form", "clicking the same highlight leaves Edit open");
  assert.deepEqual(harness.actions.slice(harness.baseline), []);

  const piRow = roster.findIndex((line) => line.includes("old name"));
  assert.ok(piRow >= 0);
  assert.equal(mouse.activateRosterAt(2, piRow, rosterCols, rows), true);
  assert.equal(controller.focus, "main");
  assert.deepEqual(harness.actions.slice(harness.baseline), [{ type: "select", id: "pi-1" }],
    "the different row dismisses Edit and only activates the clicked row");
  assert.doesNotMatch(controller.renderForm(formCols, rows).lines.join("\n"), /Edit native session name/);
});

// ---------------------------------------------------------------------------
// The card title follows the caption, and a placeholder stays honest.
// ---------------------------------------------------------------------------

test("the native card title is the operator's caption, or the stable provider label without one", () => {
  const titles = (items: SidebarItem[]): string => {
    const harness = makeController({ initialVisible: false });
    harness.controller.updateItems(items);
    harness.send(ALT_LEFT);
    return harness.text(60, 30).join("\n");
  };

  const unnamed = titles([nativeItem()]);
  assert.ok(unnamed.split("\n").some((line) => line.trimEnd() === "Claude"), unnamed);
  assert.equal(unnamed.includes("Fleet work"), false);

  const named = titles([nativeItem({ label: "Fleet work" })]);
  assert.ok(named.includes("Fleet work"), named);

  const placeholder = titles([nativeItem({
    label: "Fleet work",
    lifecycle: "error",
    hasLiveProcess: false,
    unavailable: true,
    activity: ["This remembered Claude session has no known conversation; it was not restarted"],
  })]);
  assert.ok(placeholder.includes("Fleet work (unavailable)"),
    `a remembered placeholder keeps its caption and still states it is unavailable: ${placeholder}`);

  const unnamedPlaceholder = titles([nativeItem({
    lifecycle: "error",
    hasLiveProcess: false,
    unavailable: true,
    activity: ["This remembered Claude session has no known conversation; it was not restarted"],
  })]);
  assert.ok(unnamedPlaceholder.includes("Claude (unavailable)"), unnamedPlaceholder);
});

test("E on a remembered native placeholder refuses to open Edit", () => {
  const harness = rosterWith([nativeItem({
    lifecycle: "error",
    hasLiveProcess: false,
    unavailable: true,
    activity: ["This remembered Claude session has no known conversation; it was not restarted"],
  })]);
  assert.equal(drawnText(harness).includes("e edit name"), false,
    "the footer advertises no naming affordance the placeholder would refuse");
  harness.send("e");
  assert.deepEqual(harness.focusedActions(), [], "a placeholder owns no live session to name");
  assert.equal(harness.controller.focus, "sidebar", "no editor opens on a stale slot");
  assert.ok(drawnText(harness).includes("A remembered native row is not a live session to name"),
    drawnText(harness));

  // A live native row keeps the affordance, because there E is honored.
  const live = rosterWith([nativeItem()]);
  assert.ok(drawnText(live).includes("e edit name"), drawnText(live));
});

// ---------------------------------------------------------------------------
// The Pi rename path is untouched.
// ---------------------------------------------------------------------------

test("E on a Pi row still emits the ordinary edit intent with its observed native tuple", () => {
  const harness = rosterWith([piItem()]);
  harness.send("e");
  assert.deepEqual(harness.focusedActions(), [{
    type: "edit",
    id: "pi-1",
    nativeSession: { sessionId: "11111111-1111-4111-8111-111111111111", epoch: 1, name: "old name" },
  }], "the Pi conversation rename keeps its authenticated tuple-carrying intent");
});
