/**
 * The Logging pane of the session-host sidebar: its one draft and focus state,
 * its menu, level submenu and numeric rows, their keys and pointer targets, and
 * its save request.
 *
 * The sidebar stays the host. It owns the saved settings, the form slot and its
 * one native field, the shared key bindings, the paste and held-key fences, the
 * error line, request numbering, and every way out of the pane. The pane reaches
 * all of that through {@link LoggingPaneHost} and imports nothing from the
 * sidebar, performs no I/O, and never writes settings itself.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, parseKey, visibleWidth, type KeyId } from "pi-session-host-tui";

import { hostCaretEvent, routeNativeTextFieldMouse, type NativeTextFieldRegion } from "../text-field-mouse";
import { LOGGING_LEVELS, validateLogging, type LoggingSettings } from "./application-settings";
import type { SessionHostFieldRender, SessionHostTextField } from "./field-editor";
import {
  blankLines,
  labeledFieldRows,
  matchesShiftTab,
  sameSettingsPaneRow,
  validHitGeometry,
  wrapHintLines,
  wrapRow,
  type DisplayedSettingsRow,
  type SettingsPaneRow,
} from "./sidebar-pane-support";
import type { SidebarThemeRole } from "./sidebar-theme";

/** The Logging editor's fields in drawn order. */
const LOGGING_FIELDS: readonly { readonly key: keyof LoggingSettings; readonly label: string }[] = [
  { key: "level", label: "Level" },
  { key: "fileMiB", label: "MiB per file" },
  { key: "files", label: "Files" },
];

const LOGGING_MENU_ROWS = ["level", "fileMiB", "files", "save", "cancel"] as const;
type LoggingRowKey = (typeof LOGGING_MENU_ROWS)[number];
type LoggingNumericRow = "fileMiB" | "files";

/**
 * The one Logging focus state. A menu row is highlighted without editing, a
 * numeric field owns the native editor, and the level submenu owns a temporary
 * choice. The committed draft remains exclusively in the pane's draft.
 */
type LoggingUiState =
  | { readonly kind: "menu"; readonly row: LoggingRowKey }
  | { readonly kind: "field"; readonly row: LoggingNumericRow }
  | { readonly kind: "level"; readonly selected: LoggingSettings["level"] };

/** One fully drawn numeric Logging value row. Coordinates are pane-local cells. */
interface LoggingRowTarget {
  readonly key: LoggingNumericRow;
  readonly valueStart: number;
  readonly valueEnd: number;
  /** Zero-based value line, used when an inactive numeric value wraps. */
  readonly valueLine: number;
}

interface DisplayedLoggingRow extends LoggingRowTarget {
  readonly paneRow: number;
}

/**
 * The exact Logging or Logging-level frame and its draw-derived pointer
 * targets. `state` and `signature` are authorization evidence only;
 * the pane's draft remains the sole mutable representation of the values.
 */
export interface DisplayedLoggingPane {
  readonly cols: number;
  readonly rows: number;
  readonly signature: string;
  readonly rowsSignature: string;
  readonly state: string;
  readonly mode: "menu" | "level";
  readonly selectedKey: string | undefined;
  readonly entries: readonly DisplayedSettingsRow[];
  readonly controls: readonly DisplayedLoggingRow[];
}

type KeyMatcher = (data: string) => boolean;

/** What the pane borrows from the sidebar that hosts it. Values are read live, never copied. */
export interface LoggingPaneHost {
  /** The form slot currently holds this pane. */
  isOpen(): boolean;
  /** The pane is open, visible, and holds the form focus. */
  ownsInput(): boolean;

  /** The form slot's one native field, present only while a numeric row is edited. */
  field(): SessionHostTextField | undefined;
  /** Changes whenever the slot's field is replaced or disposed. */
  fieldGeneration(): number;
  /** Replace the slot's field; it brings its own effective key bindings and hints. */
  openField(initialText: string): void;
  disposeField(): void;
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

