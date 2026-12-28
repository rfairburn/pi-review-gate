/**
 * The Theme pane of the session-host sidebar: its selection, drawn rows and
 * pointer targets, activation, pending save, keyboard handling and rendering.
 *
 * The sidebar remains the host. It owns the live appearance and palette, the
 * appearance notice and form error, the input fences and focus/return routing,
 * request numbering and emission, invalidation, and public save settlement.
 * This pane performs no I/O and imports nothing from the sidebar.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, visibleWidth } from "pi-session-host-tui";

import {
  blankLines,
  sameSettingsPaneRow,
  validHitGeometry,
  wrapHintLines,
  wrapRow,
  type DisplayedSettingsRow,
  type SettingsPaneRow,
} from "./sidebar-pane-support";
import {
  SIDEBAR_THEME_IDS,
  isSidebarThemeId,
  sidebarThemeLabel,
  type SidebarThemeId,
  type SidebarThemeRole,
} from "./sidebar-theme";

/** Exact rows and geometry drawn by the last complete Theme-pane render. */
export interface DisplayedThemePane {
  readonly cols: number;
  readonly rows: number;
  /** Row identity and wording, not the selection or the current-value marker. */
  readonly signature: string;
  readonly selectedKey: string | undefined;
  readonly entries: readonly DisplayedSettingsRow[];
}

/** What the Theme pane borrows from the sidebar that hosts it. */
export interface ThemePaneHost {
  /** The pane is open, visible, and holds the form focus. */
  ownsInput(): boolean;
  /** The live application-owned appearance, never a copied palette. */
  theme(): SidebarThemeId;
  settingsAvailable(): boolean;
  toggleLabel(): string;

  /** Host-owned notice and error text; the pane only formats what it draws. */
  notice(): string | undefined;
  error(): string | undefined;
  sanitizeError(message: string): string;
  setError(message: string | undefined): void;

  /** Host-owned request numbering and persistence emission. */
  nextRequestId(): number;
  emitSave(requestId: number, theme: SidebarThemeId): void;
  invalidate(): void;

  paint(role: SidebarThemeRole): string;
  renderTooSmall(cols: number, rows: number): { lines: string[] };

  /** Host input fences and the Theme-specific focus/return route. */
  unblockLoneEscape(data: string): void;
  routeBracketedPaste(data: string): boolean;
  consumeReservedInput(data: string): boolean;
  escape(): void;
}

/**
 * The Theme picker's ephemeral state. The live theme and palette stay in the
 * controller; only the highlighted choice, drawn map and outstanding request
 * belong here.
 */
export class ThemePane {
  private selectedId: SidebarThemeId | undefined;
  private display: DisplayedThemePane | undefined;
  private pendingSave: { readonly requestId: number; readonly theme: SidebarThemeId } | undefined;

  constructor(private readonly host: ThemePaneHost) {}

  /** Start with the live appearance selected and no stale request or drawn map. */
  open(): void {
    this.display = undefined;
    this.selectedId = this.host.theme();
    this.pendingSave = undefined;
  }

  /** Close the pane. Unlike Logging, Theme also drops its pending record. */
  close(): void {
    this.selectedId = undefined;
    this.display = undefined;
    this.pendingSave = undefined;
  }

  /** Retire only drawn-row authorization, retaining selection and pending state. */
  forgetDisplay(): void {
    this.display = undefined;
  }

  /** Clear a replaced pane's request without changing its selection state. */
  clearPending(): void {
    this.pendingSave = undefined;
  }

  /** The last complete frame, for the host's written-frame pointer authorization. */
  get displayed(): DisplayedThemePane | undefined {
    return this.display;
  }

  get savePending(): boolean {
    return this.pendingSave !== undefined;
  }

  private themeRows(): SettingsPaneRow[] {
    return SIDEBAR_THEME_IDS.map((id) => ({
      key: `theme:${id}`,
      text: sidebarThemeLabel(id),
      current: id === this.host.theme(),
    }));
  }

