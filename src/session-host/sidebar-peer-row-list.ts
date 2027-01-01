/**
 * The drawn rows of the Network pane and what they authorize: the highlight, the
 * scroll window, the written row positions a pointer may press, and the writer
 * receipt a Network opt-in needs before the keyboard may toggle it.
 *
 * The rows the current state would draw are passed in on every question, so a
 * drawn row acts only while it still means what the operator saw.
 */
import { visibleWidth } from "pi-session-host-tui";

import { validHitGeometry, wrapRow } from "./sidebar-pane-support";
import type { PeerPaint } from "./sidebar-peer-dialog";
import {
  isPeerOptInRowKind,
  PEER_SCOPE_HELP_INDENT,
  peerPaneRowIdentity,
  peerPaneRowScope,
  samePeerPaneRow,
  type PeerPaneRow,
} from "./sidebar-peer-rows";

/** What the current state would draw, and the text it would draw a row with. */
export interface PeerRowSource {
  readonly rows: readonly PeerPaneRow[];
  text(row: PeerPaneRow, cols: number, selected: boolean): string;
}

/**
 * One row paired with the pane row it was actually drawn on, so a pointer
 * target is the written geometry and row identity rather than an index a later
 * snapshot could reinterpret. `complete` is true only when the written row
 * carries its entire text and any scope help at this geometry.
 */
interface DrawnPeerRow {
  readonly paneRow: number;
  readonly row: PeerPaneRow;
  readonly complete: boolean;
}

interface DrawnPeerRows {
  readonly cols: number;
  readonly rows: number;
  readonly signature: string;
  readonly selectedKey: string | undefined;
  readonly entries: readonly DrawnPeerRow[];
}

/** The drawn opt-in highlight (#788): its row, text, intent, position, and geometry. */
interface DrawnOptIn {
  readonly token: number;
  readonly identity: string;
}

/** The pointer targets of one render. A later press acts only while they still hold. */
export interface PeerRowPointer {
  readonly drawn: DrawnPeerRows | undefined;
  readonly optInEpoch: number;
}

function signatureOf(rows: readonly PeerPaneRow[]): string {
  return rows.map((row) => row.key).join("|");
}

/**
 * True when a captured pointer map is still the map the pane currently draws:
 * the same pane geometry, the same drawn ordering, and every written row still
 * on its own written pane row. Row identity alone is not enough — a stable key
 * that scrolled, reordered, or re-flowed to a different row would otherwise let
 * an old coordinate activate whatever now sits under it.
 */
function sameDrawnRows(captured: DrawnPeerRows, current: DrawnPeerRows): boolean {
  if (captured.cols !== current.cols || captured.rows !== current.rows
    || captured.signature !== current.signature
    || captured.entries.length !== current.entries.length) return false;
  return captured.entries.every((entry, index) => {
    const live = current.entries[index];
    return live !== undefined && entry.paneRow === live.paneRow
      && entry.complete === live.complete
      && samePeerPaneRow(entry.row, live.row);
  });
}

/** The written targets as part of a pointer frame's authorization identity. */
export function peerRowTargets({ drawn }: PeerRowPointer): readonly unknown[] | null {
  return drawn === undefined ? null : [drawn.cols, drawn.rows, drawn.signature,
    drawn.entries.map((entry) => [entry.paneRow, ...peerPaneRowIdentity(entry.row)])];
}

export class PeerRowList {
  /** Kept across snapshot updates; the next drawing corrects a vanished row. */
  private highlighted: string | undefined;
  private top = 0;
  /** Exact rows and geometry of the last complete drawing. */
  private drawn: DrawnPeerRows | undefined;
  private optIn: DrawnOptIn | undefined;
  /** Token of the opt-in highlight Main's writer actually wrote. */
  private optInWritten: number | undefined;
  private nextOptInToken = 1;
  /**
   * Bumped whenever opt-in authority is revoked (for example a terminal reflow):
   * a pointer map captured before the bump can never toggle an opt-in, even when
   * the geometry and row identities later match again.
   */
  private optInEpoch = 0;

  get highlightedKey(): string | undefined {
    return this.highlighted;
  }

  get pointer(): PeerRowPointer {
    return { drawn: this.drawn, optInEpoch: this.optInEpoch };
  }

  highlight(key: string): void {
    this.highlighted = key;
  }

  move(delta: 1 | -1, { rows }: PeerRowSource): void {
    const current = rows.findIndex((row) => row.key === this.highlighted);
    const next = current < 0
      ? (delta > 0 ? 0 : rows.length - 1)
      : (current + delta + rows.length) % rows.length;
    this.highlighted = rows[next]?.key;
  }

