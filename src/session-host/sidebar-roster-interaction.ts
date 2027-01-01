/**
 * The left roster as one interaction: the validated rows it lists, the
 * highlight, which cards are collapsed, an unfinished move, the scroll window
 * and what was drawn in it, the notice under the list, and the recovery
 * requests its rows started.
 *
 * It decides what a key, a click, or a drag on a roster row means and says so
 * with one typed action, or asks the sidebar to move the keyboard with one
 * transition. Nothing acts on a row the last frame did not draw whole, at its
 * current height, in the current order: a stale draw refuses, it never
 * retargets. The sidebar keeps visibility and focus, every other pane, the
 * canonical peer snapshot, and the confirmations; Main keeps order, admission,
 * and every process.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, visibleWidth } from "pi-session-host-tui";

import type { PeerUiHost } from "./peer-ui-protocol";
import { isNativeCliBackend, sessionBackendDisplayLabel } from "./session-backend";
import { blankLines, printableOf, validHitGeometry, wrapHintLines, wrapRow } from "./sidebar-pane-support";
import { PEER_CONSENT_ALERT_ROWS } from "./sidebar-peer-consent-review";
import { PEER_LABEL_MAX_CODEPOINTS } from "./sidebar-peer-form-rules";
import {
  isExpandableEntry,
  nativeRowRecoveryWords,
  recoveryWords,
  remoteCardTitle,
  rosterEntryHeight,
  type RosterPaint,
} from "./sidebar-roster-card";
import { RosterMove } from "./sidebar-roster-move";
import {
  remoteNameRefusal,
  remoteNativeNameTarget,
  remotePiNameTarget,
} from "./sidebar-roster-names";
import { RosterRecovery } from "./sidebar-roster-recovery";
import {
  ENTRY_NEW_KEY,
  copyRosterItem,
  isCompleteIdle,
  isSessionRosterEntry,
  itemIdOfKey,
  liveSessionOwner,
  offersNativeRowRetry,
  projectRoster,
  readSessionOrder,
  remoteRecoveryOffer,
  remoteRosterEntryKey,
  rosterActivationIdentity,
  rosterSignature,
  sameRosterEntry,
  sessionCardId,
  sessionListTailKey,
  type RosterEntry,
} from "./sidebar-roster-rows";
import type {
  SidebarFocus,
  SidebarItem,
  SidebarMainOwnerKey,
  SidebarRemoteCloseRow,
  SidebarRemoteEditRow,
  SidebarRemoteEntry,
  SidebarRemoteNativeEditRow,
  SidebarRosterAction,
  SidebarScrollDirection,
} from "./sidebar-roster-types";
import {
  ROSTER_MIN_COLS,
  ROSTER_MIN_ROWS,
  drawRosterList,
  rosterHeader,
  rosterHints,
  rosterMoveHints,
  type RosterKeys,
} from "./sidebar-roster-view";
import {
  RosterViewport,
  type DrawnEntry,
  type DrawnRoster,
  type ListedEntry,
} from "./sidebar-roster-viewport";
import type { SidebarScrollbarGeometry } from "./sidebar-scrollbar";
import { sanitizeBounded } from "./sidebar-text";
import type { TerminalDiagnosticsWarningView } from "./terminal-diagnostics";

const NOTICE_MAX_CODEPOINTS = 300;
const DIAGNOSTICS_CLEARED_NOTICE = "Terminal warning cleared; the diagnostics log was kept";
const ALREADY_STARTING_NOTICE = "This conversation is already starting";

/** What the sidebar knows at the moment it asks: one value, never read again later. */
export interface RosterScene {
  readonly visible: boolean;
  readonly focus: SidebarFocus;
  /** A right-hand pane is open beside a roster that is still on screen. */
  readonly besidePane: boolean;
}

/** One pointer report in the coordinates and geometry of the roster pane. */
export interface PaneHit {
  readonly column: number;
  readonly row: number;
  readonly cols: number;
  readonly rows: number;
}

/**
 * Where the keyboard or the pane goes next. The sidebar moves them before it
 * returns, so the action that follows is seen from the new focus.
 */
export type RosterTransition =
  /** A session was chosen: Main takes the keyboard and the pane stays. */
  | { readonly to: "main" }
  /** A request this pane must settle was started while Main had the keyboard. */
  | { readonly to: "roster" }
  /** The highlighted row vanished on its own: never leave input with a pane showing nothing. */
  | { readonly to: "vacated" }
  | { readonly to: "hidden" }
  | { readonly to: "quit" }
  | { readonly to: "saved" }
  | { readonly to: "new" }
  | { readonly to: "settings" }
  /** Stopping this busy or unobserved session needs a deliberate confirmation. */
  | { readonly to: "stop-confirmation"; readonly id: string }
  /** Claude names are shown, never edited, so its form needs no proof from Main. */
  | { readonly to: "claude-name"; readonly currentName: string };

/** Services the sidebar lends. None of them carries roster state. */
export interface RosterPorts {
  emit(action: SidebarRosterAction): void;
  invalidate(): void;
  transition(next: RosterTransition): void;
  /** The sidebar's one request counter, shared by every pane. */
  nextRequestId(): number;
  /** The hosts of the canonical peer snapshot, for one question. */
  hosts(): readonly PeerUiHost[];
  settingsOffered(): boolean;
  /** New rows were accepted; told before anything derived from them changes. */
  rowsAccepted(rows: readonly SidebarItem[]): void;
  /** Main's canonical order, read once per rebuild and never kept. */
  readonly sessionOrder?: () => unknown;
  readonly paint: RosterPaint;
  renderTooSmall(cols: number, rows: number): { lines: string[] };
}

/** One roster frame, with the facts only the sidebar has. */
export interface RosterFrame {
  readonly cols: number;
  readonly rows: number;
  readonly focus: SidebarFocus;
  readonly mainOwner: SidebarMainOwnerKey | undefined;
  readonly toggleLabel: string;
  readonly returnLabel: string;
  /** The pending-consent band in at most this many rows; notification only. */
  readonly alert: (maxRows: number) => string[];
}

/** One drawn row the operator pressed, frozen with the order it was drawn in. */
export interface RosterTarget {
  readonly entry: RosterEntry;
  readonly signature: string;
}

/** A press that resolved to a row, and how it relates to the drawn highlight. */
export interface RosterPress {
  readonly target: RosterTarget;
  /** `moved`: the highlight changed since that frame, so it proves no same-row click. */
  readonly highlight: "here" | "elsewhere" | "moved";
}

/** How a card press ended. A `click` still has to be performed by the caller. */
export type PressOutcome = "click" | "reordered" | "ended";

/** The written pointer targets of one drawn roster, for the frame's authorization identity. */
export function drawnRosterIdentity(shown: DrawnRoster | undefined): readonly unknown[] | null {
  if (shown === undefined) return null;
  const bar = shown.scrollbar;
  return [
    shown.cols,
    shown.rows,
    [...shown.entries.values()].map(({ row, height, entry }) => [row, height, rosterActivationIdentity(entry)]),
    // The drawn lane is a written target too. The thumb's current row is left
    // out: it moves with the viewport, whose own drawn rows are already here.
    bar === undefined ? null : [bar.column, bar.trackTop, bar.trackHeight, bar.thumbHeight, bar.maxOffset],
  ];
}

