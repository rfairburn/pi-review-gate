/**
 * The roster's one scroll position, the record of what the last frame actually
 * drew, and the scrollbar thumb the operator may be holding.
 *
 * The position is an entry index, because only complete entries are ever drawn.
 * Everything that moves it — the wheel, a drag at the list's edge, the lane, and
 * the follow-the-highlight rule — clamps to the same usable range, so no caller
 * can leave a window in which nothing fits. A drawn record is immutable: a
 * captured one can authorize a gesture only while it still describes the list.
 */
import type { RosterEntry } from "./sidebar-roster-rows";
import type { SidebarFocus, SidebarScrollDirection } from "./sidebar-roster-types";
import {
  sidebarScrollbarGeometry,
  sidebarScrollbarOffsetAt,
  type SidebarScrollbarGeometry,
} from "./sidebar-scrollbar";

/** One entry of the projection being drawn, at its current height. */
export interface ListedEntry {
  readonly entry: RosterEntry;
  readonly height: number;
}

/** One completely drawn entry and its pane rows. */
export interface DrawnEntry {
  readonly row: number;
  readonly height: number;
  readonly entry: RosterEntry;
}

/**
 * What one roster render actually drew. A too-small render draws no entry, so
 * it records none. Selection-targeted keys and every pointer gesture act only
 * on an entry found here at its current height.
 */
export interface DrawnRoster {
  /** The committed order this frame was drawn from. */
  readonly signature: string;
  readonly entries: ReadonlyMap<string, DrawnEntry>;
  readonly cols: number;
  readonly rows: number;
  readonly focus: SidebarFocus;
  readonly selectedKey: string | undefined;
  /** The selected entry's index in THIS render's projection, off-screen included. */
  readonly selectedIndex: number;
  /** The list window: its first pane row, its row budget, and its first entry. */
  readonly listStart: number;
  readonly listRows: number;
  readonly listTop: number;
  /**
   * The scrollbar drawn in the list window's last column, or `undefined` when
   * none was. Its range is the roster's whole-card range (the entry rows before
   * the last usable top), never `contentHeight - trackHeight`.
   */
  readonly scrollbar: SidebarScrollbarGeometry | undefined;
}

/** The frame a window is being chosen for. */
export interface ViewportFrame {
  readonly cols: number;
  readonly rows: number;
  readonly listStart: number;
  readonly listRows: number;
  readonly signature: string;
  readonly selectedIndex: number;
}

/** What an unfinished move asks of the window. */
export interface ViewportMove {
  /** A drag scrolled the list: the moving card may deliberately leave the window. */
  readonly ownsWindow: boolean;
  readonly keyboardTargetKey: string | undefined;
}

/**
 * The whole-card window bounds of this list: the total entry height, and the
 * largest top whose COMPLETE tail still fits the available rows.
 */
function usableRange(list: readonly ListedEntry[], listRows: number): { totalHeight: number; lastTop: number } {
  const totalHeight = list.reduce((sum, { height }) => sum + height, 0);
  let lastTop = 0;
  let tail = 0;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    tail += list[index].height;
    if (tail > listRows) break;
    lastTop = index;
  }
  return { totalHeight, lastTop };
}

/**
 * True when two drawn tracks are the same lane: same column, window rows, thumb
 * size, and representable range. The thumb's current row is excluded, because it
 * moves with the viewport: a repaint keeps the lane the operator grabbed, while a
 * resize or a content change that altered the overflow is a different lane.
 */
function sameLane(a: SidebarScrollbarGeometry | undefined, b: SidebarScrollbarGeometry): boolean {
  return a !== undefined
    && a.column === b.column
    && a.trackTop === b.trackTop
    && a.trackHeight === b.trackHeight
    && a.thumbHeight === b.thumbHeight
    && a.maxOffset === b.maxOffset;
}

/**
 * The range one thumb was grabbed against: the lane plus every entry's key and
 * height. Colours, the highlight, and the window position are deliberately not
 * part of it, so an ordinary repaint keeps a hold alive.
 */
function laneContent(list: readonly ListedEntry[], lane: SidebarScrollbarGeometry): string {
  return JSON.stringify([
    lane.column,
    lane.trackTop,
    lane.trackHeight,
    lane.thumbHeight,
    lane.maxOffset,
    list.map(({ entry, height }) => `${entry.key}:${height}`),
  ]);
}

export class RosterViewport {
  private top = 0;
  private last: DrawnRoster | undefined;
  /** The held thumb: where inside it the press landed, and the range it was pressed against. */
  private held: { readonly grabOffset: number; readonly content: string } | undefined;

  /** What is on screen now, or undefined while another pane covers the roster. */
  get drawn(): DrawnRoster | undefined {
    return this.last;
  }

