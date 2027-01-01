/**
 * One unfinished session reorder, started by the keyboard or by a card press.
 *
 * It holds the moved card, its previewed destination, and the press that may
 * become a drag — never a copy of the order. The preview is re-derived from the
 * committed list on every draw, so a cancel restores that list unchanged, and
 * any change of the listed session cards or their owner runs retires the whole
 * interaction instead of committing a stale destination. Display-only changes
 * (status, label, activity) deliberately do not.
 */
import {
  isSessionRosterEntry,
  liveSessionOwner,
  sessionCardId,
  sessionMembership,
  type RosterEntry,
  type SessionCardId,
} from "./sidebar-roster-rows";
import type { SidebarMainOwnerKey } from "./sidebar-roster-types";

/** Where the moved card would land. */
export interface MoveTarget {
  readonly card: SessionCardId;
  readonly placement: "before" | "after";
  /**
   * True only for a pointer drop in the blank end position of the session list.
   * The committed reorder is the ordinary `after` the last card; this only
   * selects the honest END marker, and no action or stored order carries it.
   */
  readonly atEnd: boolean;
}

/** One finished move: both frozen identities, proved against the live list. */
export interface FinishedMove {
  readonly sourceKey: string;
  readonly source: SidebarMainOwnerKey;
  readonly target: SidebarMainOwnerKey;
  readonly placement: "before" | "after";
}

interface MovePreview {
  readonly via: "keyboard" | "pointer";
  readonly source: SessionCardId;
  /** The listed session cards and runs this move started from. */
  readonly membership: string;
  readonly target: MoveTarget | undefined;
}

/** One card press, frozen to the card it actually hit. Any motion makes it a drag for good. */
interface CardPress {
  readonly source: SessionCardId;
  readonly membership: string;
  dragging: boolean;
  /** The last pane row the pointer was resolved at; a stationary hold scrolls from it. */
  row: number;
  /** The drag scrolled the list, so the window no longer follows the highlight. */
  ownsWindow: boolean;
}

/** One released press, already ended. */
export interface ReleasedPress {
  readonly source: SessionCardId;
  readonly dragged: boolean;
  readonly ownedWindow: boolean;
}

export class RosterMove {
  private preview: MovePreview | undefined;
  private press: CardPress | undefined;
  /** The keyboard owns the roster's own keys, from `m` until its commit has been announced. */
  private keyboard = false;

  get keyboardActive(): boolean {
    return this.keyboard;
  }

  get pressed(): boolean {
    return this.press !== undefined;
  }

  /** The keyboard mode or any preview is live; a press alone is still an ordinary click. */
  get active(): boolean {
    return this.keyboard || this.preview !== undefined;
  }

  get ownsWindow(): boolean {
    return this.press?.ownsWindow === true;
  }

  /** The row a drag last resolved to, or undefined when nothing is being dragged. */
  get dragRow(): number | undefined {
    return this.press?.dragging === true ? this.press.row : undefined;
  }

  get target(): MoveTarget | undefined {
    return this.preview?.target;
  }

  /** The destination card a keyboard preview must keep in view beside the moved card. */
  get keyboardTargetKey(): string | undefined {
    return this.preview?.via === "keyboard" ? this.preview.target?.card.key : undefined;
  }

  /**
   * The card to mark as moving: as soon as the keyboard mode names its source,
   * or once a drag previews a destination.
   */
  get movingKey(): string | undefined {
    const preview = this.preview;
    return preview !== undefined && (this.keyboard || preview.target !== undefined) ? preview.source.key : undefined;
  }

  // --- Keyboard. ---

  /** Takes the keyboard for one session card; a host row, or a live press, refuses. */
  beginKeyboard(entry: RosterEntry | undefined, entries: readonly RosterEntry[]): boolean {
    const source = sessionCardId(entry);
    if (source === undefined || this.press !== undefined) return false;
    this.keyboard = true;
    this.preview = { via: "keyboard", source, membership: sessionMembership(entries), target: undefined };
    return true;
  }

  /**
   * Previews one adjacent position. There is no wrap, and a host row is never a
   * destination, so the first and last session positions stay the ends.
   */
  step(delta: -1 | 1, entries: readonly RosterEntry[]): boolean {
    const preview = this.preview;
    if (preview === undefined) return false;
    const projected = this.project(entries);
    const index = projected.findIndex((entry) => entry.key === preview.source.key);
    const card = index < 0 ? undefined : sessionCardId(projected[index + delta]);
    if (card === undefined) return false;
    this.preview = { ...preview, target: { card, placement: delta < 0 ? "before" : "after", atEnd: false } };
    return true;
  }