export class RosterInteraction {
  private rows: readonly SidebarItem[] = [];
  private warning: TerminalDiagnosticsWarningView | undefined;
  /** The committed list. A preview is only ever a projection of it. */
  private entries: readonly RosterEntry[] = [];
  private highlightKey: string | undefined = ENTRY_NEW_KEY;
  /** A chosen row that is not listed yet; it takes the highlight when it arrives. */
  private awaitedId: string | undefined;
  /** Keys of collapsed cards, so two hosts exposing one row id stay independent. */
  private readonly collapsed = new Set<string>();
  /**
   * The text under the list. `retryOf` marks it as the failure of that row's own
   * Retry (#912); any other notice, or a clear, replaces both.
   */
  private notice: { readonly text: string; readonly retryOf?: string } | undefined;
  private readonly move = new RosterMove();
  private readonly viewport = new RosterViewport();
  private readonly recovery = new RosterRecovery();

  constructor(private readonly ports: RosterPorts) {}

  // --- Rows: what Main and the peer snapshot report. ---

  get items(): readonly SidebarItem[] {
    return this.rows;
  }

  item(id: string): SidebarItem | undefined {
    return this.rows.find((item) => item.id === id);
  }

  /** The current projection of one exact owner row, when it is still listed. */
  remote(hostId: string, rowId: string): SidebarRemoteEntry | undefined {
    const key = remoteRosterEntryKey(hostId, rowId);
    return this.entries.find((entry) => entry.key === key)?.remote;
  }

  get diagnostics(): TerminalDiagnosticsWarningView | undefined {
    return this.warning === undefined ? undefined : { ...this.warning };
  }

  /**
   * Replaces the local rows. The highlight follows ids across updates and
   * reorders. A highlighted row that vanished leaves no highlight, never a
   * neighbour, so later keys cannot reach a different session unseen.
   */
  replaceItems(items: readonly SidebarItem[]): void {
    this.rows = items.map((item) => copyRosterItem(item));
    this.ports.rowsAccepted(this.rows);
    this.refresh();
    if (this.recovery.outlivedBy(this.rows)) this.cancelRecovery();
    // Cancellation can synchronously republish a row. Prune local expansion
    // memory against the resulting roster, not the temporary gap.
    const listed = this.rows;
    const liveIds = new Set(listed.map((item) => item.id));
    for (const key of this.collapsed) {
      const id = itemIdOfKey(key);
      if (id !== undefined && !liveIds.has(id)) this.collapsed.delete(key);
    }
    if (this.awaitedId !== undefined) {
      // A row still awaited stays awaited; no index-based guess is ever made.
      if (this.item(this.awaitedId) !== undefined) this.choose(this.awaitedId);
    } else if (this.highlightKey !== undefined && this.highlighted === undefined) {
      const vanishedId = itemIdOfKey(this.highlightKey);
      if (vanishedId !== undefined) this.loseHighlight(vanishedId);
    }
    this.recovery.pruneReplaced(listed);
  }

  /**
   * The highlighted local row is gone. Main's own replacement must cost the
   * operator neither highlight nor focus: inside a fenced Retry the same row is
   * awaited again, and an announced replacement is simply not a vanish.
   */
  private loseHighlight(id: string): void {
    this.highlightKey = undefined;
    const retryGap = this.recovery.fencesGapOf(id);
    if (retryGap) this.awaitedId = id;
    if (!this.recovery.takeReplaced(id) && !retryGap) this.ports.transition({ to: "vacated" });
  }

  /** Shows, replaces, or removes the terminal diagnostics warning row (#428). */
  setDiagnostics(view: TerminalDiagnosticsWarningView | undefined): void {
    this.warning = view === undefined ? undefined : {
      count: Math.max(0, Math.trunc(view.count) || 0),
      throughCount: Math.max(0, Math.trunc(view.throughCount) || 0),
      logStatus: view.logStatus,
      ...(view.logFailure === undefined ? {} : { logFailure: view.logFailure }),
      failureNotice: view.failureNotice === true,
    };
    this.refresh();
  }

  /** Rebuilds the list from the rows held here and the sidebar's current hosts. */
  refresh(): void {
    const before = this.highlighted?.remote;
    this.entries = projectRoster({
      items: this.rows,
      hosts: this.ports.hosts(),
      warning: this.warning,
      readOrder: () => readSessionOrder(this.ports.sessionOrder),
      settingsOffered: () => this.ports.settingsOffered(),
    });
    this.followRecoveredSlot(before);
    // Any other vanished row loses only the highlight. A local row is different:
    // its update decides first whether Main announced the replacement.
    if (this.highlightKey !== undefined && this.highlighted === undefined
      && itemIdOfKey(this.highlightKey) === undefined) this.highlightKey = undefined;
    const listed = new Set(this.entries.map((entry) => entry.key));
    for (const key of [...this.collapsed]) {
      if (itemIdOfKey(key) === undefined && !listed.has(key)) this.collapsed.delete(key);
    }
    if (this.move.reconcile(this.entries)) this.ports.invalidate();
  }

  /**
   * #922: an owner that reopens a session replaces its row id but keeps its slot,
   * so a highlight on that card stays on it, retries included. Only the highlight
   * moves: activation still needs the card as it was last drawn.
   */
  private followRecoveredSlot(before: SidebarRemoteEntry | undefined): void {
    const slot = before?.row.rosterSlotId;
    if (before === undefined || slot === undefined || before.row.hasLiveProcess === true
      || this.highlighted !== undefined) return;
    const matches = this.entries.filter((entry) => entry.remote?.hostId === before.hostId
      && entry.remote.hostRunId === before.hostRunId && entry.remote.row.rosterSlotId === slot);
    if (matches.length === 1) this.highlightKey = matches[0].key;
  }

  // --- The highlight. ---

  private get highlighted(): RosterEntry | undefined {
    return this.entries.find((entry) => entry.key === this.highlightKey);
  }

  get highlightedItem(): SidebarItem | undefined {
    return this.highlighted?.item;
  }

  get highlightedRemote(): SidebarRemoteEntry | undefined {
    return this.highlighted?.remote;
  }

  /** Highlights one local row now, or as soon as it is listed. An id that names nothing changes nothing. */
  choose(id: string): void {
    if (typeof id !== "string" || id.length === 0) return;
    const entry = this.entries.find((candidate) => candidate.item?.id === id);
    this.highlightKey = entry?.key;
    this.awaitedId = entry === undefined ? id : undefined;
  }

  /** Main replaced a row in its slot: take a highlight nobody holds, and nothing else. */
  followReplacement(id: string): void {
    if (this.highlightKey === undefined && this.awaitedId === undefined) this.choose(id);
  }

