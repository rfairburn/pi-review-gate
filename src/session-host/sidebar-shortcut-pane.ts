/**
 * The Host shortcuts pane of the session-host sidebar: its draft of the two
 * stored chords, which one is being edited, the draft's validation, and its
 * drawing.
 *
 * The sidebar stays the host. It owns the configured and active bindings, the
 * `--sidebar-key` override, the form slot and its one native field, focus, the
 * warning and error text, the outstanding save, and how a save settles. The pane
 * draws from that through {@link ShortcutPaneHost} and imports nothing from the
 * sidebar, performs no I/O, and never requests or applies a save.
 */
import { visibleWidth } from "pi-session-host-tui";

import type { SessionHostFieldRender, SessionHostTextField } from "./field-editor";
import {
  assertHostShortcutsDistinct,
  DEFAULT_HOST_SHORTCUTS,
  normalizeHostShortcutBindings,
  type HostShortcutBindings,
} from "./host-shortcuts";
import { blankLines, labeledFieldRows, wrapHintLines, wrapRow } from "./sidebar-pane-support";
import type { SidebarThemeRole } from "./sidebar-theme";

/** The editor's fields in drawn and Tab order. */
const SHORTCUT_FIELDS: readonly { readonly key: keyof HostShortcutBindings; readonly label: string }[] = [
  { key: "toggle", label: "Toggle (stored)" },
  { key: "returnToMain", label: "Return to Main" },
];

/** What the pane draws from the sidebar that hosts it. Values are read live, never copied. */
export interface ShortcutPaneHost {
  /** The form slot's one native field, holding the active chord. */
  field(): SessionHostTextField | undefined;
  /** Retain the drawn field as a caret target. */
  captureField(
    field: SessionHostTextField,
    frame: SessionHostFieldRender,
    prefix: string,
    prefixWidth: number,
    top: number,
    drawnRows: number,
    cols: number,
    rows: number,
  ): void;
  hints(): { readonly submit: string; readonly cancel: string };
  /** Display name of the active `--sidebar-key` toggle, when one overrides the stored chord. */
  legacyToggleLabel(): string | undefined;
  /** Bounded warning and error text in drawn order; hidden while a save is outstanding. */
  errors(): readonly string[];
  saving(): boolean;
  paint(role: SidebarThemeRole): string;
  renderTooSmall(cols: number, rows: number): { lines: string[] };
}

export class ShortcutPane {
  private draft: Record<keyof HostShortcutBindings, string> = { ...DEFAULT_HOST_SHORTCUTS };
  private fieldIndex: 0 | 1 = 0;

  constructor(private readonly host: ShortcutPaneHost) {}

  /** Start a draft from these bindings, on the first field. */
  load(bindings: HostShortcutBindings): void {
    this.draft = { ...bindings };
    this.fieldIndex = 0;
  }

  /** Identity of the chord the native field currently edits. */
  get fieldSlot(): string {
    return `shortcut:${this.fieldIndex}`;
  }

  /** The active chord's draft: the text its native field opens with. */
  get activeValue(): string {
    return this.draft[this.activeKey];
  }

  /** Keep the native field's text in the draft; without a field the draft stands. */
  storeActive(value: string | undefined): void {
    if (value !== undefined) this.draft[this.activeKey] = value;
  }

  switchField(): void {
    this.fieldIndex = this.fieldIndex === 0 ? 1 : 0;
  }

  /**
   * The draft as canonical bindings. Throws when either chord is unusable, when
   * the two overlap, or when Return overlaps the toggle that overrides the
   * stored one.
   */
  validate(toggleOverride: string | undefined): HostShortcutBindings {
    const bindings = normalizeHostShortcutBindings(this.draft);
    assertHostShortcutsDistinct(toggleOverride ?? bindings.toggle, bindings.returnToMain);
    return bindings;
  }

  private get activeKey(): keyof HostShortcutBindings {
    return this.fieldIndex === 0 ? "toggle" : "returnToMain";
  }

