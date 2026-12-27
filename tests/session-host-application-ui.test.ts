/** The sidebar's Settings > Logging menus, and the editors Main opens to correct unusable stored settings. Pure controller tests: no IO, terminal, or platform branch. */
import assert from "node:assert/strict";
import test from "node:test";

import type { LoggingSettings } from "../src/session-host/application-settings";
import { createSessionHostTextField } from "../src/session-host/field-editor";
import { SidebarController, type SidebarAction, type SidebarControllerOptions } from "../src/session-host/sidebar";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const ENTER = "\r";
const ENTER_REPEAT = "\x1b[13;1:2u";
const ENTER_RELEASE = "\x1b[13;1:3u";
const ESC = "\x1b";
const TAB = "\t";
const CLEAR = "\x15";
const TOGGLE = "\x1b[1;3D";
const PASTE = (text: string): string => `\x1b[200~${text}\x1b[201~`;
const COLS = 60;
const ROWS = 20;
const SAVED: LoggingSettings = { level: "info", fileMiB: 10, files: 5 };

function open(options: SidebarControllerOptions = {}) {
  const actions: SidebarAction[] = [];
  const controller = new SidebarController({
    settingsAvailable: true, logging: SAVED, ...options, onAction: (action) => actions.push(action),
  });
  const pane = (cols = COLS, rows = ROWS): string[] => controller.renderForm(cols, rows).lines
    .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());
  return {
    controller, actions, pane,
    text: (): string => pane().join("\n"),
    // Selection keys act only on rows a complete render drew.
    send: (...keys: string[]): void => {
      for (const key of keys) {
        void controller.render(COLS, ROWS);
        controller.handleInput(key);
      }
    },
    saves: () => actions.filter((action) => action.type === "logging-save"),
    forwards: () => actions.filter((action) => action.type === "forward"),
  };
}
type Host = ReturnType<typeof open>;

/** Roster -> Settings -> its last row, Logging. */
function openEditor(host: Host): void {
  host.send(DOWN, ENTER);
  while (!host.pane().includes("> Logging")) {
    assert.ok(host.pane().includes("  Logging"), host.text());
    host.send(DOWN);
  }
  host.send(ENTER);
  assert.match(host.text(), /^ Logging$/m);
}

const set = (value: string): string[] => [CLEAR, ...value];

function controlCell(host: Host, text: string): { column: number; row: number } {
  const lines = host.pane();
  const row = lines.findIndex((line) => line.includes(text));
  assert.ok(row >= 0, `no drawn control ${JSON.stringify(text)}:\n${lines.join("\n")}`);
  return { column: lines[row]!.indexOf(text) + 1, row };
}

function clickAt(host: Host, column: number, row: number): boolean {
  void host.pane();
  return host.controller.captureMousePresentation().activateFormRowAt(column, row, COLS, ROWS);
}

function clickControl(host: Host, text: string): boolean {
  const at = controlCell(host, text);
  return clickAt(host, at.column, at.row);
}

function clickField(host: Host, prefix: string, offset: number): boolean {
  const lines = host.pane();
  const row = lines.findIndex((line) => line.includes(prefix));
  assert.ok(row >= 0, `no drawn field ${JSON.stringify(prefix)}:\n${lines.join("\n")}`);
  const start = lines[row]!.indexOf(prefix) + prefix.length;
  return clickAt(host, start + offset, row);
}

test("Settings lists Host resources before Logging, and Logging last only when supplied", () => {
  const host = open({ reviewSettings: { open: async () => {} } });
  host.send(DOWN, ENTER);
  assert.deepEqual(host.pane().filter((line) => /^[> ] \w/.test(line)),
    ["> Theme", "  Host shortcuts", "  Review settings", "  Host resources", "  Logging"]);

  const without = open({ logging: undefined });
  without.send(DOWN, ENTER);
  assert.deepEqual(without.pane().filter((line) => /^[> ] \w/.test(line)),
    ["> Theme", "  Host shortcuts", "  Host resources"]);
  assert.match(without.text(), /Theme/);
  assert.doesNotMatch(without.text(), /Logging/);
  without.controller.openLoggingSettings("unused");
  assert.doesNotMatch(without.text(), /Logging|unused/);
  const unavailable = open({ settingsAvailable: false });
  unavailable.controller.openLoggingSettings("unavailable");
  assert.equal(unavailable.controller.focus, "sidebar");
  assert.deepEqual(unavailable.saves(), []);

  unavailable.send(DOWN, ENTER);
  assert.doesNotMatch(unavailable.text(), /Logging/);
});