  private highlight(key: string | undefined): void {
    this.highlightKey = key;
    this.awaitedId = undefined;
  }

  /**
   * True when the highlighted entry was drawn whole by the last frame, at its
   * current height and in the current order. With no highlight there is nothing
   * to act on and the keys only produce a notice, so that case is allowed.
   */
  private highlightDrawn(): boolean {
    const entry = this.highlighted;
    if (entry === undefined) return true;
    const shown = this.viewport.drawn;
    return shown !== undefined && shown.signature === this.signature
      && shown.entries.get(entry.key)?.height === this.heightOf(entry);
  }

  private get signature(): string {
    return rosterSignature(this.entries);
  }

  // --- The notice. ---

  showNotice(message: string): void {
    this.notice = { text: sanitizeBounded(message, NOTICE_MAX_CODEPOINTS) };
  }

  clearNotice(): void {
    this.notice = undefined;
  }

  /** Replaces or clears one notice, only while it is still the one shown. */
  updateNotice(shown: string, next: string | undefined): void {
    if (this.notice?.text !== sanitizeBounded(shown, NOTICE_MAX_CODEPOINTS)) return;
    if (next === undefined) this.clearNotice();
    else this.showNotice(next);
  }

  // --- Recovery requests. ---

  /** Retires what is outstanding, and tells Main which local request to abort. */
  cancelRecovery(): void {
    const row = this.recovery.retire();
    if (row === undefined) return;
    // A retired Retry's gap is not a standing wish to highlight that row.
    if (row.kind === "retry" && this.awaitedId === row.id && this.item(row.id) === undefined) this.awaitedId = undefined;
    // Each family cancels through its own action, so Main never confuses them.
    this.ports.emit(row.kind === "retry"
      ? { type: "retry-native-row-cancel", requestId: row.requestId }
      : { type: "resume-row-cancel", requestId: row.requestId });
  }

  noteRowReplacement(id: string): void {
    this.recovery.fence(id, this.item(id) !== undefined);
  }

  clearRowReplacement(id: string): void {
    this.recovery.unfence(id);
  }

  /**
   * Whether this settlement still owns the operator's place. The request is
   * spent either way. A pointer-started Retry may settle while Main has the
   * keyboard, because leaving the roster retires it first; a Pi resume may not.
   */
  completeRowResume(requestId: number, oldId: string, newId: string, scene: RosterScene): boolean {
    const kind = this.recovery.pendingRow?.kind;
    const current = this.recovery.settleRow(
      { requestId, id: oldId, replacementId: newId },
      this.rows,
      { selectedId: this.highlightedItem?.id, awaitedId: this.awaitedId },
    );
    if (!current || !scene.visible
      || !(scene.focus === "sidebar" || (kind === "retry" && scene.focus === "main"))) return false;
    this.clearNotice();
    return true;
  }

  /** States one request's failure. The row keeps its place and its offer; nothing moves. */
  failRowResume(requestId: number, message: string, scene: RosterScene): void {
    const row = this.recovery.failRow(requestId);
    if (row === undefined || !scene.visible) return;
    if (row.kind === "retry") {
      this.notice = { text: sanitizeBounded(message, NOTICE_MAX_CODEPOINTS), retryOf: row.id };
    } else if (scene.focus === "sidebar") {
      this.showNotice(message);
    }
  }

  /**
   * #922: settles a paired host's recovery. A reopened row is opened only while
   * the operator still stands on that request; otherwise it is just listed.
   */
  settleRemoteRecovery(requestId: number, reopenedRowId: string | undefined, notice: string | undefined, scene: RosterScene): void {
    const request = this.recovery.settleRemote(requestId);
    if (request === undefined || !scene.visible) return;
    if (notice === undefined) this.clearNotice();
    else this.showNotice(notice);
    if (reopenedRowId === undefined || (scene.focus !== "sidebar" && scene.focus !== "main")) return;
    const { hostId, hostRunId } = request;
    const key = remoteRosterEntryKey(hostId, reopenedRowId);
    this.highlight(this.entries.some((entry) => entry.key === key) ? key : undefined);
    this.ports.transition({ to: "main" });
    this.ports.emit({ type: "select-remote", hostId, hostRunId, rowId: reopenedRowId });
  }

  // --- Leaving the roster. ---

  /**
   * The operator returns the keyboard to Main. That is a newer choice than an
   * outstanding Retry or paired recovery, so it retires them even when the
   * return itself is then refused. `drawnOnly` refuses it while the highlighted
   * card is not drawn whole, like every other roster key.
   */
  leaveForMain({ drawnOnly }: { readonly drawnOnly: boolean }): boolean {
    if (this.recovery.yieldsToNewerChoice) this.cancelRecovery();
    if (drawnOnly && !this.highlightDrawn()) return false;
    this.endKeyboardMove();
    return true;
  }

  /** The roster left the screen: no request, move, press, or hold survives it. */
  forgetDrawn(): void {
    this.cancelRecovery();
    this.cancelPress();
    this.viewport.releaseThumb();
    this.endKeyboardMove();
    this.viewport.forget();
  }

  // --- Keys. ---

  /** One key while the roster has the keyboard; the sidebar's own chords come first. */
  handleKey(data: string): void {
    if (isKeyRelease(data)) return;
    // While a card is carried every other key is consumed: a mid-move `d`, `e`,
    // `q`, Space, or Enter can never act on the card being moved.
    if (this.move.keyboardActive) {
      this.handleMoveKey(data);
      return;
    }
    if (matchesKey(data, "up")) return this.step(-1);
    if (matchesKey(data, "down")) return this.step(1);
    // A held key never opens, stops, moves, detaches, or flaps a card; only a
    // deliberate initial press does.
    const held = isKeyRepeat(data);
    if (matchesKey(data, "enter")) {
      if (held || !this.highlightDrawn()) return;
      this.open(this.highlightKey === undefined ? undefined : this.viewport.drawn?.entries.get(this.highlightKey)?.entry);
      return;
    }
    if (matchesKey(data, "space") || printableOf(data) === " ") {
      if (!held) this.toggleExpansion();
      return;
    }
    if (matchesKey(data, "delete")) {
      if (!held && this.highlightDrawn()) this.stopOrRemove();
      return;
    }
    if (matchesKey(data, "escape")) return this.ports.transition({ to: "hidden" });
    switch (printableOf(data)?.toLowerCase()) {
      case "d":
        if (!held && this.highlightDrawn()) this.stopOrRemove();
        return;
      case "e":
        if (this.highlightDrawn()) this.edit();
        return;
      case "m":
        if (!held && this.highlightDrawn()) this.beginKeyboardMove();
        return;
      case "n":
        // It targets no row, so it needs no draw fence.
        if (!held) this.detach();
        return;
      case "q":
        return this.ports.transition({ to: "quit" });
    }
  }