  /** Gives the keyboard back and drops its preview; false when it held neither. */
  endKeyboard(): boolean {
    if (!this.keyboard) return false;
    this.keyboard = false;
    if (this.preview?.via === "keyboard") this.preview = undefined;
    return true;
  }

  // --- One card press. ---

  beginPress(source: SessionCardId, row: number, entries: readonly RosterEntry[]): void {
    this.press = { source, membership: sessionMembership(entries), dragging: false, row, ownsWindow: false };
  }

  /** Any motion, even one no drawn row resolves, ends the press's chance to be a click. */
  noteMotion(): void {
    if (this.press !== undefined) this.press.dragging = true;
  }

  /** The motion was resolved against the drawn roster at this pane row. */
  moveTo(row: number): void {
    if (this.press !== undefined) this.press.row = row;
  }

  takeWindow(): void {
    if (this.press !== undefined) this.press.ownsWindow = true;
  }

  isPressedCard(key: string): boolean {
    return this.press?.source.key === key;
  }

  /** Previews the pressed card at this destination. */
  previewDrop(target: MoveTarget): void {
    if (this.press === undefined) return;
    this.preview = { via: "pointer", source: this.press.source, membership: this.press.membership, target };
  }

  dropPointerPreview(): void {
    if (this.preview?.via === "pointer") this.preview = undefined;
  }

  /** Ends the press exactly once, keeping its preview for the caller to commit or drop. */
  release(): ReleasedPress | undefined {
    const press = this.press;
    if (press === undefined) return undefined;
    this.press = undefined;
    return { source: press.source, dragged: press.dragging, ownedWindow: press.ownsWindow };
  }

  /** Abandons the press and its preview; false when nothing was pressed. */
  cancelPress(): boolean {
    if (this.press === undefined) return false;
    this.press = undefined;
    this.dropPointerPreview();
    return true;
  }

  // --- Both. ---

  /**
   * The cards in the order to draw: the committed list with at most one
   * previewed move applied. Host rows always keep their own order after every
   * session card, so a destination outside the session cards is never applied.
   */
  project(entries: readonly RosterEntry[]): readonly RosterEntry[] {
    const preview = this.preview;
    if (preview?.target === undefined) return entries;
    const sourceIndex = entries.findIndex((entry) => entry.key === preview.source.key);
    const targetKey = preview.target.card.key;
    const source = entries[sourceIndex];
    if (source === undefined || source.key === targetKey || !isSessionRosterEntry(source)) return entries;
    const ordered = entries.filter((_, index) => index !== sourceIndex);
    const targetIndex = ordered.findIndex((entry) => entry.key === targetKey);
    if (!isSessionRosterEntry(ordered[targetIndex])) return entries;
    ordered.splice(preview.target.placement === "before" ? targetIndex : targetIndex + 1, 0, source);
    return ordered;
  }

  /**
   * Checks the interaction against a rebuilt list: a card added, removed, or
   * replaced anywhere retires it. The same cards with the same runs mean both
   * sides of the move are still listed. Returns true when a press was abandoned
   * and the pane needs a redraw.
   */
  reconcile(entries: readonly RosterEntry[]): boolean {
    const baseline = this.preview?.membership ?? this.press?.membership;
    if (baseline === undefined || baseline === sessionMembership(entries)) return false;
    this.preview = undefined;
    this.keyboard = false;
    return this.cancelPress();
  }

  /**
   * Takes the finished move, or undefined when nothing was previewed or either
   * side is no longer the live card it was frozen to. A taken move leaves no
   * unfinished state behind for the host's own refresh to meet.
   */
  take(entries: readonly RosterEntry[]): FinishedMove | undefined {
    const preview = this.preview;
    if (preview?.target === undefined || preview.source.key === preview.target.card.key) return undefined;
    const source = liveSessionOwner(entries, preview.source);
    const target = liveSessionOwner(entries, preview.target.card);
    if (source === undefined || target === undefined) return undefined;
    this.preview = undefined;
    return { sourceKey: preview.source.key, source, target, placement: preview.target.placement };
  }
}
