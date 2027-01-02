/**
 * Where a new session will run: the New form's one Host choice, and the
 * searchable list that can change it.
 *
 * The choice is identity only. Labels, runs, connection, and support are read
 * from the canonical peer hosts each time they are needed, so nothing here can
 * outlive a snapshot, connect, retry, or retarget another destination. No I/O and
 * no import of the sidebar.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, visibleWidth } from "pi-session-host-tui";

import type { NativeTextFieldRegion } from "../text-field-mouse";
import type { PeerUiHost } from "./peer-ui-protocol";
import { filterBySavedSearch } from "./saved-search";
import { blankLines, validHitGeometry, wrapHintLines, wrapRow } from "./sidebar-pane-support";
import { PEER_LABEL_MAX_CODEPOINTS } from "./sidebar-peer-form-rules";
import {
  openQueryInput,
  placeQueryInputCaret,
  queryInputKeyHint,
  queryInputMatches,
  renderQueryInputLine,
} from "./sidebar-query-input";
import type { SidebarSavedPickerAction, SidebarSavedQueryInput } from "./sidebar-saved-types";
import { sanitizeBounded } from "./sidebar-text";
import type { SidebarThemeRole } from "./sidebar-theme";

const LOCAL_LABEL = "Local";
const INPUT_NOTICE_MAX_CODEPOINTS = 300;

/**
 * One Host choice. `hostId` is the local saved-destination handle (never a native
 * instance id, endpoint, label, index, or fingerprint), and `hostRunId` is the
 * EXACT owner run of that destination's last complete observation, or `null` when
 * none was observed, which is never guessed.
 */
export interface NewSessionHostOption {
  readonly kind: "local" | "remote";
  readonly hostId: string;
  readonly label: string;
  readonly hostRunId: string | null;
  /** False for a chosen destination a later observation no longer reports. */
  readonly connected: boolean;
}

const LOCAL_OPTION: NewSessionHostOption = Object.freeze({
  kind: "local", hostId: "", label: LOCAL_LABEL, hostRunId: null, connected: true,
});

/** A chosen destination that is no longer reported: its saved handle and the label the operator selected. */
function unlistedOption(chosen: { readonly hostId: string; readonly label: string }): NewSessionHostOption {
  return { kind: "remote", hostId: chosen.hostId, label: chosen.label, hostRunId: null, connected: false };
}

/** Stable identity of one Host choice: Local, or one saved destination. */
function optionKey(option: NewSessionHostOption): string {
  return option.kind === "local" ? "local" : `remote:${option.hostId}`;
}

/** The chosen Host and what its current observation says it supports. */
export class HostSelection {
  /**
   * `label` is a bounded display copy remembered for a destination a later
   * observation stopped listing; the saved `hostId` alone is identity.
   */
  private chosen: { readonly hostId: string; readonly label: string } | undefined;

  constructor(
    private readonly peers: () => readonly PeerUiHost[],
    /** This host's own managed startup fact; the owner re-proves every request. */
    private readonly localCloneSupported: boolean,
  ) {}

  reset(): void {
    this.chosen = undefined;
  }

  /** False when this very destination is already chosen. */
  select(option: NewSessionHostOption): boolean {
    if (optionKey(option) === this.key) return false;
    this.chosen = option.kind === "local" ? undefined : { hostId: option.hostId, label: option.label };
    return true;
  }

  /** The chosen destination's saved handle, or undefined for Local. */
  get remoteId(): string | undefined {
    return this.chosen?.hostId;
  }

  get key(): string {
    return this.chosen === undefined ? "local" : `remote:${this.chosen.hostId}`;
  }

  /** The chosen destination as last observed; undefined for Local or one no longer reported. */
  get peer(): PeerUiHost | undefined {
    const hostId = this.remoteId;
    return hostId === undefined ? undefined : this.peers().find((host) => host.id === hostId);
  }