  /** Both chords with one live editor; Tab moves it, and the other row shows its draft. */
  render(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    const header = " Host shortcuts ";
    const legacyToggleLabel = this.host.legacyToggleLabel();
    const errors = this.host.errors();
    const saving = this.host.saving();
    const field = this.host.field();
    const hints = this.host.hints();
    const footerLines = wrapHintLines([
      `${hints.submit} Save`,
      `${hints.cancel} Cancel`,
      "tab switch field",
    ], cols);
    const contextLines = wrapHintLines([
      "Separate from native Pi keybindings; terminal/OS delivery may vary.",
      ...(legacyToggleLabel === undefined
        ? []
        : [`Legacy --sidebar-key override active: ${legacyToggleLabel}`]),
    ], cols);
    const errorLines = saving || errors.length === 0 ? [] : wrapHintLines(errors.map((error) => `! ${error}`), cols);
    if (!field || footerLines === undefined || contextLines === undefined || errorLines === undefined
      || visibleWidth(header) > cols) return this.host.renderTooSmall(cols, rows);

    // The active field's rows are filled in once the other leaves it a budget.
    const fieldRows: string[][] = [];
    for (const [index, { key, label }] of SHORTCUT_FIELDS.entries()) {
      if (index === this.fieldIndex) {
        fieldRows.push([]);
        continue;
      }
      const prefix = `  ${label}: `;
      const prefixWidth = Math.min(visibleWidth(prefix), cols - 1);
      const valueLines = wrapHintLines([this.draft[key]], Math.max(1, cols - prefixWidth));
      if (valueLines === undefined) return this.host.renderTooSmall(cols, rows);
      fieldRows.push(valueLines.map((line, row) =>
        wrapRow(`${row === 0 ? prefix : " ".repeat(prefixWidth)}${line}`, cols)));
    }

    const fixedRows = 1 + contextLines.length + fieldRows.flat().length + 1 + 1 + errorLines.length + footerLines.length;
    const activeRows = rows - fixedRows;
    if (activeRows < 1) return this.host.renderTooSmall(cols, rows);
    const activePrefix = `> ${SHORTCUT_FIELDS[this.fieldIndex].label}: `;
    const activePrefixWidth = Math.min(visibleWidth(activePrefix), cols - 1);
    const fieldWidth = Math.max(1, cols - activePrefixWidth);
    const fieldFrame = field.render(fieldWidth, activeRows);
    if (!fieldFrame.cursor.visible || fieldFrame.lines.length === 0) return this.host.renderTooSmall(cols, rows);

    // The active editor's label sits beside its editable body row, exactly like
    // the inactive sibling row, whose label sits beside its value text.
    const activeRowsToDraw = labeledFieldRows(
      fieldFrame,
      Math.min(activeRows, fieldFrame.lines.length),
      activePrefix,
      activePrefixWidth,
      cols,
    );
    if (activeRowsToDraw === undefined) return this.host.renderTooSmall(cols, rows);
    const fieldRow = 1 + contextLines.length + fieldRows.slice(0, this.fieldIndex).flat().length;
    fieldRows[this.fieldIndex] = activeRowsToDraw;
    const lines = [wrapRow(header, cols, this.host.paint("header"))];
    for (const contextLine of contextLines) lines.push(wrapRow(contextLine, cols, this.host.paint("secondary")));
    lines.push(...fieldRows.flat());
    this.host.captureField(
      field,
      fieldFrame,
      activePrefix,
      activePrefixWidth,
      fieldRow,
      activeRowsToDraw.length,
      cols,
      rows,
    );
    const status = saving ? " Saving host shortcuts... " : errorLines[0] ?? "";
    lines.push(wrapRow(status, cols,
      saving ? this.host.paint("secondary") : errorLines.length > 0 ? this.host.paint("error") : undefined));
    for (const errorLine of errorLines.slice(1)) lines.push(wrapRow(errorLine, cols, this.host.paint("error")));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const footerLine of footerLines) lines.push(wrapRow(footerLine, cols, this.host.paint("hint")));
    return {
      lines,
      cursor: {
        column: Math.min(activePrefixWidth + fieldFrame.cursor.column, cols - 1),
        row: fieldRow + fieldFrame.cursor.row,
      },
    };
  }
}
