/**
 * Focused New-form layout/input regressions for the New form's Provider line
 * (issue #277 host-UI slice, revised by the #857 terminal layout).
 *
 * The New form draws, top down, its header, a blank row, Host, the optional
 * Provider, the Workspace selector, and then the bordered Path field. These
 * tests pin what the Provider line must never disturb:
 *
 * - the Provider line is drawn between the Host line and the Workspace selector
 *   and moves the selector and field block down by exactly one row, while the
 *   pane keeps its exact row count and the hint footer keeps the last row;
 * - the native field keeps its width and only yields height, so a field that
 *   fills its whole budget never displaces the Provider line, status, or footer;
 * - a pending "Starting"/error status always keeps its own row beside the
 *   Provider line, and a pane with no spare row draws no Provider row at all
 *   rather than displacing the status, the footer, or the field; and
 * - a Provider row the layout suppressed never owns the keyboard: the focus
 *   ring cannot stop on it, an existing focus is released by the render that
 *   lost the space, and typing plus Enter keep reaching the Path editor.
 *
 * One case uses the REAL pinned native field adapter, so the default Path
 * focus, typing, and single-Enter submission are proven against the actual
 * Editor while a Provider line is drawn.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "pi-session-host-tui";

import { createSessionHostTextField } from "../src/session-host/field-editor";
import {
  SIDEBAR_GENERATED_SGR_ALLOWLIST,
  type SidebarAction,
  type SidebarControllerOptions,
  type SidebarFieldFactoryOptions,
  type SidebarFieldFactoryResult,
  type SidebarItem,
  type SidebarNativeCliTarget,
  SidebarController,
} from "../src/session-host/sidebar";
import type { SessionHostFieldRender, SessionHostFieldSubmission } from "../src/session-host/field-editor";

const SGR_PATTERN = /\x1b\[[0-9;]*m/g;
const ENTER = "\r";
const ALT_LEFT = "\x1b[1;3D";
const SHIFT_TAB = "\x1b[Z";
const TAB = "\t";
const DOWN = "\x1b[B";
const ESCAPE = "\x1b";

/** The two default native targets a production host offers. */
const TARGETS: readonly SidebarNativeCliTarget[] = [
  { id: "claude", backend: "claude", label: "Claude Code (default)" },
  { id: "codex", backend: "codex", label: "Codex CLI (default)" },
];

/** The real session-host New-form pane: 120x50 outer minus sidebar and chrome. */
const MAIN_PANE_COLS = 87;
const MAIN_PANE_ROWS = 47;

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

/**
 * Deterministic native-field stand-in that records every render budget it is
 * given. `renderedRows` models a field that actually fills its budget (a long
 * wrapped value plus a completion list) instead of the ordinary three rows.
 */
class BudgetField {
  readonly budgets: string[] = [];
  private text: string;
  constructor(
    initialText: string,
    private readonly renderedRows: number | null,
    private readonly onSubmit: (submission: SessionHostFieldSubmission) => void,
  ) {
    this.text = initialText;
  }
  handleInput(data: string): void {
    if (data === ENTER) {
      this.onSubmit({ text: this.text, value: this.text, source: "typed" });
      return;
    }
    if (!data.startsWith("\x1b")) this.text += data;
  }
  getValue(): string { return this.text; }
  dispose(): void { /* owns nothing */ }
  render(cols: number, rows: number): SessionHostFieldRender {
    this.budgets.push(`${cols}x${rows}`);
    const count = Math.max(2, this.renderedRows ?? 3);
    const body = `${this.text.slice(0, Math.max(0, cols - 1))}${" ".repeat(cols)}`;
    const lines = ["─".repeat(cols)];
    for (let index = 1; index < count - 1; index += 1) lines.push(index === 1 ? body : " ".repeat(cols));
    lines.push("─".repeat(cols));
    return { lines, cursor: { column: 1, row: 1, visible: true }, contentRow: 1 };
  }
}