  private step(delta: -1 | 1): void {
    this.cancelRecovery();
    const count = this.entries.length;
    const current = this.entries.findIndex((entry) => entry.key === this.highlightKey);
    const next = current === -1 ? (delta > 0 ? 0 : count - 1) : (current + delta + count) % count;
    this.highlight(this.entries[next]?.key);
    this.clearNotice();
  }

  private toggleExpansion(): void {
    const entry = this.highlighted;
    if (entry === undefined || !isExpandableEntry(entry)) return;
    if (!this.collapsed.delete(entry.key)) this.collapsed.add(entry.key);
  }

  /** `n`: show no session. It retires only this view; every session keeps running. */
  private detach(): void {
    this.cancelRecovery();
    this.clearNotice();
    this.ports.emit({ type: "detach-view" });
  }

  // --- Carrying a card with the keyboard. ---

  /** Only a session card can move; a placeholder moves exactly like a live card. */
  private beginKeyboardMove(): void {
    if (this.move.pressed) return;
    if (!this.move.beginKeyboard(this.highlighted, this.entries)) {
      this.showNotice("Select a session row to move it");
      return;
    }
    this.clearNotice();
    this.ports.invalidate();
  }

  private handleMoveKey(data: string): void {
    const delta = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : undefined;
    if (delta !== undefined) {
      if (!this.move.step(delta, this.entries)) return;
      this.clearNotice();
      this.ports.invalidate();
    } else if (matchesKey(data, "enter")) {
      if (isKeyRepeat(data)) return;
      // With nothing previewed Enter simply leaves the mode.
      const committed = this.commitMove();
      this.endKeyboardMove();
      if (!committed) this.ports.invalidate();
    } else if (matchesKey(data, "escape")) {
      this.endKeyboardMove();
    }
  }

  private endKeyboardMove(): void {
    if (this.move.endKeyboard()) this.ports.invalidate();
  }

  /** Announces a finished move once. The highlight stays on the moved card; nothing is opened. */
  private commitMove(): boolean {
    const finished = this.move.take(this.entries);
    if (finished === undefined) return false;
    this.highlight(finished.sourceKey);
    const { source, target, placement } = finished;
    this.ports.emit({ type: "reorder-session", source, target, placement });
    return true;
  }

  // --- Opening a row. ---

  /** Opens the highlighted entry. `drawn` is that entry exactly as the operator saw it. */
  private open(drawn: RosterEntry | undefined): void {
    const entry = this.highlighted;
    if (entry === undefined) return;
    switch (entry.kind) {
      case "diagnostics":
        return this.clearDiagnostics(drawn);
      case "remote":
        return this.openRemote(entry, drawn);
      case "item":
        return entry.item === undefined ? undefined : this.openItem(entry, entry.item, drawn);
      default:
        return this.ports.transition({ to: entry.kind });
    }
  }

  /** Clears exactly the warning that was displayed, never a newer one. */
  private clearDiagnostics(drawn: RosterEntry | undefined): void {
    const shown = drawn?.kind === "diagnostics" ? drawn.warning : undefined;
    if (shown === undefined) return;
    this.cancelRecovery();
    this.showNotice(DIAGNOSTICS_CLEARED_NOTICE);
    this.ports.emit({
      type: "terminal-diagnostics-clear",
      throughCount: shown.throughCount,
      failureShown: shown.failureNotice,
    });
  }

  /**
   * The request names the card that was actually drawn. A vanished, replaced,
   * stale, or otherwise changed card refuses instead of retargeting whatever now
   * holds its key, and no local action can be reached from here.
   */
  private openRemote(entry: RosterEntry, drawn: RosterEntry | undefined): void {
    const remote = drawn?.remote;
    if (drawn === undefined || remote === undefined || !sameRosterEntry(entry, drawn)) return;
    const { hostId, hostRunId } = remote;
    const rowId = remote.row.id;
    const recovery = remoteRecoveryOffer(remote);
    if (recovery !== undefined && hostRunId !== null) {
      const pending = this.recovery.pendingRemote;
      if (pending?.hostId === hostId && pending.rowId === rowId) {
        this.showNotice(ALREADY_STARTING_NOTICE);
        return;
      }
      this.cancelRecovery();
      this.highlight(entry.key);
      const request = { requestId: this.ports.nextRequestId(), hostId, hostRunId, rowId };
      this.recovery.beginRemote(request);
      this.showNotice(recoveryWords(recovery).notice);
      this.ports.emit({ type: "recover-remote", ...request });
      return;
    }
    this.cancelRecovery();
    this.highlight(entry.key);
    this.clearNotice();
    this.ports.transition({ to: "main" });
    this.ports.emit({ type: "select-remote", hostId, hostRunId, rowId });
  }

  private openItem(entry: RosterEntry, item: SidebarItem, drawn: RosterEntry | undefined): void {
    // #912: whenever either snapshot offers Retry, the drawn entry must still be
    // the current one. Equal height is not proof of an equal card: a withdrawn
    // offer never falls through to ordinary activation, and an offer that
    // appeared after the draw never acts unseen.
    const offersRetry = offersNativeRowRetry(item);
    const showedRetry = drawn?.item !== undefined && offersNativeRowRetry(drawn.item);
    if ((offersRetry || showedRetry) && (drawn === undefined || !sameRosterEntry(entry, drawn))) return;
    // An outstanding Retry owns its row for the whole replacement window,
    // including an interim snapshot that no longer offers Retry.
    const pending = this.recovery.pendingRow;
    if (pending !== undefined && (offersRetry || (pending.kind === "retry" && pending.id === item.id))) {
      this.showNotice(ALREADY_STARTING_NOTICE);
      return;
    }
    if (offersRetry) {
      const requestId = this.ports.nextRequestId();
      this.recovery.beginRow({ requestId, id: item.id, kind: "retry" });
      this.showNotice(nativeRowRecoveryWords(item).notice);
      this.ports.emit({ type: "retry-native-row", requestId, id: item.id });
      return;
    }
    if (item.unavailable === true) {
      // A remembered conversation that owns no process never becomes Main's
      // input owner: refusing here leaves focus and input exactly where they were.
      this.showNotice(isNativeCliBackend(item.backend)
        ? `This ${sessionBackendDisplayLabel(item.backend)} conversation is unavailable; remove it to forget it`
        : "This remembered conversation is unavailable; remove it to forget it");
      return;
    }
    if (item.lifecycle === "exited") {
      if (isNativeCliBackend(item.backend)) {
        // An exited native row has no Pi saved conversation to restart.
        this.showNotice(`A ${sessionBackendDisplayLabel(item.backend)} row cannot be resumed; open New to start one`);
        return;
      }
      if (pending !== undefined) {
        this.showNotice(ALREADY_STARTING_NOTICE);
        return;
      }
      const requestId = this.ports.nextRequestId();
      this.recovery.beginRow({ requestId, id: item.id, kind: "resume" });
      this.showNotice("Opening this conversation");
      this.ports.emit({ type: "resume-row", requestId, id: item.id });
      return;
    }
    this.cancelRecovery();
    this.highlight(entry.key);
    this.ports.transition({ to: "main" });
    this.ports.emit({ type: "select", id: item.id });
  }