  /**
   * Local first, then every connected destination. One the operator already chose
   * stays listed after it disconnects or vanishes, so a later submit refuses
   * truthfully instead of silently falling back to Local or another destination.
   */
  options(): NewSessionHostOption[] {
    const options = [LOCAL_OPTION];
    const chosen = this.chosen;
    let chosenListed = false;
    for (const host of this.peers()) {
      const chosenHere = host.id === chosen?.hostId;
      if (!chosenHere && host.state !== "connected") continue;
      if (chosenHere) chosenListed = true;
      const { hostRunId } = host.roster;
      options.push({
        kind: "remote",
        hostId: host.id,
        label: sanitizeBounded(host.label, PEER_LABEL_MAX_CODEPOINTS),
        hostRunId: typeof hostRunId === "string" && hostRunId.length > 0 ? hostRunId : null,
        connected: host.state === "connected",
      });
    }
    if (chosen !== undefined && !chosenListed) options.push(unlistedOption(chosen));
    return options;
  }

  /** The current choice as the fresh option list describes it. */
  get current(): NewSessionHostOption {
    const { chosen, key } = this;
    return chosen === undefined ? LOCAL_OPTION
      : this.options().find((option) => optionKey(option) === key) ?? unlistedOption(chosen);
  }

  /** The neighbouring choice, wrapping; undefined when there is nothing else to choose. */
  neighbour(direction: 1 | -1): NewSessionHostOption | undefined {
    const options = this.options();
    if (options.length < 2) return undefined;
    const index = options.findIndex((option) => optionKey(option) === this.key);
    return options[(index + direction + options.length) % options.length];
  }

  /** Identity of the whole drawn option list plus its choice. */
  get listKey(): string {
    return JSON.stringify([
      this.options().map((option) => [optionKey(option), option.label, option.hostRunId, option.connected]),
      this.key,
    ]);
  }

  get createsWorkspaces(): boolean {
    if (this.chosen === undefined) return true;
    const { peer } = this;
    return peer?.state === "connected" && peer.createWorkspaceSupported === true;
  }

  /**
   * Cloning builds on the destination's existing workspace-creation lane (#857
   * review): clone support alone never offers the mode or keeps a proof.
   */
  get clonesWorkspaces(): boolean {
    if (!this.createsWorkspaces) return false;
    return this.chosen === undefined ? this.localCloneSupported : this.peer?.cloneWorkspaceSupported === true;
  }

  /**
   * The ordinary Pi create: always for Local (Main still fences its own manager),
   * and for a destination unless its owner positively did not negotiate it.
   */
  get offersPi(): boolean {
    return this.peer?.createSupported !== false;
  }

  /**
   * A remote clone over the Pi lane needs the owner to report Pi create support
   * AFFIRMATIVELY (#857 review); an absent flag never vouches for a clone.
   */
  get clonesOverPi(): boolean {
    return this.peer?.createSupported === true;
  }
}

interface OpenList {
  readonly id: number;
  readonly input: SidebarSavedQueryInput;
  readonly notice: string | undefined;
  /**
   * Key of the highlighted host. It is never moved to a neighbour when that host
   * leaves the list, so Enter cannot choose a host the operator did not highlight.
   * Empty when the query matched nothing.
   */
  highlighted: string;
  top: number;
  rows: number;
  /** True while the last render had no room for the list; Enter then does nothing. */
  suppressed: boolean;
}

/** The list rows and query one render drew, for pointer targets. */
export interface DrawnHostPicker {
  readonly pickerId: number;
  readonly cols: number;
  readonly rows: number;
  readonly optionKey: string;
  readonly query: string;
  readonly entries: readonly { readonly paneRow: number; readonly key: string }[];
  readonly region: NativeTextFieldRegion;
  /** The native query row exactly as drawn, when its columns are trustworthy. */
  readonly source: string | undefined;
}

export interface HostPickerEvents {
  /** The list has closed on this choice. Choosing only selects; it submits nothing. */
  chosen(option: NewSessionHostOption): void;
  /** Escape closes the list: the held key stays fenced, and it opens no paste. */
  escaped(): void;
  invalidate(): void;
}

/**
 * The searchable Host list. The form's fields stay alive underneath, so dismissing
 * the list leaves the whole draft as it was.
 */
export class HostPicker {
  private list: OpenList | undefined;
  private drawn: DrawnHostPicker | undefined;
  private nextId = 1;

  constructor(
    private readonly selection: HostSelection,
    private readonly createInput: (() => SidebarSavedQueryInput) | undefined,
    private readonly events: HostPickerEvents,
  ) {}

  get isOpen(): boolean {
    return this.list !== undefined;
  }

  get displayed(): DrawnHostPicker | undefined {
    return this.drawn;
  }