interface Harness {
  controller: SidebarController;
  actions: SidebarAction[];
  budgets: string[];
  send(data: string): void;
  pane(cols: number, rows: number): string[];
}

function makeHarness(options: {
  readonly targets?: readonly SidebarNativeCliTarget[];
  readonly renderedRows?: number | null;
}): Harness {
  const actions: SidebarAction[] = [];
  let field: BudgetField | undefined;
  const controllerOptions: SidebarControllerOptions = {
    workspaceBasePath: "/pi-review-gate-test-missing-workspace",
    initialVisible: false,
    ...(options.targets === undefined ? {} : { nativeCliTargets: options.targets }),
    createTextField: (fieldOptions: SidebarFieldFactoryOptions): SidebarFieldFactoryResult => {
      field = new BudgetField(
        fieldOptions.initialText ?? "",
        options.renderedRows ?? null,
        fieldOptions.onSubmit,
      );
      return { field: field as unknown as SidebarFieldFactoryResult["field"] };
    },
    onAction: (action: SidebarAction) => actions.push(action),
  };
  const controller = new SidebarController(controllerOptions);
  controller.updateItems([makeItem("a")]);
  controller.handleInput(ALT_LEFT); // show the sidebar and focus the roster
  void controller.render(40, 20);
  controller.handleInput(ENTER); // the default "New session" row opens the form
  assert.equal(controller.focus, "form");
  return {
    controller,
    actions,
    get budgets() { return field?.budgets ?? []; },
    send: (data: string) => controller.handleInput(data),
    pane: (cols: number, rows: number) => checkPane(controller.render(cols, rows).lines, cols),
  };
}

/** Rejects out-of-band escapes/over-wide rows, then returns plain pane text. */
function checkPane(lines: readonly string[], cols: number): string[] {
  for (const line of lines) {
    for (const sgr of line.match(SGR_PATTERN) ?? []) {
      assert.ok(SIDEBAR_GENERATED_SGR_ALLOWLIST.has(sgr.slice(2, -1)),
        `unexpected generated SGR ${JSON.stringify(sgr)} in ${JSON.stringify(line)}`);
    }
    const text = line.replace(SGR_PATTERN, "");
    assert.ok(!text.includes("\x1b"), `raw ESC outside generated SGR: ${JSON.stringify(line)}`);
    assert.ok(visibleWidth(text) <= cols, `rendered row wider than the pane: ${JSON.stringify(line)}`);
  }
  return lines.map((line) => line.replace(SGR_PATTERN, ""));
}

const trimmed = (lines: readonly string[]): string[] => lines.map((line) => line.replace(/\s+$/g, ""));


/** One drawn selector row at a pane at least 60 columns wide (value fits 26 cells). */
const choiceRow = (name: string, value: string, focused = false): string =>
  `${focused ? ">" : " "} ${name.padEnd(15)}[ ${value.padEnd(26)} ]`;
const fieldWidth = (budget: string | undefined): number => Number(budget?.split("x")[0]);
const fieldRows = (budget: string | undefined): number => Number(budget?.split("x")[1]);

// ---------------------------------------------------------------------------
// The Provider line takes one spare row; the field keeps its width.
// ---------------------------------------------------------------------------