  // --- Editing, stopping, and removing the highlighted row. ---

  private edit(): void {
    const entry = this.highlighted;
    if (entry?.kind === "remote") return this.requestRemoteName(entry.remote);
    const item = entry?.item;
    if (item === undefined) {
      this.showNotice("Select a session row to edit its native name");
      return;
    }
    if (isNativeCliBackend(item.backend)) {
      if (item.unavailable === true) {
        // Refusing keeps a stale slot from being renamed into something live.
        this.showNotice("A remembered native row is not a live session to name");
      } else if (item.backend === "codex") {
        // Main asks the manager for fresh exact-conversation proof now, not on Enter.
        this.ports.emit({ type: "edit-owned-codex", id: item.id });
      } else {
        this.ports.transition({ to: "claude-name", currentName: item.label.trim() || sessionBackendDisplayLabel(item.backend) });
      }
      return;
    }
    if (!item.nativeSession) {
      this.showNotice("Native conversation name is unavailable until status is observed");
      return;
    }
    this.clearNotice();
    this.ports.emit({ type: "edit", id: item.id, nativeSession: { ...item.nativeSession } });
  }

  /**
   * `E` on a paired host's card asks about the OWNER's session. The row's typed
   * backend decides which request is made, and a row with none is never guessed
   * into either lane.
   */
  private requestRemoteName(remote: SidebarRemoteEntry | undefined): void {
    const shown = this.drawnWithHighlight();
    const pi = this.remoteEditRow(shown);
    if (pi !== undefined) {
      const { hostId, hostRunId, rowId, nativeSessionId, nativeSessionEpoch } = pi;
      this.clearNotice();
      this.ports.emit({ type: "edit-remote", hostId, hostRunId, rowId, nativeSessionId, nativeSessionEpoch });
      return;
    }
    const native = this.remoteNativeEditRow(shown);
    if (native !== undefined) {
      const { hostId, hostRunId, rowId, backend, nativeNameSelection } = native;
      this.clearNotice();
      this.ports.emit({
        type: "edit-remote-native", hostId, hostRunId, rowId, backend,
        ...(nativeNameSelection === undefined ? {} : { nativeNameSelection }),
      });
      return;
    }
    this.showNotice(remoteNameRefusal(this.ports.hosts(), remote));
  }

  /**
   * `d` and Delete. Main stays authoritative for every outcome: this asks for a
   * removal only on a confirmed exit or a settled error, asks for a stop directly
   * only on positively observed complete idleness, and otherwise confirms first.
   */
  private stopOrRemove(): void {
    this.cancelRecovery();
    const entry = this.highlighted;
    if (entry?.kind === "remote") return this.requestRemoteClose();
    const item = entry?.item;
    if (item === undefined) {
      this.showNotice("Select a session row to stop or remove");
      return;
    }
    if (item.lifecycle === "exited" || (item.lifecycle === "error" && item.hasLiveProcess === false)) {
      this.clearNotice();
      this.ports.emit({ type: "remove", id: item.id });
      return;
    }
    if (item.hasLiveProcess !== true) {
      // Starting, unspawned, or unobserved: there is nothing here to stop.
      this.showNotice("No owned process to stop");
      return;
    }
    if (isCompleteIdle(item)) {
      this.clearNotice();
      this.ports.emit({ type: "stop-remove", id: item.id, confirmed: false });
      return;
    }
    this.ports.transition({ to: "stop-confirmation", id: item.id });
  }

  /** `d` on a paired host's card: the drawn target and nothing else; Main proves and asks. */
  private requestRemoteClose(): void {
    const drawn = this.remoteCloseRow(this.drawnWithHighlight());
    if (drawn === undefined) {
      this.showNotice("Highlight a completely displayed remote session row to close it");
      return;
    }
    const { hostId, hostRunId, rowId } = drawn;
    if (!hostRunId) {
      // A Close is never guessed against another run.
      this.showNotice("That remote session's owner run was not observed; no close was requested");
      return;
    }
    this.clearNotice();
    this.ports.emit({ type: "remote-close-request", hostId, hostRunId, rowId });
  }

  // --- The drawn highlight of a paired host's card, for Main's written-frame checks. ---

  /** What the last frame drew; captured beside that frame for its pointer gestures. */
  get drawn(): DrawnRoster | undefined {
    return this.viewport.drawn;
  }

  /** The last frame, only while the row it drew as the highlight still is one. */
  drawnWithHighlight(): DrawnRoster | undefined {
    const shown = this.viewport.drawn;
    return shown?.selectedKey !== undefined && shown.selectedKey === this.highlightKey ? shown : undefined;
  }

  /**
   * The remote card one frame drew whole as its highlight. The DRAWN highlight
   * and the drawn card decide, never a newer projection or the logical selection.
   */
  private drawnRemote(shown: DrawnRoster | undefined): { readonly at: DrawnEntry; readonly remote: SidebarRemoteEntry } | undefined {
    if (shown?.selectedKey === undefined || shown.focus !== "sidebar" || shown.signature !== this.signature) return undefined;
    const at = shown.entries.get(shown.selectedKey);
    const remote = at?.entry.remote;
    return at === undefined || remote === undefined || at.height !== this.heightOf(at.entry) ? undefined : { at, remote };
  }

  remoteCloseRow(shown: DrawnRoster | undefined): SidebarRemoteCloseRow | undefined {
    const drawn = this.drawnRemote(shown);
    if (shown === undefined || drawn === undefined) return undefined;
    const { at, remote } = drawn;
    return Object.freeze({
      hostId: remote.hostId,
      hostRunId: remote.hostRunId,
      rowId: remote.row.id,
      row: at.row,
      height: at.height,
      cols: shown.cols,
      rows: shown.rows,
      focus: shown.focus,
      lifecycle: remote.row.lifecycle,
      hasLiveProcess: remote.row.hasLiveProcess,
      idle: isCompleteIdle(remote.row),
      title: remoteCardTitle(remote),
      hostLabel: sanitizeBounded(remote.hostLabel, PEER_LABEL_MAX_CODEPOINTS),
    });
  }

  remoteEditRow(shown: DrawnRoster | undefined): SidebarRemoteEditRow | undefined {
    const drawn = this.drawnRemote(shown);
    const target = drawn === undefined ? undefined : remotePiNameTarget(this.ports.hosts(), drawn.remote);
    if (shown === undefined || drawn === undefined || target === undefined) return undefined;
    const { nativeSession, ...row } = target;
    return Object.freeze({
      ...row,
      nativeSessionId: nativeSession.sessionId,
      nativeSessionEpoch: nativeSession.epoch,
      row: drawn.at.row,
      height: drawn.at.height,
      cols: shown.cols,
      rows: shown.rows,
      focus: shown.focus,
      title: remoteCardTitle(drawn.remote),
      hostLabel: sanitizeBounded(drawn.remote.hostLabel, PEER_LABEL_MAX_CODEPOINTS),
    });
  }