test("Logging renders menu rows, a blank separator, footer hints, and the current level choice", () => {
  const host = open();
  openEditor(host);
  assert.deepEqual(host.pane().slice(0, 7), [
    " Logging",
    "> Level: info",
    "  MiB per file: 10",
    "  Files: 5",
    "",
    "  Save",
    "  Cancel",
  ]);
  assert.match(host.text(), /up\/down select/);
  assert.match(host.text(), /enter open/);
  assert.match(host.text(), /esc cancel/);
  assert.doesNotMatch(host.text(), /\[/);
  assert.doesNotMatch(host.text(), /Level: off, error|Files includes the active one/);

  host.send(ENTER);
  assert.deepEqual(host.pane().slice(0, 6), [
    " Logging level",
    "  off",
    "  error",
    "  warn",
    "> info (current)",
    "  debug",
  ]);
  assert.match(host.text(), /enter choose/);
  assert.match(host.text(), /esc back/);
  assert.doesNotMatch(host.text(), /\[/);
});

test("selected Logging field rows use the selected SGR style", () => {
  const host = open();
  openEditor(host);
  const rawPrefix = (text: string): string => {
    const line = host.controller.renderForm(COLS, ROWS).lines.find((candidate) => candidate.includes(text));
    assert.ok(line !== undefined, `no raw row containing ${text}`);
    return line.slice(0, line.indexOf(text));
  };
  const levelPrefix = rawPrefix("> Level: info");
  host.send(DOWN, DOWN, DOWN);
  const savePrefix = rawPrefix("> Save");
  assert.match(host.text(), /enter save/);
  host.send("\x1b[1;1:2B"); // held Down, as in the Theme picker
  assert.match(host.text(), /> Cancel/);
  assert.match(host.text(), /enter cancel/);
  assert.match(levelPrefix, /\x1b\[/);
  assert.equal(levelPrefix, savePrefix);
});

test("leaving Level with lone Escape leaves mouse rows usable", () => {
  const host = open();
  openEditor(host);
  host.send(ENTER, ESC);
  assert.equal(clickControl(host, "Level: info"), true);
  assert.match(host.text(), /^ Logging level$/m);
});

test("keyboard Level choice, Tab numeric editing, and Save persist one draft and reopen it", () => {
  const host = open();
  openEditor(host);
  host.send(ENTER, DOWN, ENTER);
  assert.match(host.text(), /> Level: debug/);
  host.send(TAB, ...set("25"), TAB, ...set("3"), TAB);
  assert.match(host.text(), /> Save/);
  host.send(ENTER);
  const logging: LoggingSettings = { level: "debug", fileMiB: 25, files: 3 };
  assert.deepEqual(host.saves(), [{ type: "logging-save", requestId: 1, logging }]);
  assert.match(host.text(), /Saving logging settings/);

  host.send(ENTER, "9", TAB);
  assert.equal(host.saves().length, 1, "a pending save takes no edit and no second save");
  assert.equal(host.controller.completeLoggingSave(1, logging), true);
  assert.equal(host.controller.focus, "sidebar");

  host.controller.openLoggingSettings();
  assert.match(host.text(), /> Level: debug/);
  assert.match(host.text(), /MiB per file: 25/);
  assert.match(host.text(), /Files: 3/);
  assert.deepEqual(host.forwards(), []);
});

test("up/down navigates every menu row and Escape backs out of Level before cancelling", () => {
  const host = open();
  openEditor(host);
  host.send(DOWN);
  assert.match(host.text(), /> MiB per file: 10/);
  host.send(DOWN);
  assert.match(host.text(), /> Files: 5/);
  host.send(DOWN);
  assert.match(host.text(), /> Save/);
  host.send(UP);
  assert.match(host.text(), /> Files: 5/);
  host.send(ENTER);
  assert.match(host.text(), /> Files: 5/);
  assert.match(host.text(), /enter save/);

  host.send(ESC);
  assert.ok(host.pane().includes("> Logging"), host.text());
  host.send(ENTER, ENTER, DOWN, ESC);
  assert.match(host.text(), /> Level: info/, "moving the choice does not change the draft");
  host.send(ESC);
  assert.ok(host.pane().includes("> Logging"), host.text());
  host.send(ESC);
  assert.equal(host.controller.focus, "sidebar");
  assert.deepEqual(host.actions, []);
});

test("Logging honors configured Cancel and Submit chords in both menu levels", () => {
  const manager = {
    matches(data: string, action: string): boolean {
      if (action === "app.interrupt") return data === "\x18" || data === LEFT;
      if (action === "tui.input.submit") return data === ENTER || data === RIGHT;
      return false;
    },
    getDefinition(action: string): unknown {
      return action === "tui.input.submit" ? {} : undefined;
    },
    getKeys(action: string): readonly string[] {
      if (action === "app.interrupt") return ["ctrl+x", "left"];
      if (action === "tui.input.submit") return ["enter", "right"];
      return [];
    },
  };
  const host = open({
    reviewSettings: {
      open: async () => {},
      loadKeybindings: () => ({ manager, run: <T>(operation: () => T): T => operation() }),
    },
  });
  openEditor(host);
  host.send(ESC);
  assert.match(host.text(), /> Level: info/);
  host.send("\x18");
  assert.ok(host.pane().includes("> Logging"), host.text());

  host.send(ENTER, RIGHT);
  assert.match(host.text(), /^ Logging level$/m);
  host.send(LEFT);
  assert.match(host.text(), /> Level: info/);
  host.send(RIGHT, DOWN, RIGHT);
  assert.match(host.text(), /> Level: debug/);
  host.send(DOWN, DOWN, DOWN, RIGHT);
  assert.deepEqual(host.saves().map((save) => save.logging), [
    { ...SAVED, level: "debug" },
  ]);
});

test("Logging numeric editors keep the field factory's Cancel and Submit chords and hints", () => {
  const host = open({
    createTextField: ({ initialText }) => ({
      field: createSessionHostTextField({ kind: "name", initialText }),
      matchesCancel: data => data === "\x18",
      matchesSubmit: data => data === "\x13",
      hints: { submit: "ctrl+s", cancel: "ctrl+x", complete: "tab", clear: "ctrl+c", externalEditor: "ctrl+g" },
    }),
  });
  openEditor(host);
  host.send(TAB, ...set("25"));
  assert.match(host.text(), /ctrl\+s save/);
  assert.match(host.text(), /ctrl\+x cancel/);
  host.send("\x18");
  assert.ok(host.pane().includes("> Logging"), host.text());
  assert.deepEqual(host.saves(), []);
  host.send(ENTER, TAB, TAB, ...set("3"), "\x13");
  assert.deepEqual(host.saves().map(save => save.logging), [{ ...SAVED, files: 3 }]);
});

test("an invalid numeric value is refused on its own field and can be corrected", () => {
  for (const [prefix, value, message] of [
    ["  MiB per file: ", "0", /! MiB per file must be a positive whole number/],
    ["  MiB per file: ", "1.5", /! MiB per file must be a positive whole number/],
    ["  Files: ", "-1", /! Files must be a positive safe integer/],
    ["  Files: ", "", /! Files must be a positive safe integer/],
  ] as const) {
    const host = open();
    openEditor(host);
    assert.equal(clickField(host, prefix, prefix.includes("MiB") ? 2 : 1), true);
    host.send(...set(value));
    assert.equal(clickControl(host, "Save"), true);
    assert.deepEqual(host.saves(), [], value);
    assert.match(host.pane().join(" ").replace(/\s+/g, " "), message);

    host.send(...set("7"));
    assert.equal(clickControl(host, "Save"), true);
    const correction = prefix.includes("MiB") ? { fileMiB: 7 } : { files: 7 };
    assert.deepEqual(host.saves().map((save) => save.logging), [
      { ...SAVED, ...correction },
    ]);
  }
});

test("a failed save keeps the draft open with its sanitized reason and can be retried", () => {
  const host = open();
  openEditor(host);
  assert.equal(clickControl(host, "Level: info"), true);
  assert.equal(clickControl(host, "off"), true);
  assert.equal(clickControl(host, "Save"), true);
  host.controller.failLoggingSave(1, "not \x1b[31msaved");
  assert.match(host.text(), /! not .*saved/);
  assert.match(host.text(), /  Level: off/);
  assert.match(host.text(), /> Save/);
  assert.equal(host.controller.focus, "form");
  host.send(ENTER);
  assert.deepEqual(host.saves().map((save) => [save.requestId, save.logging.level]), [[1, "off"], [2, "off"]]);
});

test("environment overrides are shown but never drafted or saved", () => {
  const host = open({ loggingOverrides: { level: "debug", files: 2 } });
  openEditor(host);
  assert.match(host.pane().join(" ").replace(/\s+/g, " "),
    /Environment overrides in effect \(not saved\): Level debug, Files 2/);
  assert.match(host.text(), /> Level: info[^]*  Files: 5/);
  host.send(DOWN, DOWN, DOWN, ENTER);
  assert.deepEqual(host.saves().map((save) => save.logging), [SAVED]);

  const plain = open();
  openEditor(plain);
  assert.doesNotMatch(plain.text(), /override/i);
});

test("only the outstanding request settles, and a cancelled editor stays closed", () => {
  const host = open();
  openEditor(host);
  assert.equal(clickControl(host, "Level: info"), true);
  assert.equal(clickControl(host, "warn"), true);
  assert.equal(clickControl(host, "Save"), true);
  assert.equal(host.controller.completeLoggingSave(99, SAVED), false);
  host.controller.failLoggingSave(99, "stale failure");
  assert.match(host.text(), /Saving logging settings/);

  host.send(ESC, ESC, TOGGLE);
  assert.equal(host.controller.focus, "main");
  const warn: LoggingSettings = { ...SAVED, level: "warn" };
  assert.equal(host.controller.completeLoggingSave(1, warn), true);
  assert.equal(host.controller.focus, "main", "a late result never takes focus");
  assert.equal(host.controller.visible, false);
  assert.equal(host.controller.completeLoggingSave(1, SAVED), false, "a request settles once");

  host.controller.openLoggingSettings();
  assert.match(host.text(), /> Level: warn/, "what was written is what the next open edits");
});

test("the Logging menus' keys, pastes and held Enter never reach the child", () => {
  const host = open();
  openEditor(host);
  host.send(ENTER_REPEAT, ENTER_RELEASE);
  assert.deepEqual(host.saves(), [], "the Enter that opened the editor cannot save by being held");
  host.send(TAB, CLEAR, PASTE("12"), TAB, TAB, ENTER);
  assert.deepEqual(host.saves().map((save) => save.logging), [{ ...SAVED, fileMiB: 12 }]);
  host.controller.completeLoggingSave(1, { ...SAVED, fileMiB: 12 });
  host.send(TOGGLE);
  assert.equal(host.controller.focus, "main");
  host.send(ENTER_REPEAT, ENTER_RELEASE);
  assert.deepEqual(host.forwards(), []);
  host.send(ENTER);
  assert.deepEqual(host.forwards(), [{ type: "forward", data: ENTER }], "a fresh Enter is the child's again");

  const toggled = open();
  openEditor(toggled);
  toggled.send("x", TOGGLE);
  assert.equal(toggled.controller.visible, false);
  assert.deepEqual(toggled.actions, [{ type: "visibility", visible: false }]);
});

test("Logging mouse info → submenu debug → Save → reopen", () => {
  const host = open();
  openEditor(host);
  const level = controlCell(host, "Level: info");
  assert.equal(clickAt(host, 1, level.row), true);
  assert.match(host.text(), /> info \(current\)/);
  assert.equal(clickControl(host, "debug"), true);
  assert.match(host.text(), /> Level: debug/);
  const save = controlCell(host, "Save");
  assert.equal(clickAt(host, 1, save.row), true);
  const logging: LoggingSettings = { ...SAVED, level: "debug" };
  assert.deepEqual(host.saves(), [{ type: "logging-save", requestId: 1, logging }]);
  assert.equal(host.controller.completeLoggingSave(1, logging), true);

  host.controller.openLoggingSettings();
  assert.match(host.text(), /> Level: debug/);
  assert.match(host.text(), /MiB per file: 10/);
  assert.match(host.text(), /Files: 5/);
});

test("Logging mouse numeric carets and Cancel discard level and numeric edits", () => {
  const host = open();
  openEditor(host);
  assert.equal(clickControl(host, "Level: info"), true);
  assert.equal(clickControl(host, "debug"), true);
  assert.equal(clickField(host, "  MiB per file: ", 1), true);
  host.send("9");
  assert.equal(clickField(host, "  Files: ", 0), true);
  host.send("3");
  assert.match(host.text(), /MiB per file: 190/);
  assert.match(host.text(), /Files: 35/);
  const cancel = controlCell(host, "Cancel");
  assert.equal(clickAt(host, 1, cancel.row), true);
  assert.deepEqual(host.saves(), []);

  host.controller.openLoggingSettings();
  assert.match(host.text(), /> Level: info/);
  assert.match(host.text(), /MiB per file: 10/);
  assert.match(host.text(), /Files: 5/);
});

test("Logging pointer targets refuse stale frames and pending saves", () => {
  const host = open();
  openEditor(host);
  const levelLines = host.pane();
  const levelRow = levelLines.findIndex((line) => line.includes("Level: info"));
  assert.ok(levelRow >= 0);
  const levelColumn = levelLines[levelRow]!.indexOf("Level: info") + 1;
  const stale = host.controller.captureMousePresentation();
  host.send(ENTER);
  assert.equal(stale.activateFormRowAt(levelColumn, levelRow, COLS, ROWS), false);

  assert.equal(clickControl(host, "debug"), true);
  assert.equal(clickControl(host, "Save"), true);
  assert.equal(host.saves().length, 1);
  const savingLines = host.pane();
  const saveRow = savingLines.findIndex((line) => line.includes("Save"));
  assert.ok(saveRow >= 0);
  const saveColumn = savingLines[saveRow]!.indexOf("Save") + 1;
  const pending = host.controller.captureMousePresentation();
  assert.equal(pending.activateFormRowAt(saveColumn, saveRow, COLS, ROWS), false);
  const numericRow = savingLines.findIndex((line) => line.includes("  MiB per file: "));
  assert.ok(numericRow >= 0);
  const numericColumn = savingLines[numericRow]!.indexOf("  MiB per file: ") + "  MiB per file: ".length;
  assert.equal(pending.activateFormRowAt(numericColumn, numericRow, COLS, ROWS), false);
  assert.equal(host.saves().length, 1, "a pending save accepts no second pointer action");
  assert.equal(host.controller.completeLoggingSave(1, { ...SAVED, level: "debug" }), true);
});

test("openLoggingSettings shows a sanitized startup warning until a save succeeds", () => {
  const host = open({ initialVisible: false, logging: { ...SAVED, files: 5 } });
  host.controller.openLoggingSettings("Logging is off: saved files is invalid.\x1b[31m\n Correct it and save.");
  assert.equal(host.controller.visible, true);
  assert.equal(host.controller.focus, "form");
  assert.deepEqual(host.actions, [{ type: "visibility", visible: true }]);
  const warned = /! Logging is off: saved files is invalid\..*Correct it and save\./;
  const flat = (cols?: number): string => host.pane(cols).join(" ").replace(/\s+/g, " ");
  assert.match(flat(), warned);
  assert.match(flat(40), warned, "a narrow pane still shows it whole");
  assert.doesNotMatch(host.pane().join(""), /[\x00-\x1f]/);

  host.send(TAB);
  assert.match(flat(), warned, "moving between fields keeps it");
  host.send(ESC);
  assert.equal(host.controller.focus, "sidebar", "a direct open returns to the roster");
  host.controller.openLoggingSettings();
  assert.match(flat(), warned, "cancelling corrected nothing");

  host.send(DOWN, DOWN, DOWN, ENTER);
  host.controller.failLoggingSave(1, "disk refused");
  assert.match(flat(), /Correct it and save\..*disk refused/);
  host.send(ENTER);
  assert.equal(host.controller.completeLoggingSave(2, SAVED), true);
  host.controller.openLoggingSettings();
  assert.doesNotMatch(flat(), /!/);
  assert.deepEqual(host.forwards(), []);
});

test("openShortcutSettings shows a sanitized startup warning in the Host shortcuts editor until a save succeeds", () => {
  const host = open({ initialVisible: false });
  host.controller.openShortcutSettings("Stored shortcuts are invalid;\x1b[31m\n defaults are active.");
  assert.equal(host.controller.focus, "form");
  assert.deepEqual(host.actions, [{ type: "visibility", visible: true }]);
  const warned = /! Stored shortcuts are invalid;.*defaults are active\./;
  const flat = (cols?: number): string => host.pane(cols).join(" ").replace(/\s+/g, " ");
  assert.match(flat(), /^ Host shortcuts .*> Toggle \(stored\): alt\+left .*Return to Main: alt\+right/);
  assert.match(flat(), warned);
  assert.match(flat(40), warned, "a narrow pane still shows it whole");

  host.send(TAB, ...set("alt+left"), ENTER);
  assert.match(flat(), warned, "a refused pair keeps the warning beside its own error");
  assert.equal(host.actions.length, 1);
  host.send(ESC);
  assert.equal(host.controller.focus, "sidebar", "a direct open returns to the roster");

  host.send(DOWN, ENTER, DOWN, ENTER);
  assert.match(flat(), warned, "cancelling corrected nothing, so Settings still shows it");
  host.send(...set("f8"), ENTER);
  assert.match(flat(), /Saving host shortcuts/);
  const bindings = { toggle: "f8", returnToMain: "alt+right" };
  assert.deepEqual(host.actions.at(-1), { type: "host-shortcuts-save", requestId: 1, bindings });
  assert.equal(host.controller.completeHostShortcutSave(1, bindings), true);
  host.send(ENTER, ENTER);
  assert.match(flat(), /> Toggle \(stored\): f8/);
  assert.doesNotMatch(flat(), /!/);
  assert.deepEqual(host.forwards(), []);

  const unavailable = open({ settingsAvailable: false, initialVisible: false });
  unavailable.controller.openShortcutSettings("unused");
  assert.equal(unavailable.controller.visible, false);
});