  /** The pane no longer shows these rows, so nothing may act on them. */
  forget(): void {
    this.drawn = undefined;
  }

  /** Revokes the opt-in highlight and any written keyboard or earlier pointer proof. */
  revokeOptIn(): void {
    this.optIn = undefined;
    this.optInWritten = undefined;
    this.optInEpoch += 1;
  }

  /**
   * Starts a drawing with nothing authorized and returns the earlier opt-in
   * highlight. A drawing that never completes leaves none, so no older written
   * highlight can authorize Enter.
   */
  beginDrawing(): DrawnOptIn | undefined {
    const earlier = this.optIn;
    this.drawn = undefined;
    this.optIn = undefined;
    return earlier;
  }

  /** Draws the rows that fit in `height` lines below `firstRow`, and records what they authorize. */
  draw(
    source: PeerRowSource,
    pane: { readonly cols: number; readonly rows: number; readonly firstRow: number; readonly height: number },
    paint: PeerPaint,
    earlier: DrawnOptIn | undefined,
  ): string[] {
    const { rows } = source;
    const { cols, height } = pane;
    const selectedIndex = this.settleHighlight(rows);
    let top = this.scrollTo(selectedIndex, height, rows.length);
    // A row with scope help (#1020) also needs the help line under it: when that
    // row falls inside the window, re-derive the window one line shorter so the
    // help never pushes the highlighted row out of the drawn list.
    const helpIndex = rows.findIndex((row) => peerPaneRowScope(row) !== null);
    if (height > 1 && helpIndex >= top && helpIndex < top + height) {
      top = this.scrollTo(selectedIndex, height - 1, rows.length);
    }
    const lines: string[] = [];
    const entries: DrawnPeerRow[] = [];
    for (let index = top; index < rows.length && lines.length < height; index += 1) {
      const row = rows[index]!;
      const selected = index === selectedIndex;
      const text = `${selected ? "> " : "  "}${source.text(row, cols, selected)}`;
      // Scope help is drawn on the next line, before the control can act: a row
      // whose help has no room or no fitting variant is not complete.
      const scope = peerPaneRowScope(row);
      const help = scope === null || lines.length + 1 >= height
        ? undefined
        : scope.find((variant) => visibleWidth(`${PEER_SCOPE_HELP_INDENT}${variant}`) <= cols);
      const complete = visibleWidth(text) <= cols && (scope === null || help !== undefined);
      // Record the written row position so a pointer target is the geometry the
      // operator actually saw. A truncated row records that it is not whole.
      entries.push({ paneRow: pane.firstRow + lines.length, row, complete });
      lines.push(wrapRow(text, cols, selected ? paint("selected") : undefined));
      // Informational only: no entry is recorded, so a press here acts on nothing.
      if (help !== undefined) lines.push(wrapRow(`${PEER_SCOPE_HELP_INDENT}${help}`, cols, paint("secondary")));
    }
    this.drawn = {
      cols,
      rows: pane.rows,
      signature: signatureOf(rows),
      selectedKey: rows[selectedIndex]?.key,
      entries,
    };
    const entry = entries.find((candidate) => candidate.row.key === this.drawn?.selectedKey);
    if (entry !== undefined && isPeerOptInRowKind(entry.row.kind) && entry.complete) {
      // An identical highlight keeps its token, so an ordinary repaint keeps its
      // written receipt; any change of row, intent, text, or place starts unwritten.
      const identity = this.optInIdentity(entry, source, cols, pane.rows);
      this.optIn = earlier?.identity === identity ? earlier : { token: this.nextOptInToken++, identity };
    }
    return lines;
  }

  /**
   * The drawn highlight, while the current state would still draw it the same.
   * A newer highlight the current frame never drew is not a target.
   */
  highlightedRow(source: PeerRowSource): PeerPaneRow | undefined {
    const drawn = this.drawn;
    if (drawn === undefined || drawn.selectedKey !== this.highlighted) return undefined;
    return this.drawnEntry(drawn.selectedKey ?? "", source)?.row;
  }