  /** Resolve the shared Cancel and Submit bindings while no field is open. */
  useMenuKeybindings(): void;
  /** The matcher in force now; a held-key claim must keep this exact one. */
  cancelMatcher(): KeyMatcher;
  submitMatcher(): KeyMatcher;
  hints(): { readonly submit: string; readonly cancel: string };

  unblockLoneEscape(data: string): void;
  routeBracketedPaste(data: string): boolean;
  pasteInProgress(): boolean;
  pasteState(): readonly [active: boolean, carry: string];
  /** Held-key claims, the sidebar toggle, and the return chord. True when one consumed the input. */
  consumeReservedInput(data: string): boolean;
  claimHeldAction(matches: KeyMatcher): void;
  /** Leave one level: the level submenu, or else the pane. */
  escape(): void;

  error(): string | undefined;
  /** The host sanitizes and bounds the message. */
  setError(message: string | undefined): void;
  nextRequestId(): number;
  emitSave(requestId: number, logging: LoggingSettings): void;

  invalidate(): void;
  paint(role: SidebarThemeRole): string;
  renderTooSmall(cols: number, rows: number): { lines: string[] };
}

export class LoggingPane {
  private draft: Record<keyof LoggingSettings, string> = { level: "", fileMiB: "", files: "" };
  /** The sole Logging focus state; values live only in the draft. */
  private state: LoggingUiState = { kind: "menu", row: "level" };
  /** Draw-derived pointer targets; never a second settings draft. */
  private display: DisplayedLoggingPane | undefined;
  /**
   * The one write Main has not answered yet. It outlives a cancelled editor, so
   * a save that still succeeds is what the next open shows.
   */
  private pendingSave: { readonly requestId: number } | undefined;
  /** Why the stored logging settings need correcting; kept until a save succeeds. */
  private warning: string | undefined;

  constructor(
    private readonly host: LoggingPaneHost,
    private readonly overrides: Partial<LoggingSettings>,
  ) {}

  /** Start a fresh draft from the saved settings. The host has already given the pane its form slot. */
  open(saved: LoggingSettings): void {
    this.draft = { level: saved.level, fileMiB: String(saved.fileMiB), files: String(saved.files) };
    this.state = { kind: "menu", row: "level" };
    this.host.useMenuKeybindings();
    this.host.invalidate();
  }

  /** The host closed the pane. An outstanding save and the startup warning remain. */
  close(): void {
    this.state = { kind: "menu", row: "level" };
    this.display = undefined;
  }

  /** `warning` is already sanitized by the host. */
  setWarning(warning: string): void {
    this.warning = warning;
  }

  /** The last complete frame, for the host's written-frame pointer authorization. */
  get displayed(): DisplayedLoggingPane | undefined {
    return this.display;
  }

  forgetDisplay(): void {
    this.display = undefined;
  }

  get savePending(): boolean {
    return this.pendingSave !== undefined;
  }

  get levelMenuOpen(): boolean {
    return this.state.kind === "level";
  }

  /** Which row a drawn native field belongs to. */
  get fieldSlot(): string {
    return `logging:${this.state.kind === "level" ? "level" : this.state.row}`;
  }