  get thumbHeld(): boolean {
    return this.held !== undefined;
  }

  /** False once something scrolled past the frame this record describes. */
  isAt(shown: DrawnRoster): boolean {
    return shown.listTop === this.top;
  }

  record(drawn: DrawnRoster): void {
    this.last = drawn;
  }

  /** The roster left the screen: nothing drawn earlier may authorize anything. */
  forget(): void {
    this.last = undefined;
  }

  /** Keeps one entry as the first visible one while a preview moves cards around it. */
  anchorTo(key: string, list: readonly ListedEntry[]): void {
    const index = list.findIndex(({ entry }) => entry.key === key);
    if (index >= 0) this.top = index;
  }

  /**
   * One wheel notch (#439): one entry, inside the usable range, and never onto
   * an entry taller than the window, which would be drawn blank.
   */
  scrollBy(direction: SidebarScrollDirection, shown: DrawnRoster, list: readonly ListedEntry[]): boolean {
    // The too-small fallback drew no entry, so it has no window to move.
    if (shown.entries.size === 0) return false;
    const range = usableRange(list, shown.listRows);
    if (range.totalHeight <= shown.listRows) return false;
    return this.moveTo(Math.min(Math.max(this.top + direction, 0), range.lastTop), shown.listRows, list);
  }

  /**
   * One step of edge scrolling for a card drag. Only the record that still
   * describes the window on screen may move it. The very last list row scrolls
   * down and the very first scrolls up; every interior row stays a drop target.
   */
  scrollAtEdge(row: number, shown: DrawnRoster, list: readonly ListedEntry[]): boolean {
    const current = this.last;
    if (current === undefined || !this.isAt(shown)
      || shown.cols !== current.cols || shown.rows !== current.rows
      || shown.listTop !== current.listTop
      || shown.listRows !== current.listRows
      || shown.listStart !== current.listStart
      || shown.listRows < 1) return false;
    const range = usableRange(list, shown.listRows);
    if (range.totalHeight <= shown.listRows) return false;
    const down = row >= shown.listStart + shown.listRows - 1;
    if (!down && row > shown.listStart) return false;
    return this.moveTo(down ? Math.min(this.top + 1, range.lastTop) : this.top - 1, shown.listRows, list);
  }

  /** Moves to one entry index, unless it is already there or would draw nothing. */
  private moveTo(next: number, listRows: number, list: readonly ListedEntry[]): boolean {
    const first = list[next];
    if (next === this.top || first === undefined || first.height > listRows) return false;
    this.top = next;
    return true;
  }

  // --- The scrollbar lane (#613). ---

  /** Holds the thumb of a drawn lane. False for a press on the bare track. */
  grabThumb(lane: SidebarScrollbarGeometry, row: number, list: readonly ListedEntry[]): boolean {
    if (row < lane.thumbTop || row >= lane.thumbTop + lane.thumbHeight) return false;
    this.held = { grabOffset: row - lane.thumbTop, content: laneContent(list, lane) };
    return true;
  }

  /**
   * Jumps so the thumb centres under a press on the bare track. True means the
   * track consumed the press, not that the window moved: the nearest entry can
   * be the one already first, and the press must still not reach the card the
   * lane is painted over.
   */
  jumpTo(lane: SidebarScrollbarGeometry, row: number, list: readonly ListedEntry[]): boolean {
    if (row >= lane.thumbTop && row < lane.thumbTop + lane.thumbHeight) return false;
    this.showOffset(lane, sidebarScrollbarOffsetAt(lane, row, Math.floor(lane.thumbHeight / 2)), list);
    return true;
  }

  /**
   * One motion packet of a held thumb. The pointer may be anywhere; a row past
   * either end is that end. `shown` is undefined when the captured frame no
   * longer describes the roster, and that — like a different lane or changed
   * content on screen — retires the hold instead of driving rows the operator
   * never pressed.
   */
  dragThumb(row: number, shown: DrawnRoster | undefined, list: readonly ListedEntry[]): boolean {
    const held = this.held;
    if (held === undefined) return false;
    const current = this.last;
    const lane = current?.scrollbar;
    if (current === undefined || lane === undefined || !sameLane(shown?.scrollbar, lane)
      || held.content !== laneContent(list, lane)) {
      this.held = undefined;
      return false;
    }
    const pointerRow = Math.min(Math.max(row, 0), current.rows - 1);
    this.showOffset(lane, sidebarScrollbarOffsetAt(lane, pointerRow, held.grabOffset), list);
    return true;
  }

  /** Ends the hold where the window is; false when nothing was held. */
  releaseThumb(): boolean {
    const wasHeld = this.held !== undefined;
    this.held = undefined;
    return wasHeld;
  }