  /**
   * Highlights and returns the exact row a captured render drew at this pane
   * coordinate. The target is the written row's identity, never its index: a
   * reordered, changed, removed, scrolled, or re-flowed row refuses the press.
   */
  pressAt(
    pointer: PeerRowPointer,
    column: number,
    row: number,
    cols: number,
    rows: number,
    source: PeerRowSource,
  ): PeerPaneRow | undefined {
    const shown = pointer.drawn;
    const live = this.drawn;
    if (!validHitGeometry(column, row, cols, rows)
      || shown === undefined || shown.cols !== cols || shown.rows !== rows
      || live === undefined || !sameDrawnRows(shown, live)) return undefined;
    const pressed = live.entries.find((candidate) => candidate.paneRow === row);
    const current = pressed === undefined ? undefined : this.drawnEntry(pressed.row.key, source)?.row;
    if (current === undefined) return undefined;
    // A Network opt-in (#788) map captured before its authority was revoked (a
    // reflow) never toggles; other Network rows keep their existing behavior.
    if (isPeerOptInRowKind(current.kind) && pointer.optInEpoch !== this.optInEpoch) return undefined;
    this.highlighted = current.key;
    return current;
  }

  /** The drawn opt-in highlight, while it is current; it authorizes nothing by itself. */
  captureOptIn(source: PeerRowSource): { readonly renderToken: number } | undefined {
    const optIn = this.optIn;
    return optIn !== undefined && this.isOptInCurrent(optIn.token, source) ? { renderToken: optIn.token } : undefined;
  }

  /**
   * Whether this token still names the CURRENT drawn opt-in highlight: it is
   * still the highlight, and its drawn intent and complete text match what the
   * current state would draw at the same geometry.
   */
  isOptInCurrent(token: number, source: PeerRowSource): boolean {
    const drawn = this.drawn;
    if (drawn === undefined || this.optIn === undefined || token !== this.optIn.token
      || drawn.selectedKey === undefined || drawn.selectedKey !== this.highlighted) return false;
    const entry = this.drawnEntry(drawn.selectedKey, source);
    return entry !== undefined && isPeerOptInRowKind(entry.row.kind)
      && this.optIn.identity === this.optInIdentity(entry, source, drawn.cols, drawn.rows);
  }

  /** Main's writer wrote the highlight; the caller has just proved that it is current. */
  recordOptInWritten(token: number): void {
    this.optInWritten = token;
  }

  /** Keyboard authority for an opt-in row: the exact current highlight was written. */
  optInWrittenNow(source: PeerRowSource): boolean {
    return this.optIn !== undefined && this.optInWritten === this.optIn.token
      && this.isOptInCurrent(this.optIn.token, source);
  }

  /** The entry the last complete drawing holds for `key`, if it may still act. */
  private drawnEntry(key: string, source: PeerRowSource): DrawnPeerRow | undefined {
    const drawn = this.drawn;
    if (drawn === undefined || drawn.signature !== signatureOf(source.rows)) return undefined;
    const entry = drawn.entries.find((candidate) => candidate.row.key === key);
    if (entry === undefined) return undefined;
    // The remote-review opt-in (and the #788 opt-ins) are the rows whose state
    // can be clipped away while the row stays actionable; a truncated frame
    // draws only an unavailable/unknown-looking line and must never toggle.
    if (!entry.complete && (entry.row.kind === "toggle-remote-review-settings" || isPeerOptInRowKind(entry.row.kind))) {
      return undefined;
    }
    // The row the current state would draw must still carry the same immutable
    // identity and the same semantic intent the operator was shown: a toggle
    // never flips the opposite of the drawn state, and an Apply never sends a
    // draft or endpoint the drawn frame never displayed. Stale intents refuse
    // rather than reinterpret the row.
    const current = source.rows.find((row) => row.key === key);
    return current !== undefined && samePeerPaneRow(current, entry.row) ? entry : undefined;
  }

  private optInIdentity(entry: DrawnPeerRow, source: PeerRowSource, cols: number, rows: number): string {
    const row = entry.row;
    return JSON.stringify([
      row.key,
      row.kind,
      "intent" in row ? row.intent : null,
      entry.paneRow,
      entry.complete,
      source.text(row, cols, false),
      cols,
      rows,
    ]);
  }

  /** A highlight whose row is gone falls back to the first row. */
  private settleHighlight(rows: readonly PeerPaneRow[]): number {
    const index = rows.findIndex((row) => row.key === this.highlighted);
    if (index >= 0) return index;
    this.highlighted = rows[0]?.key;
    return 0;
  }

  private scrollTo(index: number, height: number, count: number): number {
    let top = Math.min(Math.max(this.top, 0), Math.max(0, count - 1));
    if (index < top) top = index;
    else if (index >= top + height) top = index - height + 1;
    this.top = top;
    return top;
  }
}