  open(): void {
    this.list = {
      id: this.nextId++,
      ...openQueryInput(this.createInput),
      highlighted: this.selection.key,
      top: 0,
      rows: 1,
      suppressed: false,
    };
    this.events.invalidate();
  }

  close(): void {
    const { list } = this;
    this.list = undefined;
    this.drawn = undefined;
    if (list === undefined) return;
    try { list.input.dispose(); } catch { /* the query is discarded even if UI cleanup fails */ }
    this.events.invalidate();
  }

  forgetDrawn(): void {
    this.drawn = undefined;
  }

  /** The pane could not show the list, so Enter may not choose from it. */
  suppress(): void {
    if (this.list !== undefined) this.list.suppressed = true;
  }

  handleKey(data: string): void {
    const { list } = this;
    if (list === undefined || isKeyRelease(data)) return;
    const matches = (action: SidebarSavedPickerAction): boolean => queryInputMatches(list.input, data, action);
    if (matches("tui.select.up")) return this.moveHighlight(list, -1, true);
    if (matches("tui.select.down")) return this.moveHighlight(list, 1, true);
    if (matchesKey(data, "pageUp")) return this.moveHighlight(list, -list.rows, false);
    if (matchesKey(data, "pageDown")) return this.moveHighlight(list, list.rows, false);
    if (matches("tui.select.confirm")) {
      // The Enter that opened the list may still be held.
      if (!isKeyRepeat(data)) this.choose(list, list.highlighted);
      return;
    }
    if (matches("tui.select.cancel")) {
      if (isKeyRepeat(data)) return;
      if (matchesKey(data, "escape")) this.events.escaped();
      this.close();
      return;
    }
    if (matchesKey(data, "tab")) return;
    this.edit(data);
  }

  /** Edit the query. A changed query highlights its best match, a cleared one the current host. */
  edit(data: string): void {
    const { list } = this;
    if (list === undefined) return;
    const before = list.input.getValue();
    try { list.input.handleInput(data); } catch { return; }
    const query = list.input.getValue();
    if (query !== before) {
      const best = this.matching(list)[0];
      list.highlighted = query.trim().length === 0 ? this.selection.key : best === undefined ? "" : optionKey(best);
      list.top = 0;
    }
    this.events.invalidate();
  }

  /** A press on a drawn host chooses it; a press on the drawn query places its caret. */
  pressAt(shown: DrawnHostPicker | undefined, column: number, row: number, cols: number, rows: number): boolean {
    const list = this.listDrawnAs(shown, column, row, cols, rows);
    if (list === undefined || shown === undefined) return false;
    const entry = shown.entries.find((candidate) => candidate.paneRow === row);
    if (entry !== undefined) return this.choose(list, entry.key);
    if (row !== shown.region.top || shown.source === undefined
      || !placeQueryInputCaret(list.input, shown.source, shown.region, column, row, cols, rows)) return false;
    this.events.invalidate();
    return true;
  }

  /** One wheel notch over a drawn host: moves the highlight one row, never selects. */
  scrollAt(
    shown: DrawnHostPicker | undefined, column: number, row: number, cols: number, rows: number, direction: 1 | -1,
  ): boolean {
    const list = this.listDrawnAs(shown, column, row, cols, rows);
    if (list === undefined || !shown?.entries.some((entry) => entry.paneRow === row)) return false;
    const before = list.highlighted;
    this.moveHighlight(list, direction, false);
    return list.highlighted !== before;
  }