  remoteNativeEditRow(shown: DrawnRoster | undefined): SidebarRemoteNativeEditRow | undefined {
    const drawn = this.drawnRemote(shown);
    const target = drawn === undefined ? undefined : remoteNativeNameTarget(this.ports.hosts(), drawn.remote);
    if (shown === undefined || drawn === undefined || target === undefined) return undefined;
    return Object.freeze({
      ...target,
      row: drawn.at.row,
      height: drawn.at.height,
      cols: shown.cols,
      rows: shown.rows,
      focus: shown.focus,
      title: remoteCardTitle(drawn.remote),
      hostLabel: sanitizeBounded(drawn.remote.hostLabel, PEER_LABEL_MAX_CODEPOINTS),
    });
  }

  // --- Clicks. ---

  /**
   * The row a press hit in one drawn frame, or undefined when that frame no
   * longer proves it. `latest` additionally requires the frame to be the current
   * one; a captured frame may be older, but a paired host's card then still
   * refuses any other order.
   */
  pressAt(shown: DrawnRoster | undefined, at: PaneHit, scene: RosterScene, latest: boolean): RosterPress | undefined {
    if (!acceptsPress(scene) || !validHitGeometry(at.column, at.row, at.cols, at.rows)
      || shown === undefined || shown.cols !== at.cols || shown.rows !== at.rows) return undefined;
    const signature = this.signature;
    if (latest && (shown.signature !== signature || shown.focus !== scene.focus)) return undefined;
    const entry = entryAt(shown, at.row);
    if (entry === undefined || entry.height !== this.heightOf(entry.entry)) return undefined;
    if (entry.entry.kind === "remote" && shown.signature !== signature) return undefined;
    const target: RosterTarget = { entry: entry.entry, signature };
    if (this.liveEntry(target) === undefined) return undefined;
    return {
      target,
      highlight: shown.selectedKey !== this.highlightKey ? "moved"
        : shown.selectedKey === entry.entry.key ? "here" : "elsewhere",
    };
  }

  /** The listed entry a pressed row still names unchanged; never whatever replaced it. */
  private liveEntry(target: RosterTarget): RosterEntry | undefined {
    const entry = this.entries.find((candidate) => candidate.key === target.entry.key);
    return entry !== undefined && sameRosterEntry(entry, target.entry) ? entry : undefined;
  }

  /** Whether a row pressed earlier is still the same target; a paired card also needs the same order. */
  stillNames(target: RosterTarget): boolean {
    return this.liveEntry(target) !== undefined
      && (target.entry.kind !== "remote" || target.signature === this.signature);
  }

  /**
   * Performs one clicked row's ordinary action, against the row as it is NOW: a
   * vanished or changed row refuses, even when it was proved before a pane beside
   * the roster closed.
   */
  activate(target: RosterTarget): boolean {
    const entry = this.liveEntry(target);
    if (entry === undefined) return false;
    // A click on a DIFFERENT card supersedes an outstanding Retry or paired
    // recovery even when the clicked card opens nothing, because that refusal
    // leaves no other trace of the newer choice.
    const pending = this.recovery.pendingRow;
    if (pending?.kind === "retry" && pending.id !== entry.item?.id) this.cancelRecovery();
    const paired = this.recovery.pendingRemote;
    if (paired !== undefined && (entry.remote?.hostId !== paired.hostId
      || entry.remote.hostRunId !== paired.hostRunId || entry.remote.row.id !== paired.rowId)) {
      this.recovery.retireRemote();
    }
    this.highlight(entry.key);
    this.clearNotice();
    // An exited row's restart is settled by this pane, so it takes the keyboard
    // from Main first. A dedicated Retry must not: input moves only when it
    // actually succeeds.
    if (entry.item?.lifecycle === "exited" && entry.item.unavailable !== true
      && !offersNativeRowRetry(entry.item) && this.recovery.pendingRow === undefined) {
      this.ports.transition({ to: "roster" });
    }
    this.open(target.entry);
    return true;
  }

  // --- Dragging a card. ---

  get pressed(): boolean {
    return this.move.pressed;
  }

  get moving(): boolean {
    return this.move.active;
  }

  /**
   * Holds one press on a completely drawn session card, pending a click or a
   * drag. Every other target refuses, so the ordinary activation path keeps
   * acting on host rows. A roster still drawn beside a right-hand pane holds the
   * press too: its click runs on release, and a drag never touches that pane.
   */
  beginPress(shown: DrawnRoster | undefined, at: PaneHit, scene: RosterScene): boolean {
    if (this.move.pressed || !acceptsPress(scene) || !this.describes(shown, at, scene)) return false;
    const source = sessionCardId(this.sessionCardAt(shown, at.row)?.entry);
    if (source === undefined || liveSessionOwner(this.entries, source) === undefined) return false;
    this.endKeyboardMove();
    this.move.beginPress(source, at.row, this.entries);
    return true;
  }

  /**
   * One motion packet: previews the drop under the pointer, or scrolls an
   * overflowing list at its edges. Nothing is committed here, and motion no drawn
   * row resolves keeps the drag alive without retargeting it.
   */
  dragPress(shown: DrawnRoster | undefined, at: PaneHit, scene: RosterScene): boolean {
    if (!this.move.pressed) return false;
    this.move.noteMotion();
    if (!this.describes(shown, at, scene)) return true;
    this.move.moveTo(at.row);
    // Once the window moved, only the frame written next can retarget a drop.
    if (this.scrollAtEdge(shown, at.row) || !this.viewport.isAt(shown)) return true;
    const over = this.sessionCardAt(shown, at.row);
    const card = sessionCardId(over?.entry);
    if (over === undefined || card === undefined || liveSessionOwner(this.entries, card) === undefined) {
      if (!this.previewEndDrop(shown, at.row)) return true;
    } else if (this.move.isPressedCard(card.key)) {
      // A preview puts the source itself under the unchanged pointer, so over the
      // source the established drop stands once a frame shows it there. Over the
      // source in the committed order there is no drop to keep.
      if (this.move.target !== undefined && this.drewPreview(shown)) return true;
      this.move.dropPointerPreview();
    } else {
      // Carrying a card up from above a scrolled window would shift everything
      // under the pointer, so the first visible card stays first.
      const source = this.preview().findIndex((entry) => this.move.isPressedCard(entry.key));
      const anchor = this.move.ownsWindow && source >= 0 && source < shown.listTop
        ? [...shown.entries.keys()][0]
        : undefined;
      const placement = at.row < over.row + over.height / 2 ? "before" : "after";
      this.move.previewDrop({ card, placement, atEnd: false });
      if (anchor !== undefined) this.viewport.anchorTo(anchor, this.listed());
    }
    this.ports.invalidate();
    return true;
  }

