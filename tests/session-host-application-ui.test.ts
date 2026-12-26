/** The sidebar's Settings > Logging editor, and the editors Main opens to correct unusable stored settings. Pure controller tests: no IO, terminal, or platform branch. */
import assert from "node:assert/strict";
import test from "node:test";

import type { LoggingSettings } from "../src/session-host/application-settings";
import { SidebarController, type SidebarAction, type SidebarControllerOptions } from "../src/session-host/sidebar";

const DOWN = "\x1b[B";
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

test("Settings lists Logging last, and only when logging settings are supplied", () => {
  const host = open({ reviewSettings: { open: async () => {} } });
  host.send(DOWN, ENTER);
  assert.deepEqual(host.pane().filter((line) => /^[> ] \w/.test(line)),
    ["> Theme", "  Host shortcuts", "  Review settings", "  Logging"]);

  const without = open({ logging: undefined });
  without.send(DOWN, ENTER);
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

test("editing all three fields saves one validated value and shows it on the next open", () => {
  const host = open();
  openEditor(host);
  assert.match(host.text(), /> Level: info[^]*  MiB per file: 10\n  Files: 5/);
  host.send(...set("debug"), TAB, ...set("25"), TAB, ...set("3"), ENTER);
  const logging: LoggingSettings = { level: "debug", fileMiB: 25, files: 3 };
  assert.deepEqual(host.saves(), [{ type: "logging-save", requestId: 1, logging }]);
  assert.match(host.text(), /Saving logging settings/);
  host.send(ENTER, "9", TAB);
  assert.equal(host.saves().length, 1, "a pending save takes no edit and no second save");
  assert.equal(host.controller.completeLoggingSave(1, logging), true);
  assert.equal(host.controller.focus, "sidebar");

  host.send(ENTER, ENTER);
  assert.match(host.text(), /> Level: debug[^]*  MiB per file: 25\n  Files: 3/);
  assert.deepEqual(host.forwards(), []);
});

test("Escape cancels back to Settings, then the roster, and discards the draft", () => {
  const host = open();
  openEditor(host);
  host.send(...set("error"), ESC);
  assert.ok(host.pane().includes("> Logging"), host.text());
  host.send(ENTER);
  assert.match(host.text(), /> Level: info/);
  host.send(ESC, ESC);
  assert.equal(host.controller.focus, "sidebar");
  assert.equal(host.controller.visible, true);
  assert.deepEqual(host.actions, []);
});

test("an invalid value is refused on its own field and can be corrected", () => {
  for (const [index, value, message] of [
    [0, "loud", /! Level must be off, error, warn, info or debug/],
    [1, "0", /! MiB per file must be a positive whole number/],
    [1, "1.5", /! MiB per file must be a positive whole number/],
    [2, "-1", /! Files must be a positive safe integer/],
    [2, "", /! Files must be a positive safe integer/],
  ] as const) {
    const host = open();
    openEditor(host);
    host.send(...Array<string>(index).fill(TAB), ...set(value));
    // Save from another field: the refusal still lands on the one at fault.
    host.send(TAB, ENTER);
    assert.deepEqual(host.saves(), [], value);
    assert.match(host.pane().join(" ").replace(/\s+/g, " "), message);
    host.send(...set(index === 0 ? "warn" : "7"), ENTER);
    assert.deepEqual(host.saves().map((save) => save.logging), [
      { ...SAVED, ...[{ level: "warn" }, { fileMiB: 7 }, { files: 7 }][index] },
    ]);
  }
});

test("a failed save keeps the draft open with its sanitized reason and can be retried", () => {
  const host = open();
  openEditor(host);
  host.send(...set("off"), ENTER);
  host.controller.failLoggingSave(1, "not \x1b[31msaved");
  assert.match(host.text(), /! not .*saved/);
  assert.match(host.text(), /> Level: off/);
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
  host.send(ENTER);
  assert.deepEqual(host.saves().map((save) => save.logging), [SAVED]);

  const plain = open();
  openEditor(plain);
  assert.doesNotMatch(plain.text(), /override/i);
});

test("only the outstanding request settles, and a cancelled editor stays closed", () => {
  const host = open();
  openEditor(host);
  host.send(...set("warn"), ENTER);
  assert.equal(host.controller.completeLoggingSave(99, SAVED), false);
  host.controller.failLoggingSave(99, "stale failure");
  assert.match(host.text(), /Saving logging settings/);

  host.send(ESC, ESC); // to Settings, then the roster
  host.send(TOGGLE); // and hidden, with Main focused
  assert.equal(host.controller.focus, "main");
  const warn: LoggingSettings = { ...SAVED, level: "warn" };
  assert.equal(host.controller.completeLoggingSave(1, warn), true);
  assert.equal(host.controller.focus, "main", "a late result never takes focus");
  assert.equal(host.controller.visible, false);
  assert.equal(host.controller.completeLoggingSave(1, SAVED), false, "a request settles once");

  host.send(TOGGLE, ENTER, DOWN, DOWN, ENTER);
  assert.match(host.text(), /> Level: warn/, "what was written is what the next open edits");
});

test("the editor's keys, pastes and held Enter never reach the child", () => {
  const host = open();
  openEditor(host);
  host.send(ENTER_REPEAT, ENTER_RELEASE);
  assert.deepEqual(host.saves(), [], "the Enter that opened the editor cannot save by being held");
  host.send(TAB, CLEAR, PASTE("12"), DOWN, "\x1b[1;3C", ENTER);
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

test("a click opens Logging and places the caret; a pending save or the next field refuses it", () => {
  const host = open();
  host.send(DOWN, ENTER);
  const click = (column: number, row: number, map = host.controller.captureMousePresentation()): boolean =>
    map.activateFormRowAt(column, row, COLS, ROWS);
  assert.equal(click(3, host.pane().indexOf("  Logging")), true);
  const row = host.pane().findIndex((line) => line.startsWith("> Level: info"));
  const drawn = host.controller.captureMousePresentation();
  assert.equal(click("> Level: ".length, row, drawn), true);
  host.controller.handleInput("x");
  assert.match(host.text(), /> Level: xinfo/);
  host.send("\x7f", TAB);
  assert.equal(click("> Level: ".length, row, drawn), false);
  void host.pane();
  host.send(ENTER);
  const active = host.pane().findIndex((line) => line.startsWith("> MiB per file"));
  assert.equal(click("> MiB per file: ".length, active), false);
  assert.equal(host.saves().length, 1);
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

  host.send(ENTER);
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