  /** Query, matching hosts, and keys; undefined when the pane cannot show them. */
  render(
    cols: number, rows: number, paint: (role: SidebarThemeRole) => string,
  ): { lines: string[]; cursor?: { column: number; row: number } } | undefined {
    const { list } = this;
    this.drawn = undefined;
    if (list === undefined) return undefined;
    const query = renderQueryInputLine(list.input, cols, 1);
    const options = this.matching(list);
    const index = options.findIndex((option) => optionKey(option) === list.highlighted);
    const notices = [
      ...(options.length > 0 && index < 0 && list.highlighted !== "" ? ["The highlighted host is no longer available"] : []),
      ...(list.notice === undefined ? [] : [sanitizeBounded(list.notice, INPUT_NOTICE_MAX_CODEPOINTS)]),
    ];
    const hint = (action: SidebarSavedPickerAction, fallback: string): string =>
      queryInputKeyHint(list.input, action, fallback);
    const actions = [
      `${hint("tui.select.confirm", "enter")} choose`,
      `${hint("tui.select.cancel", "esc")} back`,
    ];
    const footerLines = wrapHintLines(rows < 8 ? actions : [
      "type to search", `${hint("tui.select.up", "up")}/${hint("tui.select.down", "down")} select`, ...actions,
    ], cols, " · ");
    const noticeLines = notices.length === 0 ? [] : wrapHintLines(notices.map((notice) => `! ${notice}`), cols);
    const header = " Choose host ";
    if (footerLines === undefined || noticeLines === undefined || visibleWidth(header) > cols) return undefined;
    const listRows = rows - 2 - footerLines.length - noticeLines.length;
    if (listRows < 1) return undefined;
    list.suppressed = false;
    list.rows = listRows;
    if (index >= 0) list.top = Math.min(Math.max(list.top, index - listRows + 1), index);
    list.top = Math.max(0, Math.min(list.top, options.length - listRows));
    const count = `${header}(${options.length === 0 ? 0 : index < 0 ? "-" : index + 1}/${options.length}) `;
    const lines = [wrapRow(visibleWidth(count) <= cols ? count : header, cols, paint("header")), query.line];
    const entries: { paneRow: number; key: string }[] = [];
    if (options.length === 0) lines.push(wrapRow(" No matching hosts", cols));
    const current = this.selection.key;
    for (const option of options.slice(list.top, list.top + listRows)) {
      const key = optionKey(option);
      const highlighted = key === list.highlighted;
      const state = !option.connected ? " (disconnected)" : key === current ? " (current)" : "";
      const room = cols - 2 - state.length;
      const text = room < 4 ? option.label
        : `${visibleWidth(option.label) > room ? truncateToWidth(option.label, room, "...") : option.label}${state}`;
      entries.push({ paneRow: lines.length, key });
      lines.push(wrapRow(`${highlighted ? "> " : "  "}${text}`, cols, highlighted ? paint("selected") : undefined));
    }
    lines.push(...blankLines(Math.max(0, 2 + listRows - lines.length)));
    for (const line of noticeLines) lines.push(wrapRow(line, cols));
    for (const line of footerLines) lines.push(wrapRow(line, cols, paint("hint")));
    this.drawn = Object.freeze({
      pickerId: list.id, cols, rows, optionKey: this.selection.listKey, query: list.input.getValue(),
      entries: Object.freeze(entries),
      region: Object.freeze({ left: 0, top: 1, width: cols, rows: 1, firstRow: 0, height: 1 }),
      source: query.mouseSource,
    });
    return { lines, cursor: query.cursor };
  }

  /** The choices matching the query, in the Saved search's own grammar and order. */
  private matching(list: OpenList): NewSessionHostOption[] {
    return filterBySavedSearch(this.selection.options(), list.input.getValue(), (option) => option.label);
  }

  private moveHighlight(list: OpenList, delta: number, wrap: boolean): void {
    const options = this.matching(list);
    if (options.length === 0) return;
    const last = options.length - 1;
    const index = options.findIndex((option) => optionKey(option) === list.highlighted);
    let next = index < 0 ? (delta > 0 ? 0 : last) : index + delta;
    if (next < 0) next = wrap ? last : 0;
    else if (next > last) next = wrap ? 0 : last;
    list.highlighted = optionKey(options[next]!);
    this.events.invalidate();
  }

  /** A host that is no longer listed chooses nothing and leaves the list open. */
  private choose(list: OpenList, key: string): boolean {
    if (list.suppressed) return false;
    const option = this.matching(list).find((candidate) => optionKey(candidate) === key);
    if (option === undefined) return false;
    this.close();
    this.events.chosen(option);
    return true;
  }

  /** The open list, only while the captured render still describes its rows. */
  private listDrawnAs(
    shown: DrawnHostPicker | undefined, column: number, row: number, cols: number, rows: number,
  ): OpenList | undefined {
    const { list } = this;
    return shown !== undefined && list !== undefined && list.id === shown.pickerId
      && validHitGeometry(column, row, cols, rows) && shown.cols === cols && shown.rows === rows
      && shown.optionKey === this.selection.listKey && shown.query === list.input.getValue()
      ? list : undefined;
  }
}