  /** Shows the drawable entry nearest one row offset of the lane's range. */
  private showOffset(lane: SidebarScrollbarGeometry, offset: number, list: readonly ListedEntry[]): void {
    const range = usableRange(list, lane.trackHeight);
    if (range.totalHeight <= lane.trackHeight) return;
    let nearest: { readonly index: number; readonly distance: number } | undefined;
    let before = 0;
    for (let index = 0; index <= range.lastTop && index < list.length; index += 1) {
      const { height } = list[index];
      const distance = Math.abs(before - offset);
      if (height <= lane.trackHeight && (nearest === undefined || distance < nearest.distance)) {
        nearest = { index, distance };
      }
      before += height;
    }
    if (nearest !== undefined) this.top = nearest.index;
  }

  // --- Choosing the window of the next frame. ---

  /**
   * Chooses the first entry of the frame being drawn, and the lane beside it.
   * A held thumb ends here when this frame draws no lane or a different range,
   * so Main restores ordinary mouse reporting with this very frame instead of
   * waiting for the next packet.
   */
  settle(list: readonly ListedEntry[], frame: ViewportFrame, move: ViewportMove): {
    readonly top: number;
    readonly scrollbar: SidebarScrollbarGeometry | undefined;
  } {
    this.top = Math.min(Math.max(this.top, 0), Math.max(0, list.length - 1));
    // While a card drag owns the window nothing may pull it back to the
    // highlight; ordinary following returns with the end of the drag.
    if (!move.ownsWindow) {
      if (this.followsHighlight(list, frame)) this.showHighlight(list, frame, move);
      this.fillTail(list, frame.listRows);
    }
    const range = usableRange(list, frame.listRows);
    const rowsBefore = (end: number): number => list.slice(0, end).reduce((sum, { height }) => sum + height, 0);
    const scrollbar = sidebarScrollbarGeometry(
      frame.cols - 1, frame.listStart, frame.listRows, range.totalHeight, rowsBefore(this.top), rowsBefore(range.lastTop),
    );
    if (scrollbar === undefined || (this.held !== undefined && this.held.content !== laneContent(list, scrollbar))) {
      this.releaseThumb();
    }
    return { top: this.top, scrollbar };
  }

  /**
   * A deliberate scroll moves the window away from the highlight on purpose
   * (#439), so following re-engages only when something ELSE changed the drawn
   * layout: another highlighted entry, another committed order, another pane or
   * list size, or another height of the highlighted card. A move preview (#477)
   * never touches the committed order, but it does move the highlighted card to
   * another index than the last frame drew it at.
   */
  private followsHighlight(list: readonly ListedEntry[], frame: ViewportFrame): boolean {
    const selected = list[frame.selectedIndex];
    if (selected === undefined) return false;
    const shown = this.last;
    if (shown === undefined || shown.selectedKey !== selected.entry.key) return true;
    const drawnHeight = shown.entries.get(selected.entry.key)?.height;
    return shown.selectedIndex !== frame.selectedIndex
      || shown.signature !== frame.signature
      || shown.cols !== frame.cols
      || shown.rows !== frame.rows
      || shown.listRows !== frame.listRows
      || (drawnHeight !== undefined && drawnHeight !== selected.height);
  }

  /**
   * Moves the window only as far as the complete highlighted entry needs. While
   * the keyboard previews a move, the destination card with its marker stays in
   * view too when both fit; otherwise the complete moving card wins.
   */
  private showHighlight(list: readonly ListedEntry[], frame: ViewportFrame, move: ViewportMove): void {
    const heightOf = (from: number, to: number): number =>
      list.slice(from, to + 1).reduce((sum, { height }) => sum + height, 0);
    let first = frame.selectedIndex;
    let end = frame.selectedIndex;
    const targetIndex = move.keyboardTargetKey === undefined
      ? -1
      : list.findIndex(({ entry }) => entry.key === move.keyboardTargetKey);
    if (targetIndex >= 0) {
      const from = Math.min(first, targetIndex);
      const to = Math.max(end, targetIndex);
      if (heightOf(from, to) <= frame.listRows) {
        first = from;
        end = to;
      }
    }
    if (first < this.top) this.top = first;
    while (this.top < first && heightOf(this.top, end) > frame.listRows) this.top += 1;
  }

  /** Pulls the window back up when the whole tail fits, e.g. after a card collapsed. */
  private fillTail(list: readonly ListedEntry[], listRows: number): void {
    let tail = list.slice(this.top).reduce((sum, { height }) => sum + height, 0);
    while (this.top > 0 && tail + list[this.top - 1].height <= listRows) {
      this.top -= 1;
      tail += list[this.top].height;
    }
  }
}