  /** Logging is a pair of host-owned menus with optional native numeric editing. */
  handleInput(data: string): void {
    const state = this.state;
    const editing = state.kind === "field";
    const pending = this.pendingSave !== undefined;
    if (!editing) this.host.unblockLoneEscape(data);
    if (this.host.routeBracketedPaste(data)) {
      if (editing && !pending) this.host.field()?.handleInput(data);
      return;
    }
    if (this.host.consumeReservedInput(data)) return;
    if (isKeyRelease(data)) return;
    const matchesCancel = this.host.cancelMatcher();
    const matchesSubmit = this.host.submitMatcher();
    if (pending) {
      if (matchesCancel(data) && !isKeyRepeat(data)) {
        this.host.claimHeldAction(matchesCancel);
        this.host.escape();
      }
      return;
    }
    if (isKeyRepeat(data) && (matchesCancel(data) || matchesSubmit(data))) return;
    if (matchesCancel(data)) {
      this.host.claimHeldAction(matchesCancel);
      this.host.escape();
      return;
    }
    if (matchesSubmit(data)) {
      if (isKeyRepeat(data)) return;
      this.host.claimHeldAction(matchesSubmit);
      if (state.kind === "field") {
        this.submit(parseKey(data) as KeyId | undefined);
      } else {
        this.activateRow();
      }
      this.host.invalidate();
      return;
    }
    if (state.kind === "level") {
      if (matchesKey(data, "up")) {
        this.moveLevelSelection(-1);
        return;
      }
      if (matchesKey(data, "down")) {
        this.moveLevelSelection(1);
        return;
      }
      return;
    }
    if (matchesKey(data, "tab") || matchesShiftTab(data)) {
      if (!isKeyRepeat(data)) this.switchField(matchesShiftTab(data) ? -1 : 1);
      return;
    }
    if (matchesKey(data, "up")) {
      this.moveSelection(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.moveSelection(1);
      return;
    }
    if (state.kind === "field") this.host.field()?.handleInput(data);
    // A menu has no text target; every other chunk is consumed here.
  }

  private createField(): void {
    const state = this.state;
    if (state.kind !== "field") {
      this.host.useMenuKeybindings();
      return;
    }
    // The field factory supplies the numeric editor's effective chords and hints.
    this.host.openField(this.draft[state.row]);
  }

  private keepField(): void {
    const state = this.state;
    const field = this.host.field();
    if (state.kind === "field" && field !== undefined) this.draft[state.row] = field.getValue();
  }

  private focusField(row: LoggingNumericRow): void {
    if (this.pendingSave !== undefined) return;
    if (this.state.kind === "field" && this.state.row === row && this.host.field() !== undefined) return;
    this.keepField();
    this.state = { kind: "field", row };
    this.host.setError(undefined);
    this.createField();
    this.host.invalidate();
  }

  private selectMenuRow(row: LoggingRowKey): void {
    if (this.pendingSave !== undefined) return;
    this.keepField();
    if (this.host.field() !== undefined) this.host.disposeField();
    this.state = { kind: "menu", row };
    this.display = undefined;
    this.host.setError(undefined);
    this.host.useMenuKeybindings();
    this.host.invalidate();
  }

  private moveSelection(direction: -1 | 1): void {
    const state = this.state;
    if (this.pendingSave !== undefined || state.kind === "level") return;
    const current = LOGGING_MENU_ROWS.indexOf(state.row);
    const next = (current + direction + LOGGING_MENU_ROWS.length) % LOGGING_MENU_ROWS.length;
    const row = LOGGING_MENU_ROWS[next];
    if (row !== undefined) this.selectMenuRow(row);
  }

  private switchField(direction: -1 | 1 = 1): void {
    const state = this.state;
    if (this.pendingSave !== undefined || state.kind === "level") return;
    const current = LOGGING_MENU_ROWS.indexOf(state.row);
    const next = (current + direction + LOGGING_MENU_ROWS.length) % LOGGING_MENU_ROWS.length;
    const row = LOGGING_MENU_ROWS[next];
    if (row === undefined) return;
    if (row === "fileMiB" || row === "files") this.focusField(row);
    else this.selectMenuRow(row);
  }

  private openLevelMenu(): void {
    if (this.pendingSave !== undefined) return;
    this.keepField();
    if (this.host.field() !== undefined) this.host.disposeField();
    const draft = this.draft.level as LoggingSettings["level"];
    const selected = (LOGGING_LEVELS as readonly string[]).includes(draft) ? draft : LOGGING_LEVELS[0];
    if (selected === undefined) return;
    this.state = { kind: "level", selected };
    this.display = undefined;
    this.host.setError(undefined);
    this.host.useMenuKeybindings();
    this.host.invalidate();
  }

  closeLevelMenu(): void {
    if (this.state.kind !== "level") return;
    // The Escape that closed the submenu was a key, not a split paste opener.
    this.host.unblockLoneEscape("\x1b");
    this.state = { kind: "menu", row: "level" };
    this.display = undefined;
    this.host.setError(undefined);
    this.host.useMenuKeybindings();
    this.host.invalidate();
  }

  private moveLevelSelection(direction: -1 | 1): void {
    const state = this.state;
    if (this.pendingSave !== undefined || state.kind !== "level") return;
    const current = LOGGING_LEVELS.indexOf(state.selected);
    const next = current < 0
      ? direction > 0 ? 0 : LOGGING_LEVELS.length - 1
      : (current + direction + LOGGING_LEVELS.length) % LOGGING_LEVELS.length;
    const selected = LOGGING_LEVELS[next];
    if (selected === undefined) return;
    this.state = { kind: "level", selected };
    this.display = undefined;
    this.host.setError(undefined);
    this.host.invalidate();
  }

  private chooseLevel(level: LoggingSettings["level"]): void {
    if (this.pendingSave !== undefined || this.state.kind !== "level"
      || !(LOGGING_LEVELS as readonly string[]).includes(level)) return;
    this.draft.level = level;
    this.closeLevelMenu();
  }

  /** Live identity of the focus, values, and native frame behind a Logging frame. */
  private stateIdentity(): string {
    const state = this.state;
    const values = LOGGING_FIELDS.map(({ key }) => [key, this.rowValue(key)]);
    return JSON.stringify([
      this.host.fieldGeneration(), state, values,
      this.host.field()?.mouseFrameKey() ?? null,
      this.pendingSave?.requestId ?? null,
      this.host.error() ?? null, this.warning ?? null,
      ...this.host.pasteState(),
    ]);
  }

  private rowValue(key: keyof LoggingSettings): string {
    const state = this.state;
    const field = this.host.field();
    return state.kind === "field" && state.row === key && field !== undefined ? field.getValue() : this.draft[key];
  }

  private menuRows(): SettingsPaneRow[] {
    const rows: SettingsPaneRow[] = LOGGING_FIELDS.map(({ key, label }) => ({
      key, text: `${label}: ${this.rowValue(key)}`,
    }));
    rows.push({ key: "save", text: "Save" }, { key: "cancel", text: "Cancel" });
    return rows;
  }

  private levelRows(): SettingsPaneRow[] {
    return LOGGING_LEVELS.map((level) => ({
      key: `level:${level}`,
      text: level,
      current: level === this.draft.level,
    }));
  }

  private currentRows(): SettingsPaneRow[] {
    return this.state.kind === "level" ? this.levelRows() : this.menuRows();
  }

  private rowsSignature(rows: readonly SettingsPaneRow[]): string {
    return JSON.stringify(rows.map((row) => [row.key, row.text, row.current === true]));
  }

  /** The current row only when the complete drawn frame still names it. */
  private drawnRow(key: string): SettingsPaneRow | undefined {
    const shown = this.display;
    const state = this.state;
    const mode = state.kind === "level" ? "level" : "menu";
    if (shown === undefined || shown.mode !== mode || !this.host.ownsInput()) return undefined;
    const rows = this.currentRows();
    if (shown.rowsSignature !== this.rowsSignature(rows)) return undefined;
    const drawn = shown.entries.find((entry) => entry.row.key === key);
    const current = rows.find((row) => row.key === key);
    if (drawn === undefined || current === undefined || !sameSettingsPaneRow(current, drawn.row)) return undefined;
    return current;
  }

  private selectedRow(): SettingsPaneRow | undefined {
    const state = this.state;
    const key = state.kind === "level" ? `level:${state.selected}` : state.row;
    const shown = this.display;
    if (shown === undefined || shown.selectedKey !== key) return undefined;
    return this.drawnRow(key);
  }

  /** Activate one row already proven against the current complete Logging frame. */
  private activateRow(row?: SettingsPaneRow): void {
    const current = row ?? this.selectedRow();
    if (current === undefined || this.pendingSave !== undefined) return;
    if (current.key === "level") {
      this.openLevelMenu();
      return;
    }
    if (current.key === "fileMiB" || current.key === "files") {
      this.focusField(current.key);
      return;
    }
    if (current.key === "save") {
      this.submit();
      return;
    }
    if (current.key === "cancel") {
      this.host.escape();
      return;
    }
    if (this.state.kind === "level" && current.key.startsWith("level:")) {
      const level = current.key.slice("level:".length);
      if ((LOGGING_LEVELS as readonly string[]).includes(level)) {
        this.chooseLevel(level as LoggingSettings["level"]);
      }
    }
  }

  /** Activate only rows and numeric values drawn by the captured, current frame. */
  activateAt(
    shown: DisplayedLoggingPane | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    const state = this.state;
    const mode = state.kind === "level" ? "level" : "menu";
    if (shown === undefined || shown.mode !== mode || !this.host.ownsInput()
      || !validHitGeometry(column, row, cols, rows)
      || shown.cols !== cols || shown.rows !== rows) return false;
    const live = this.display;
    if (live === undefined || live.signature !== shown.signature || live.rowsSignature !== shown.rowsSignature
      || live.state !== shown.state || shown.state !== this.stateIdentity()
      || this.host.pasteInProgress()) return false;
    const clicked = shown.entries.find((candidate) => candidate.paneRow === row);
    const control = shown.controls.find((candidate) => candidate.paneRow === row);
    const key = clicked?.row.key ?? control?.key;
    if (key === undefined) return false;
    const current = this.drawnRow(key);
    if (current === undefined || (clicked !== undefined && !sameSettingsPaneRow(current, clicked.row))) return false;

    if (this.pendingSave !== undefined) {
      // Cancel remains available while a write is outstanding; every other
      // pointer action is refused until Main settles that exact request.
      if (mode === "menu" && clicked !== undefined && current.key === "cancel") {
        this.host.escape();
        return true;
      }
      return false;
    }
    if (mode === "level") {
      if (clicked === undefined || !current.key.startsWith("level:")) return false;
      const level = current.key.slice("level:".length);
      if (!(LOGGING_LEVELS as readonly string[]).includes(level)) return false;
      this.chooseLevel(level as LoggingSettings["level"]);
      return true;
    }
    if (current.key === "level") {
      if (clicked === undefined) return false;
      this.openLevelMenu();
      return true;
    }
    if (current.key === "fileMiB" || current.key === "files") {
      // The active native editor owns its own written-frame caret route below.
      if (state.kind === "field" && state.row === current.key) return false;
      this.focusField(current.key);
      const target = shown.controls.find((candidate) => candidate.paneRow === row && candidate.key === current.key);
      if (target !== undefined) {
        const caretColumn = column <= target.valueStart ? target.valueStart
          : column >= target.valueEnd ? target.valueEnd : column;
        this.placeCaretAfterFocus(target, caretColumn, cols, rows);
      }
      this.host.invalidate();
      return true;
    }
    if (clicked === undefined) return false;
    if (current.key === "save") {
      this.selectMenuRow("save");
      this.submit();
      this.host.invalidate();
      return true;
    }
    if (current.key === "cancel") {
      this.host.escape();
      return true;
    }
    return false;
  }

  /** Place the native caret after an inactive numeric row took focus. */
  private placeCaretAfterFocus(
    target: DisplayedLoggingRow,
    column: number,
    cols: number,
    rows: number,
  ): void {
    const field = this.host.field();
    const definition = LOGGING_FIELDS.find(({ key }) => key === target.key);
    const state = this.state;
    if (field === undefined || definition === undefined || !this.host.isOpen()
      || state.kind !== "field" || state.row !== target.key) return;
    const prefixWidth = Math.min(visibleWidth(`> ${definition.label}: `), cols - 1);
    const fieldWidth = Math.max(1, cols - prefixWidth);
    try {
      const frame = field.render(fieldWidth, rows);
      const nativeRow = frame.contentRow + target.valueLine;
      if (frame.lines.length === 0 || nativeRow < 0 || nativeRow >= frame.lines.length) return;
      const region: NativeTextFieldRegion = {
        left: prefixWidth, top: 0, width: fieldWidth,
        rows: frame.lines.length, firstRow: 0, height: frame.lines.length,
      };
      routeNativeTextFieldMouse(
        field,
        hostCaretEvent("editor", column, nativeRow, cols, rows),
        region,
      );
    } catch {
      // The focus action remains valid; a malformed native frame never escapes
      // into Main's input path or fabricates a caret position.
    }
  }

  submit(submitKey?: KeyId): void {
    const state = this.state;
    if (this.pendingSave !== undefined || state.kind === "level") return;
    this.keepField();
    const whole = (text: string): number => /^\d+$/.test(text.trim()) ? Number(text) : NaN;
    let logging: LoggingSettings;
    try {
      logging = validateLogging({
        level: this.draft.level.trim(),
        fileMiB: whole(this.draft.fileMiB),
        files: whole(this.draft.files),
      });
    } catch (error) {
      // Name the drawn field and put the keyboard on it.
      let message = error instanceof Error ? error.message : "Logging settings are invalid";
      const refused = LOGGING_FIELDS.findIndex(({ key }) => message.startsWith(`logging.${key} `));
      this.host.setError(message);
      if (refused >= 0) {
        const definition = LOGGING_FIELDS[refused];
        if (definition !== undefined) {
          message = definition.label + message.slice(`logging.${definition.key}`.length);
          this.host.setError(message);
          if (definition.key === "level") {
            if (this.host.field() !== undefined) this.host.disposeField();
            this.state = { kind: "menu", row: "level" };
            this.host.useMenuKeybindings();
          } else {
            this.state = { kind: "field", row: definition.key };
            this.createField();
          }
        }
      } else {
        this.createField();
      }
      this.display = undefined;
      this.host.invalidate();
      return;
    }
    const requestId = this.host.nextRequestId();
    this.pendingSave = { requestId };
    this.host.setError(undefined);
    this.display = undefined;
    // The save hands focus on, so the held submit key's repeat/release must not reach the child.
    if (submitKey !== undefined) this.host.claimHeldAction((data) => matchesKey(data, submitKey));
    this.host.emitSave(requestId, logging);
  }

  /**
   * Main saved these defaults. Returns false for any request but the
   * outstanding one. The host records them and closes its form slot.
   */
  completeSave(requestId: number): boolean {
    if (this.pendingSave?.requestId !== requestId) return false;
    this.pendingSave = undefined;
    this.warning = undefined;
    return true;
  }

  /** A refused write keeps the saved defaults and leaves an open editor's draft to correct; false when it has closed. */
  failSave(requestId: number, message: string): boolean {
    if (this.pendingSave?.requestId !== requestId) return false;
    this.pendingSave = undefined;
    if (!this.host.isOpen()) return false;
    this.host.setError(message);
    this.display = undefined;
    if (this.state.kind === "field") this.createField();
    else {
      if (this.host.field() !== undefined) this.host.disposeField();
      this.host.useMenuKeybindings();
      this.host.invalidate();
    }
    return true;
  }

  private contextLines(cols: number): string[] | undefined {
    const overrides = LOGGING_FIELDS.flatMap(({ key, label }) =>
      this.overrides[key] === undefined ? [] : [`${label} ${this.overrides[key]}`]);
    if (overrides.length === 0) return [];
    return wrapHintLines([`Environment overrides in effect (not saved): ${overrides.join(", ")}`], cols);
  }

  private errorLines(cols: number): string[] | undefined {
    const error = this.host.error();
    if (this.pendingSave !== undefined || (this.warning === undefined && error === undefined)) return [];
    return wrapHintLines(
      [this.warning, error].filter((text) => text !== undefined).map((text) => `! ${text}`),
      cols,
    );
  }

  private footerLines(cols: number): string[] | undefined {
    const state = this.state;
    const action = state.kind === "field" ? "save"
      : state.kind === "menu" && (state.row === "save" || state.row === "cancel") ? state.row : "open";
    return wrapHintLines(state.kind === "level" ? [
      "up/down select",
      `${this.host.hints().submit} choose`,
      `${this.host.hints().cancel} back`,
    ] : [
      "up/down select",
      `${this.host.hints().submit} ${action}`,
      `${this.host.hints().cancel} cancel`,
      "tab edit",
    ], cols);
  }

  /** The Theme-style Logging level submenu; only activation changes the draft. */
  private renderLevelPane(
    cols: number,
    rows: number,
  ): { lines: string[] } {
    this.display = undefined;
    const header = " Logging level ";
    const contextLines = this.contextLines(cols);
    const errorLines = this.errorLines(cols);
    const footerLines = this.footerLines(cols);
    if (contextLines === undefined || errorLines === undefined || footerLines === undefined
      || visibleWidth(header) > cols) return this.host.renderTooSmall(cols, rows);
    const paneRows = this.levelRows();
    const listRows = rows - 1 - contextLines.length - errorLines.length - footerLines.length;
    if (listRows < paneRows.length) return this.host.renderTooSmall(cols, rows);
    const state = this.state;
    const selectedKey = state.kind === "level" ? `level:${state.selected}` : undefined;
    const lines: string[] = [wrapRow(header, cols, this.host.paint("header"))];
    for (const line of contextLines) lines.push(wrapRow(line, cols, this.host.paint("secondary")));
    for (const line of errorLines) lines.push(wrapRow(line, cols, this.host.paint("error")));
    const drawn: DisplayedSettingsRow[] = [];
    for (const row of paneRows) {
      const selected = row.key === selectedKey;
      drawn.push({ paneRow: lines.length, row });
      lines.push(wrapRow(
        `${selected ? "> " : "  "}${row.text}${row.current === true ? " (current)" : ""}`,
        cols,
        selected ? this.host.paint("selected") : row.current === true ? this.host.paint("accent") : undefined,
      ));
    }
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.host.paint("hint")));
    this.display = Object.freeze({
      cols, rows, signature: JSON.stringify(lines), rowsSignature: this.rowsSignature(paneRows),
      state: this.stateIdentity(), mode: "level", selectedKey,
      entries: Object.freeze(drawn), controls: Object.freeze([]),
    });
    return { lines };
  }

  render(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    this.display = undefined;
    const state = this.state;
    if (state.kind === "level") return this.renderLevelPane(cols, rows);
    const header = " Logging ";
    const contextLines = this.contextLines(cols);
    const errorLines = this.errorLines(cols);
    const footerLines = this.footerLines(cols);
    if (contextLines === undefined || errorLines === undefined || footerLines === undefined
      || visibleWidth(header) > cols) return this.host.renderTooSmall(cols, rows);

    const activeRow = state.kind === "field" ? state.row : undefined;
    const activeIndex = activeRow === undefined ? -1 : LOGGING_FIELDS.findIndex(({ key }) => key === activeRow);
    const paneRows = this.menuRows();
    const fieldRows: { key: keyof LoggingSettings; lines: string[]; targets: LoggingRowTarget[] }[] = [];
    for (const { key, label } of LOGGING_FIELDS) {
      const selected = state.row === key;
      const prefix = `${selected ? "> " : "  "}${label}: `;
      if (key === activeRow) {
        fieldRows.push({ key, lines: [], targets: [] });
        continue;
      }
      const prefixWidth = Math.min(visibleWidth(prefix), cols - 1);
      const value = this.rowValue(key);
      const wrapped = wrapHintLines([value], Math.max(1, cols - prefixWidth));
      if (wrapped === undefined) return this.host.renderTooSmall(cols, rows);
      const drawnLines = wrapped.map((line, lineIndex) =>
        `${lineIndex === 0 ? prefix : " ".repeat(prefixWidth)}${line}`);
      const targets: LoggingRowTarget[] = key === "level" ? [] : wrapped.map((line, valueLine) => ({
        key, valueStart: prefixWidth, valueEnd: prefixWidth + visibleWidth(line), valueLine,
      }));
      fieldRows.push({
        key,
        lines: drawnLines.map((line) => wrapRow(line, cols, selected ? this.host.paint("selected") : undefined)),
        targets,
      });
    }

    const inactiveRows = fieldRows.reduce((total, field, index) =>
      total + (index === activeIndex ? 0 : field.lines.length), 0);
    const pendingRows = this.pendingSave === undefined ? 0 : 1;
    const fixedRows = 1 + contextLines.length + errorLines.length + inactiveRows
      + 1 + 2 + pendingRows + footerLines.length;
    let activeFrame: SessionHostFieldRender | undefined;
    let activePrefix = "";
    let activePrefixWidth = 0;
    if (activeIndex >= 0) {
      const activeRows = rows - fixedRows;
      const field = this.host.field();
      const definition = LOGGING_FIELDS[activeIndex];
      if (activeRows < 1 || field === undefined || definition === undefined) return this.host.renderTooSmall(cols, rows);
      activePrefix = `> ${definition.label}: `;
      activePrefixWidth = Math.min(visibleWidth(activePrefix), cols - 1);
      const fieldWidth = Math.max(1, cols - activePrefixWidth);
      activeFrame = field.render(fieldWidth, activeRows);
      if (!activeFrame.cursor.visible || activeFrame.lines.length === 0) return this.host.renderTooSmall(cols, rows);
      const labeled = labeledFieldRows(
        activeFrame, Math.min(activeRows, activeFrame.lines.length), activePrefix, activePrefixWidth, cols,
      );
      const active = fieldRows[activeIndex];
      if (active === undefined || labeled === undefined) return this.host.renderTooSmall(cols, rows);
      active.lines = labeled;
    }

    const lines: string[] = [wrapRow(header, cols, this.host.paint("header"))];
    for (const line of contextLines) lines.push(wrapRow(line, cols, this.host.paint("secondary")));
    for (const line of errorLines) lines.push(wrapRow(line, cols, this.host.paint("error")));
    const absoluteTops = fieldRows.map((field) => {
      const top = lines.length;
      lines.push(...field.lines);
      return top;
    });
    const entries: DisplayedSettingsRow[] = [];
    for (const [index, field] of fieldRows.entries()) {
      const row = paneRows.find((candidate) => candidate.key === field.key);
      const top = absoluteTops[index];
      if (row === undefined || top === undefined || field.lines.length === 0) continue;
      const paneRow = index === activeIndex && activeFrame !== undefined ? top + activeFrame.contentRow : top;
      entries.push({ paneRow, row });
    }

    // The blank separator is structural, not another selectable control.
    lines.push("");
    for (const key of ["save", "cancel"] as const) {
      const row = paneRows.find((candidate) => candidate.key === key);
      if (row === undefined) return this.host.renderTooSmall(cols, rows);
      const selected = state.row === key;
      entries.push({ paneRow: lines.length, row });
      lines.push(wrapRow(`${selected ? "> " : "  "}${row.text}`, cols,
        selected ? this.host.paint("selected") : undefined));
    }
    if (this.pendingSave !== undefined) {
      lines.push(wrapRow(" Saving logging settings... ", cols, this.host.paint("secondary")));
    }
    if (lines.length + footerLines.length > rows) return this.host.renderTooSmall(cols, rows);
    lines.push(...blankLines(rows - lines.length - footerLines.length));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.host.paint("hint")));

    const controls: DisplayedLoggingRow[] = [];
    for (const [index, field] of fieldRows.entries()) {
      const top = absoluteTops[index];
      if (top === undefined) continue;
      for (const target of field.targets) controls.push({ ...target, paneRow: top + target.valueLine });
    }
    if (activeIndex >= 0 && activeFrame !== undefined) {
      const field = this.host.field();
      const active = fieldRows[activeIndex];
      const top = absoluteTops[activeIndex];
      if (field === undefined || active === undefined || top === undefined) return this.host.renderTooSmall(cols, rows);
      this.host.captureField(
        field, activeFrame, activePrefix, activePrefixWidth, top, active.lines.length, cols, rows,
      );
    }
    this.display = Object.freeze({
      cols, rows, signature: JSON.stringify(lines), rowsSignature: this.rowsSignature(paneRows),
      state: this.stateIdentity(), mode: "menu", selectedKey: state.row,
      entries: Object.freeze(entries), controls: Object.freeze(controls),
    });
    const cursor = activeFrame === undefined ? undefined : {
      column: Math.min(activePrefixWidth + activeFrame.cursor.column, cols - 1),
      row: (absoluteTops[activeIndex] ?? 0) + activeFrame.cursor.row,
    };
    return { lines, ...(cursor === undefined ? {} : { cursor }) };
  }
}