test("the Provider line keeps the native field's width, the pane height, and the footer, at any geometry", () => {
  for (const [cols, rows] of [[MAIN_PANE_COLS, MAIN_PANE_ROWS], [87, 20], [84, 23], [87, 10], [48, 14], [40, 9]] as const) {
    for (const renderedRows of [null, 200]) {
      const without = makeHarness({ renderedRows });
      const withProvider = makeHarness({ targets: TARGETS, renderedRows });
      const plainPane = trimmed(without.pane(cols, rows));
      const providerPane = trimmed(withProvider.pane(cols, rows));
      const where = `${cols}x${rows} (field rows ${renderedRows ?? "ordinary"})`;

      assert.ok(withProvider.budgets.length > 0, "the New form rendered its native field");
      // The Provider line costs height only: the field keeps the exact width
      // beside the fixed label column, and never gains rows from the extra line.
      assert.equal(fieldWidth(withProvider.budgets.at(-1)), cols - (cols >= 60 ? 17 : 14), where);
      assert.equal(fieldWidth(withProvider.budgets.at(-1)), fieldWidth(without.budgets.at(-1)), where);
      assert.ok(fieldRows(withProvider.budgets.at(-1)) <= fieldRows(without.budgets.at(-1)), where);
      // The pane's own row count is unchanged, the footer keeps the last row, and
      // even a field that fills its whole budget never displaces the Provider line.
      assert.equal(providerPane.length, rows, where);
      assert.equal(plainPane.length, rows, where);
      assert.equal(providerPane.at(-1), plainPane.at(-1), where);
      assert.ok(providerPane.some((line) => line.startsWith("  Provider")),
        `the offered Provider line disappeared at ${where}: ${JSON.stringify(providerPane)}`);
      assert.ok(providerPane.some((line) => line.startsWith("> Path")), `no Path field at ${where}`);
    }
  }
});

test("the Provider line is drawn between Host and Workspace and costs the pane one row", () => {
  for (const [cols, rows] of [[87, 20], [84, 23]] as const) {
    const plain = trimmed(makeHarness({}).pane(cols, rows));
    const provider = trimmed(makeHarness({ targets: TARGETS }).pane(cols, rows));
    const rule = `${" ".repeat(17)}${"─".repeat(cols - 17)}`;

    // The intended visual order: header, blank, Host, Provider, Workspace, blank,
    // and the bordered Path field with its label padded to the value column.
    assert.deepEqual(provider.slice(0, 9), [
      " New session",
      "",
      choiceRow("Host", "Local"),
      choiceRow("Provider", "Pi"),
      choiceRow("Workspace", "Use existing directory"),
      "",
      rule,
      "> Path",
      rule,
    ], JSON.stringify(provider.slice(0, 9)));
    assert.equal(plain[3], choiceRow("Workspace", "Use existing directory"), JSON.stringify(plain.slice(0, 8)));

    // Every row above the Provider line stays put, the Workspace selector and the
    // field block shift down by exactly one row, and the pane keeps its exact
    // height with the hint footer on the last row.
    assert.equal(provider.length, plain.length);
    assert.deepEqual(provider.slice(0, 3), plain.slice(0, 3));
    for (let index = 3; index <= 8; index += 1) {
      assert.equal(provider[index + 1], plain[index],
        `row ${index} moved: ${JSON.stringify({ plain: plain[index], provider: provider[index + 1] })}`);
    }
    assert.equal(provider[9], `${" ".repeat(17)}[ Create session ]`);
    for (let index = 10; index < plain.length - 1; index += 1) assert.equal(provider[index], "", `row ${index}`);
    assert.equal(provider.at(-1), " Tab complete · Shift+Tab previous · Enter next · Esc cancel");
    assert.equal(provider.at(-1), plain.at(-1));
  }
});

// ---------------------------------------------------------------------------
// Pending and error statuses keep their own row.
// ---------------------------------------------------------------------------

test("a pending create keeps its Starting row beside the drawn Provider line", () => {
  const harness = makeHarness({ targets: TARGETS });
  harness.send("/workspace");
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const pane = trimmed(harness.pane(MAIN_PANE_COLS, MAIN_PANE_ROWS));
  const providerRow = pane.indexOf(choiceRow("Provider", "Pi"));
  const startingRow = pane.findIndex((line) => line.includes("Starting (request 1)"));
  assert.ok(providerRow >= 0, JSON.stringify(pane));
  assert.ok(startingRow >= 0, `a pending create lost its status row: ${JSON.stringify(pane)}`);
  assert.notEqual(startingRow, providerRow);
  assert.equal(pane.length, MAIN_PANE_ROWS);
  assert.ok(pane.at(-1)!.includes("Enter create"), "the hint footer stayed on the last row");
});