  private rowsSignature(rows: readonly SettingsPaneRow[]): string {
    return JSON.stringify(rows.map((row) => [row.key, row.text]));
  }

  private moveSelection(delta: number): void {
    const rows = this.themeRows();
    const current = rows.findIndex((row) => row.key === `theme:${this.selectedId ?? ""}`);
    const next = current < 0
      ? (delta > 0 ? 0 : rows.length - 1)
      : (current + delta + rows.length) % rows.length;
    this.selectedId = rows[next]?.key.slice("theme:".length) as SidebarThemeId;
    this.host.setError(undefined);
  }

  /** The current row only when the complete drawn frame still names it. */
  private drawnRow(key: string): SettingsPaneRow | undefined {
    const shown = this.display;
    if (shown === undefined || !this.host.ownsInput()) return undefined;
    if (shown.signature !== this.rowsSignature(this.themeRows())) return undefined;
    const drawn = shown.entries.find((entry) => entry.row.key === key);
    if (drawn === undefined) return undefined;
    const current = this.themeRows().find((row) => row.key === key);
    if (current === undefined || !sameSettingsPaneRow(current, drawn.row)) return undefined;
    return drawn.row;
  }

  private selectedRow(): SettingsPaneRow | undefined {
    const shown = this.display;
    const selectedKey = this.selectedId === undefined ? undefined : `theme:${this.selectedId}`;
    if (shown === undefined || selectedKey === undefined || shown.selectedKey !== selectedKey) {
      return undefined;
    }
    return this.drawnRow(selectedKey);
  }

  /**
   * Validate and act on ONE already-proven Theme row. Pointer activation supplies
   * the row whose written coordinate was just proven, including an unselected
   * choice; keyboard activation supplies the drawn selection.
   */
  private emitSaveFor(row: SettingsPaneRow): void {
    if (this.pendingSave !== undefined) return;
    const theme = row.key.slice("theme:".length);
    if (!isSidebarThemeId(theme)) return;
    if (theme === this.host.theme()) {
      this.host.setError(`${row.text} is already the current appearance`);
      this.host.invalidate();
      return;
    }
    const requestId = this.host.nextRequestId();
    this.pendingSave = { requestId, theme };
    this.host.setError(undefined);
    // Main owns the write. The live palette changes only after its success.
    this.host.emitSave(requestId, theme);
  }

  private activateRow(): void {
    if (this.pendingSave !== undefined) return;
    const row = this.selectedRow();
    if (row === undefined) {
      this.host.setError("The Theme pane changed; review it before choosing");
      this.host.invalidate();
      return;
    }
    this.emitSaveFor(row);
  }

  /** Handle Theme keys while leaving every host fence in the controller. */
  handleInput(data: string): void {
    this.host.unblockLoneEscape(data);
    if (this.host.routeBracketedPaste(data)) return;
    if (this.host.consumeReservedInput(data)) return;
    if (isKeyRelease(data)) return;
    if (matchesKey(data, "up")) {
      // Theme deliberately permits navigation while a save is pending.
      this.moveSelection(-1);
      this.host.invalidate();
      return;
    }
    if (matchesKey(data, "down")) {
      this.moveSelection(1);
      this.host.invalidate();
      return;
    }
    if (matchesKey(data, "escape")) {
      this.host.escape();
      return;
    }
    if (matchesKey(data, "enter")) {
      if (isKeyRepeat(data)) return;
      this.activateRow();
    }
  }

  /** Activate only a row and geometry proven against the captured current frame. */
  activateAt(
    shown: DisplayedThemePane | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (!this.host.ownsInput() || !validHitGeometry(column, row, cols, rows)) return false;
    if (shown === undefined || shown.cols !== cols || shown.rows !== rows) return false;
    const live = this.display;
    if (live === undefined || live.signature !== shown.signature
      || live.cols !== shown.cols || live.rows !== shown.rows) return false;
    const clicked = shown.entries.find((candidate) => candidate.paneRow === row);
    if (clicked === undefined) return false;
    const drawn = live.entries.find((candidate) => candidate.paneRow === row);
    if (drawn === undefined || !sameSettingsPaneRow(drawn.row, clicked.row)) return false;
    const current = this.drawnRow(drawn.row.key);
    if (current === undefined || !sameSettingsPaneRow(current, drawn.row)) return false;
    // Move the highlight to the clicked row before applying its ordinary Enter
    // action. A pending save still refuses the emission, as before.
    this.selectedId = current.key.slice("theme:".length) as SidebarThemeId;
    this.emitSaveFor(current);
    return true;
  }