  /**
   * Over no card: the blank end of the session list previews an append, and
   * anything else drops the preview. False when an established append simply
   * stands, because the frame already shows the carried card at that end.
   */
  private previewEndDrop(shown: DrawnRoster, row: number): boolean {
    const end = sessionCardId(this.endCardAt(shown, row));
    const current = this.move.target;
    if (end !== undefined && current?.atEnd === true
      && (end.key === current.card.key || this.move.isPressedCard(end.key))) return false;
    if (end !== undefined && !this.move.isPressedCard(end.key)) {
      this.move.previewDrop({ card: end, placement: "after", atEnd: true });
    } else {
      this.move.dropPointerPreview();
    }
    return true;
  }

  /**
   * Ends the press exactly once. Without motion it is a click on the very card it
   * hit, still drawn whole. A drag commits one reorder when released over its
   * previewed destination, over the carried card already drawn there, or still
   * inside the same end position; anything else cancels with no action.
   */
  finishPress(shown: DrawnRoster | undefined, at: PaneHit, scene: RosterScene): PressOutcome {
    const press = this.move.release();
    if (press === undefined) return "ended";
    const live = this.describes(shown, at, scene);
    const over = live ? this.sessionCardAt(shown, at.row)?.entry.key : undefined;
    if (!press.dragged) {
      return over === press.source.key && liveSessionOwner(this.entries, press.source) !== undefined ? "click" : "ended";
    }
    const target = this.move.target;
    if (target === undefined) {
      // The ordinary highlight-following window returns with the next frame.
      if (press.ownedWindow) this.ports.invalidate();
      return "ended";
    }
    const dropped = live && (over === target.card.key
      || (over === press.source.key && this.drewPreview(shown))
      || (target.atEnd && this.endCardAt(shown, at.row) !== undefined));
    if (dropped && this.commitMove()) return "reordered";
    this.move.dropPointerPreview();
    this.ports.invalidate();
    return "ended";
  }

  /**
   * One step of a stationary hold at the list's edge, bound to the frame Main
   * presents as written. This module owns no timer.
   */
  tickPressEdge(shown: DrawnRoster | undefined, scene: RosterScene): boolean {
    const row = this.move.dragRow;
    return row !== undefined && this.isCurrent(shown, scene) && this.scrollAtEdge(shown, row);
  }

  /** Abandons the press: nothing is committed, opened, or emitted. */
  cancelPress(): void {
    if (this.move.cancelPress()) this.ports.invalidate();
  }

  private scrollAtEdge(shown: DrawnRoster, row: number): boolean {
    if (!this.viewport.scrollAtEdge(row, shown, this.listed())) return false;
    this.move.takeWindow();
    this.ports.invalidate();
    return true;
  }

  /** The completely drawn SESSION card covering this row; a host row is never a drop target. */
  private sessionCardAt(shown: DrawnRoster, row: number): DrawnEntry | undefined {
    const entry = entryAt(shown, row);
    return entry !== undefined && entry.height === this.heightOf(entry.entry) && isSessionRosterEntry(entry.entry)
      ? entry
      : undefined;
  }

  /**
   * The last session card, when this blank row is the end position below it. The
   * frame must have drawn the current projection and that card whole, so a
   * remainder under a clipped card of an overflowing window is never an end.
   */
  private endCardAt(shown: DrawnRoster, row: number): RosterEntry | undefined {
    if (row < shown.listStart || row >= shown.listStart + shown.listRows || entryAt(shown, row) !== undefined) return undefined;
    const drawn = [...shown.entries.values()];
    if (drawn.some(({ entry, height }) => height !== this.heightOf(entry))) return undefined;
    const last = drawn.filter(({ entry }) => isSessionRosterEntry(entry)).pop();
    if (last === undefined || row < last.row + last.height || !this.drewPreview(shown)) return undefined;
    return sessionListTailKey(this.preview()) === last.entry.key ? last.entry : undefined;
  }

  /** The committed list with at most one unfinished move applied. */
  private preview(): readonly RosterEntry[] {
    return this.move.project(this.entries);
  }

  /** True when this frame drew exactly the current projection from its own window. */
  private drewPreview(shown: DrawnRoster): boolean {
    const projected = this.preview();
    return shown.entries.size > 0
      && [...shown.entries.keys()].every((key, index) => projected[shown.listTop + index]?.key === key);
  }

  // --- Scrolling. ---

  /** One wheel notch: moves only the window, and only over a drawn list that overflows. */
  scrollAt(shown: DrawnRoster | undefined, at: PaneHit, direction: SidebarScrollDirection, scene: RosterScene): boolean {
    if ((direction !== -1 && direction !== 1) || !scene.visible
      || !validHitGeometry(at.column, at.row, at.cols, at.rows)
      || shown === undefined || shown.signature !== this.signature
      || shown.cols !== at.cols || shown.rows !== at.rows) return false;
    return this.viewport.scrollBy(direction, shown, this.listed());
  }

  get thumbHeld(): boolean {
    return this.viewport.thumbHeld;
  }

  grabThumb(shown: DrawnRoster | undefined, at: PaneHit, scene: RosterScene): boolean {
    const lane = this.laneAt(shown, at, scene);
    return lane !== undefined && this.viewport.grabThumb(lane, at.row, this.listed());
  }

  jumpLane(shown: DrawnRoster | undefined, at: PaneHit, scene: RosterScene): boolean {
    const lane = this.laneAt(shown, at, scene);
    return lane !== undefined && this.viewport.jumpTo(lane, at.row, this.listed());
  }

  /** Motion of a held thumb. Its coordinate may leave the pane, so only the frame is checked. */
  dragThumb(shown: DrawnRoster | undefined, at: PaneHit, scene: RosterScene): boolean {
    const live = this.isCurrent(shown, scene) && shown.cols === at.cols && shown.rows === at.rows;
    return this.viewport.dragThumb(at.row, live ? shown : undefined, this.listed());
  }

  releaseThumb(): boolean {
    return this.viewport.releaseThumb();
  }

  /**
   * The lane this frame painted under the coordinate; none is ever invented from
   * current state, and a frame whose first card did not fit has no lane to press.
   */
  private laneAt(shown: DrawnRoster | undefined, at: PaneHit, scene: RosterScene): SidebarScrollbarGeometry | undefined {
    const lane = this.describes(shown, at, scene) && shown.entries.size > 0 ? shown.scrollbar : undefined;
    return lane !== undefined && at.column === lane.column
      && at.row >= lane.trackTop && at.row < lane.trackTop + lane.trackHeight ? lane : undefined;
  }

  /** True when this frame still shows the current order under the current focus. */
  private isCurrent(shown: DrawnRoster | undefined, scene: RosterScene): shown is DrawnRoster {
    return shown !== undefined && scene.visible && shown.signature === this.signature && shown.focus === scene.focus;
  }

  /** The same, for a coordinate inside exactly the pane geometry this frame was drawn in. */
  private describes(shown: DrawnRoster | undefined, at: PaneHit, scene: RosterScene): shown is DrawnRoster {
    return this.isCurrent(shown, scene) && validHitGeometry(at.column, at.row, at.cols, at.rows)
      && shown.cols === at.cols && shown.rows === at.rows;
  }

  // --- Drawing. ---