test("a create error keeps its notice row beside the drawn Provider line", () => {
  const harness = makeHarness({ targets: TARGETS });
  harness.send("/workspace");
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const create = harness.actions.find((action) => action.type === "create");
  assert.ok(create?.type === "create");
  harness.controller.failCreate(create.requestId, "workspace could not be opened");
  const pane = trimmed(harness.pane(MAIN_PANE_COLS, MAIN_PANE_ROWS));
  assert.ok(pane.some((line) => line.includes("! workspace could not be opened")),
    `the create error disappeared: ${JSON.stringify(pane)}`);
  assert.ok(pane.includes(choiceRow("Provider", "Pi")),
    `the Provider line disappeared behind an error: ${JSON.stringify(pane)}`);
  assert.equal(pane.length, MAIN_PANE_ROWS);
});

// The smallest New form: header, Host, a three-row Path field, Create session,
// one status row, and the one-row footer. A status leaves no spare row for optional selectors.
const TIGHT_ROWS = 8;

test("a pane with no spare row draws no Provider row and never displaces the status or footer", () => {
  const harness = makeHarness({ targets: TARGETS });
  harness.send("/workspace");
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const pending = trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS));
  assert.equal(pending.some((line) => line.includes("Provider")), false,
    `a provider row was drawn into a full pane: ${JSON.stringify(pending)}`);
  assert.ok(pending.some((line) => line.includes("Starting (request 1)")),
    `the pending status was displaced: ${JSON.stringify(pending)}`);
  assert.equal(pending.length, TIGHT_ROWS);
  assert.ok(pending.at(-1)!.includes("Enter create"), "the hint footer stayed on the last row");

  // The same pane with a real error status instead of a pending one.
  harness.controller.failCreate(1, "workspace could not be opened");
  const errored = trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS));
  assert.ok(errored.some((line) => line.includes("! workspace could not be opened")),
    `the create error disappeared: ${JSON.stringify(errored)}`);
  assert.equal(errored.some((line) => line.includes("Provider") || line.includes("Workspace")), false,
    `an optional selector was drawn behind the error: ${JSON.stringify(errored)}`);
  assert.equal(errored.length, TIGHT_ROWS);
  assert.ok(errored.at(-1)!.includes("Enter create"), "the hint footer stayed on the last row");
  assert.ok(errored.some((line) => line.startsWith("  Path           /workspace")), JSON.stringify(errored));
  assert.ok(errored.includes(`${">".padEnd(17)}[ Create session ]`), "a failed create keeps the button ready to retry");

  // The focus ring still works and stops only on drawn controls.
  harness.send(SHIFT_TAB); // Path
  harness.send(SHIFT_TAB);
  const onHost = trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS));
  assert.ok(onHost.includes(choiceRow("Host", "Local", true)),
    `the Host line stopped being reachable: ${JSON.stringify(onHost)}`);
  harness.send(SHIFT_TAB); // Create session
  harness.send(SHIFT_TAB);
  const afterRing = trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS));
  assert.equal(afterRing.some((line) => line.startsWith("> ") && !line.startsWith("> Path")), false,
    `an undrawn selector took the focus ring: ${JSON.stringify(afterRing)}`);

  // Arrows cannot change an invisible provider, and typing plus Enter still
  // reach the Path editor as an ordinary Pi create.
  harness.send(DOWN);
  harness.send(DOWN);
  harness.send("/x");
  const typed = trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS));
  assert.ok(typed.some((line) => line.startsWith("> Path           /workspace/x")),
    `typed input never reached the Path editor: ${JSON.stringify(typed)}`);

  // While the form is idle (no pending create), the drawn-geometry pointer rule
  // refuses every row of a frame that drew no Provider line, label or value.
  const presentation = harness.controller.captureMousePresentation();
  for (let row = 0; row < TIGHT_ROWS; row += 1) {
    for (const column of [2, 20]) {
      assert.equal(presentation.activateFormProviderAt?.(column, row, MAIN_PANE_COLS, TIGHT_ROWS), false,
        `an undrawn Provider accepted a press at ${column},${row}`);
    }
  }
  assert.equal(trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS)).some((line) => line.startsWith("> ")
    && !line.startsWith("> Path")), false, "a refused press moved no focus");

  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.actions.filter((action) => action.type === "create").at(-1),
    { type: "create", requestId: 2, workspace: "/workspace/x" },
    "a suppressed provider stayed Pi and the Path still submitted");
});