  /** Clear only the outstanding request when its exact id settles. */
  completeSave(requestId: number): boolean {
    if (this.pendingSave?.requestId !== requestId) return false;
    this.pendingSave = undefined;
    return true;
  }

  /** Failure is matched by pending id alone; the host reports unmatched errors. */
  failSave(requestId: number): boolean {
    if (this.pendingSave?.requestId !== requestId) return false;
    this.pendingSave = undefined;
    return true;
  }

  /** Draw the complete Theme pane, or the host's truthful too-small fallback. */
  render(
    cols: number,
    rows: number,
  ): { lines: string[] } {
    // A refused or too-small render clears the drawn-row map, so Enter or a
    // captured pointer target cannot authorize a save until a complete redraw.
    this.display = undefined;
    const header = " Theme ";
    const contextLines = wrapHintLines([
      "Host sidebar only; Pi's own theme is never read or changed.",
      ...(this.host.settingsAvailable()
        ? ["Saved for this native Pi agent."]
        : ["No native Pi agent directory: a choice cannot be saved."]),
    ], cols);
    const footerLines = wrapHintLines([
      `${this.host.toggleLabel()} toggle`,
      "up/down select",
      "enter apply",
      "esc back",
    ], cols);
    const notices = [this.host.notice(), this.host.error()]
      .filter((message): message is string => typeof message === "string" && message.trim().length > 0)
      .map((message) => `! ${this.host.sanitizeError(message)}`);
    const noticeLines = notices.length === 0 ? [] : wrapHintLines(notices, cols);
    if (contextLines === undefined || footerLines === undefined || noticeLines === undefined
      || visibleWidth(header) > cols) return this.host.renderTooSmall(cols, rows);
    const statusLines = this.pendingSave === undefined
      ? []
      : wrapHintLines(["Applying the saved appearance..."], cols);
    if (statusLines === undefined) return this.host.renderTooSmall(cols, rows);
    const paneRows = this.themeRows();
    const listRows = rows - 1 - contextLines.length - noticeLines.length - statusLines.length
      - footerLines.length;
    if (listRows < paneRows.length) return this.host.renderTooSmall(cols, rows);
    const selectedIndex = paneRows.findIndex((row) => row.key === `theme:${this.selectedId ?? ""}`);
    const lines: string[] = [wrapRow(header, cols, this.host.paint("header"))];
    for (const line of contextLines) lines.push(wrapRow(line, cols, this.host.paint("secondary")));
    for (const line of noticeLines) lines.push(wrapRow(line, cols, this.host.paint("error")));
    for (const line of statusLines) lines.push(wrapRow(line, cols, this.host.paint("secondary")));
    const drawn: DisplayedSettingsRow[] = [];
    for (let index = 0; index < paneRows.length && drawn.length < listRows; index += 1) {
      const row = paneRows[index];
      if (row === undefined) return this.host.renderTooSmall(cols, rows);
      const selected = index === selectedIndex;
      drawn.push({ paneRow: lines.length, row });
      lines.push(wrapRow(
        `${selected ? "> " : "  "}${row.text}${row.current === true ? " (current)" : ""}`,
        cols,
        selected ? this.host.paint("selected") : row.current === true ? this.host.paint("accent") : undefined,
      ));
    }
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.host.paint("hint")));
    this.display = {
      cols,
      rows,
      signature: this.rowsSignature(paneRows),
      selectedKey: paneRows[selectedIndex]?.key,
      entries: drawn,
    };
    return { lines };
  }
}