  private heightOf(entry: RosterEntry | undefined): number {
    return rosterEntryHeight(entry, entry !== undefined && this.collapsed.has(entry.key));
  }

  /** The projection being drawn, with each entry's current height. */
  private listed(): readonly ListedEntry[] {
    return this.preview().map((entry) => ({ entry, height: this.heightOf(entry) }));
  }

  /** Whether `e` would be honoured for the highlighted card, as far as this side can tell. */
  private canEditHighlight(): boolean {
    const entry = this.highlighted;
    if (entry?.kind === "remote") {
      const hosts = this.ports.hosts();
      return entry.remote !== undefined && (remotePiNameTarget(hosts, entry.remote) !== undefined
        || remoteNativeNameTarget(hosts, entry.remote) !== undefined);
    }
    // A remembered native placeholder is not a session Edit can open (#277).
    return !(entry?.item?.unavailable === true && isNativeCliBackend(entry.item.backend));
  }

  /** Draws the pane and records exactly what it shows as the only thing later input may act on. */
  render(frame: RosterFrame): { lines: string[] } {
    const { cols, rows } = frame;
    const { paint } = this.ports;
    if (cols < ROSTER_MIN_COLS || rows < ROSTER_MIN_ROWS) return this.renderTooSmall(frame);
    const header = rosterHeader(this.rows.length, this.entries, cols);
    const highlighted = this.highlighted;
    let noticeLines = this.notice === undefined ? [] : wrapHintLines([`! ${this.notice.text}`], cols);
    // #912: a notice no line can hold must not hide the Retry card that reported
    // it. Only that very row's own failure yields; any other notice keeps the
    // truthful too-small fallback.
    if (noticeLines === undefined && highlighted?.item !== undefined && offersNativeRowRetry(highlighted.item)
      && this.notice?.retryOf === highlighted.item.id) noticeLines = [];
    // The pending-consent band is reserved ABOVE the scrolling list, so a later
    // selected row can never scroll it out of view.
    const alertLines = frame.alert(PEER_CONSENT_ALERT_ROWS);
    const navigating = frame.focus === "sidebar";
    const footerLines = noticeLines === undefined ? undefined
      : this.footerLines(frame, rows - 1 - alertLines.length - noticeLines.length, navigating);
    if (footerLines === undefined || noticeLines === undefined || visibleWidth(header) > cols) {
      return this.renderTooSmall(frame);
    }
    let listRows = rows - 1 - alertLines.length - noticeLines.length - footerLines.length;
    const list = this.listed();
    const selectedIndex = list.findIndex(({ entry }) => entry.key === this.highlightKey);
    const selected = selectedIndex < 0 ? undefined : list[selectedIndex];
    const selectedHeight = selected?.height ?? 1;
    // #912: a flagged Retry card already shown keeps its place when a notice
    // arrives. When dropping ONLY the notice makes the COMPLETE card fit, the
    // card wins and the notice waits in state for a frame with room for both.
    if (selected?.entry.item !== undefined && offersNativeRowRetry(selected.entry.item)
      && listRows < selectedHeight && listRows + noticeLines.length >= selectedHeight) {
      listRows += noticeLines.length;
      noticeLines = [];
    }
    // The highlighted entry must fit completely: a picker whose target is
    // invisible or clipped would let Enter act on something not shown.
    if (listRows < 1 || listRows < selectedHeight) return this.renderTooSmall(frame);
    const listStart = 1 + alertLines.length;
    const signature = this.signature;
    const { top, scrollbar } = this.viewport.settle(
      list, { cols, rows, listStart, listRows, signature, selectedIndex }, this.move,
    );
    const target = this.move.target;
    const { lines: listLines, entries } = drawRosterList({
      list,
      top,
      cols,
      listStart,
      listRows,
      selectedIndex,
      navigating: frame.focus !== "main",
      isCollapsed: (entry) => this.collapsed.has(entry.key),
      movingKey: this.move.movingKey,
      drop: target === undefined ? undefined : { key: target.card.key, placement: target.placement, atEnd: target.atEnd },
      mainOwner: frame.mainOwner,
      scrollbar,
      thumbHeld: this.viewport.thumbHeld,
      paint,
    });
    this.viewport.record({
      signature, entries, cols, rows, focus: frame.focus,
      selectedKey: this.highlightKey, selectedIndex, listStart, listRows, listTop: top, scrollbar,
    });
    const lines = [wrapRow(header, cols, paint("header")), ...alertLines, ...listLines];
    for (const line of noticeLines) lines.push(wrapRow(line, cols, paint("notice")));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols, paint("hint")));
    return { lines };
  }

  /**
   * The wrapped footer, or undefined when a hint cannot fit at all. `m` is
   * advertised whenever a session card could move and the longer footer costs no
   * extra row, or still leaves the highlighted entry completely drawable.
   */
  private footerLines(frame: RosterFrame, available: number, navigating: boolean): string[] | undefined {
    const { cols } = frame;
    const keys: RosterKeys = {
      toggleLabel: frame.toggleLabel,
      returnLabel: frame.returnLabel,
      navigating,
      canEdit: navigating && !this.move.keyboardActive && this.canEditHighlight(),
      canExpand: this.entries.some(isExpandableEntry),
    };
    if (this.move.keyboardActive) return wrapHintLines(rosterMoveHints(keys), cols);
    const plain = wrapHintLines(rosterHints(keys, false), cols);
    if (plain === undefined || !navigating || !this.entries.some(isSessionRosterEntry)) return plain;
    const withMoveKey = wrapHintLines(rosterHints(keys, true), cols);
    if (withMoveKey === undefined) return plain;
    const listRows = available - withMoveKey.length;
    return withMoveKey.length <= plain.length || (listRows >= 1 && listRows >= this.heightOf(this.highlighted))
      ? withMoveKey
      : plain;
  }

  /**
   * No entry fits, so the record is empty and no roster target or lane can act.
   * A pending request keeps its bounded notification instead of vanishing behind
   * a generic message.
   */
  private renderTooSmall(frame: RosterFrame): { lines: string[] } {
    const { cols, rows, focus } = frame;
    this.viewport.releaseThumb();
    this.viewport.record({
      signature: this.signature, entries: new Map(), cols, rows, focus,
      selectedKey: undefined, selectedIndex: -1, listStart: 0, listRows: 0, listTop: 0, scrollbar: undefined,
    });
    const alertLines = frame.alert(rows);
    return alertLines.length === 0 ? this.ports.renderTooSmall(cols, rows) : { lines: alertLines };
  }
}

/** A press acts while Main or the roster has the keyboard, or beside an open right-hand pane. */
function acceptsPress(scene: RosterScene): boolean {
  return scene.visible && (scene.focus === "main" || scene.focus === "sidebar" || scene.besidePane);
}

/** The drawn entry covering one pane row. */
function entryAt(shown: DrawnRoster, row: number): DrawnEntry | undefined {
  return [...shown.entries.values()].find((entry) => row >= entry.row && row < entry.row + entry.height);
}