test("losing the Provider row while it holds focus hands keyboard ownership back to the workspace", () => {
  const harness = makeHarness({ targets: TARGETS });
  harness.send("/workspace");
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  harness.controller.failCreate(1, "workspace could not be opened");
  harness.send(SHIFT_TAB); // from Create session back to Path

  // One row taller than the tightest pane spares exactly the Provider line (the
  // Workspace selector needs a second spare row), so one Shift+Tab from Path
  // reaches it (Main renders between keystrokes).
  const wide = trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS + 1));
  assert.ok(wide.includes(choiceRow("Provider", "Pi")), JSON.stringify(wide));
  assert.equal(wide.some((line) => line.includes("Workspace")), false, JSON.stringify(wide));
  harness.send(SHIFT_TAB);
  const focused = trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS + 1));
  assert.ok(focused.includes(choiceRow("Provider", "Pi", true)),
    `the drawn Provider line never took the focus ring: ${JSON.stringify(focused)}`);
  const providerRow = focused.indexOf(choiceRow("Provider", "Pi", true));
  // Positive control while idle: the drawn row's label accepts a press (it only
  // focuses, so the selection is unchanged).
  assert.equal(harness.controller.captureMousePresentation()
    .activateFormProviderAt?.(2, providerRow, MAIN_PANE_COLS, TIGHT_ROWS + 1), true);

  // One row shorter and the Provider line no longer fits: it disappears, and so
  // must the keyboard ownership it held.
  const narrow = trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS));
  assert.equal(narrow.some((line) => line.includes("Provider")), false,
    `a provider row survived the shorter pane: ${JSON.stringify(narrow)}`);
  assert.ok(narrow.some((line) => line.includes("! workspace could not be opened")),
    `the error status disappeared in the shorter pane: ${JSON.stringify(narrow)}`);
  assert.ok(narrow.some((line) => line.startsWith("> Path")), JSON.stringify(narrow));
  assert.equal(narrow.length, TIGHT_ROWS);

  // Still idle: the shorter frame refuses a press where the taller frame drew
  // the Provider line, on its label and on its value.
  const presentation = harness.controller.captureMousePresentation();
  for (const column of [2, 20]) {
    assert.equal(presentation.activateFormProviderAt?.(column, providerRow, MAIN_PANE_COLS, TIGHT_ROWS), false,
      `the lost Provider row accepted a press at column ${column}`);
  }
  assert.ok(trimmed(harness.pane(MAIN_PANE_COLS, TIGHT_ROWS)).some((line) => line.startsWith("> Path")),
    "a refused press returned no focus to the lost row");

  // Arrows and Enter belong to the Path editor again, and the provider choice
  // is untouched: one ordinary Pi create, no backend fields.
  harness.send(DOWN);
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  assert.deepEqual(harness.actions.filter((action) => action.type === "create").at(-1),
    { type: "create", requestId: 2, workspace: "/workspace" },
    "a released invisible provider kept no keyboard ownership");
});

// ---------------------------------------------------------------------------
// The default Pi New form still submits through the real native field.
// ---------------------------------------------------------------------------

test("the real native field keeps default Path focus, typing, and single-Enter create with a Provider line", () => {
  const actions: SidebarAction[] = [];
  const budgets: string[] = [];
  const controller = new SidebarController({
    workspaceBasePath: "/pi-review-gate-test-missing-workspace",
    initialVisible: false,
    nativeCliTargets: TARGETS,
    createTextField: (fieldOptions: SidebarFieldFactoryOptions): SidebarFieldFactoryResult => {
      const field = createSessionHostTextField({
        kind: "path",
        workspaceBasePath: "/pi-review-gate-test-missing-workspace",
        initialText: fieldOptions.initialText,
        onInvalidate: fieldOptions.onInvalidate,
        onSubmit: fieldOptions.onSubmit,
        onCancel: fieldOptions.onCancel,
        onReject: fieldOptions.onReject,
      });
      const original = field.render.bind(field);
      field.render = (cols: number, rows: number) => {
        budgets.push(`${cols}x${rows}`);
        return original(cols, rows);
      };
      return { field };
    },
    onAction: (action: SidebarAction) => actions.push(action),
  });
  controller.updateItems([makeItem("a")]);
  controller.handleInput(ALT_LEFT);
  void controller.render(40, 20);
  controller.handleInput(ENTER); // open the ordinary New form
  assert.equal(controller.focus, "form");

  const opened = controller.render(MAIN_PANE_COLS, MAIN_PANE_ROWS);
  const openedText = trimmed(checkPane(opened.lines, MAIN_PANE_COLS));
  const pathRow = openedText.indexOf("> Path");
  assert.ok(pathRow >= 0, JSON.stringify(openedText));
  assert.ok(openedText.includes(choiceRow("Provider", "Pi")), JSON.stringify(openedText));
  // The Path editor — not a selector — owns the form and its caret.
  assert.deepEqual(opened.cursor, { column: 17, row: pathRow });
  assert.equal(openedText.some((line) => line.startsWith("> ") && line !== "> Path"), false);

  controller.handleInput("/workspace");
  controller.handleInput(ENTER); // move to Create session
  controller.handleInput(ENTER);
  assert.deepEqual(actions.filter((action) => action.type === "create"),
    [{ type: "create", requestId: 1, workspace: "/workspace" }],
    "the default Pi submission is byte-for-byte the existing local create action");
  // The real pinned Editor was rendered beside the fixed label column.
  assert.equal(fieldWidth(budgets.at(-1)), MAIN_PANE_COLS - 17,
    `the real native field got a different width: ${JSON.stringify(budgets)}`);
});

test("the drawn Provider line still selects an explicit native target", () => {
  const harness = makeHarness({ targets: TARGETS });
  harness.send("/workspace");
  // From Path, Shift+Tab follows the drawn order upward: Workspace, then Provider.
  // Main renders between keystrokes; the focus ring only reaches drawn controls.
  harness.send(SHIFT_TAB);
  assert.ok(trimmed(harness.pane(MAIN_PANE_COLS, MAIN_PANE_ROWS))
    .includes(choiceRow("Workspace", "Use existing directory", true)));
  harness.send(SHIFT_TAB);
  const focused = trimmed(harness.pane(MAIN_PANE_COLS, MAIN_PANE_ROWS));
  assert.ok(focused.includes(choiceRow("Provider", "Pi", true)), JSON.stringify(focused));
  harness.send(DOWN); // one deliberate cycle to the first offered target; focus stays
  const chosen = trimmed(harness.pane(MAIN_PANE_COLS, MAIN_PANE_ROWS));
  assert.ok(chosen.includes(choiceRow("Provider", "Claude Code (default)", true)), JSON.stringify(chosen));
  harness.send(TAB); // forward to the Workspace selector drawn below
  const onWorkspace = trimmed(harness.pane(MAIN_PANE_COLS, MAIN_PANE_ROWS));
  assert.ok(onWorkspace.includes(choiceRow("Workspace", "Use existing directory", true)), JSON.stringify(onWorkspace));
  harness.send(ESCAPE); // a selector's Escape returns to Path, which still submits
  assert.ok(trimmed(harness.pane(MAIN_PANE_COLS, MAIN_PANE_ROWS)).some((line) => line.startsWith("> Path")));
  harness.send(ENTER); // move to Create session
  harness.send(ENTER);
  const create = harness.actions.find((action) => action.type === "create");
  assert.ok(create?.type === "create");
  assert.deepEqual(create, {
    type: "create", requestId: 1, workspace: "/workspace", backend: "claude", nativeCliTarget: "claude",
  });
});
