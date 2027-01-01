/**
 * The roster pane's own text and the drawing of its list window. Everything is a
 * pure function of values passed in; which window to draw is the viewport's
 * decision, and which rows may act is the interaction's.
 */
import { visibleWidth } from "pi-session-host-tui";

import { wrapRow } from "./sidebar-pane-support";
import { rosterEntryLines, type RosterEntryLook, type RosterPaint } from "./sidebar-roster-card";
import { isSessionRosterEntry, sessionListTailKey, type RosterEntry } from "./sidebar-roster-rows";
import type { SidebarMainOwnerKey } from "./sidebar-roster-types";
import type { DrawnEntry, ListedEntry } from "./sidebar-roster-viewport";
import type { SidebarScrollbarGeometry } from "./sidebar-scrollbar";
import type { SidebarThemeRole } from "./sidebar-theme";

export const ROSTER_MIN_COLS = 12;
export const ROSTER_MIN_ROWS = 4;

/**
 * The end-of-list marker occupies one row the list window already leaves blank
 * below the drawn cards, so it marks the real session-list end while the
 * unchanged host action rows keep their own rows.
 */
const INSERTION_MARKER_END = "v>> end of sessions";
/**
 * The #613 scrollbar glyphs, drawn in ONE terminal column inside the roster
 * pane. They are the same three glyphs the pinned Pi chat scrollbar uses:
 * a light box for the track, a heavy box for an idle thumb, and a full block
 * for the thumb the operator is actually holding. The colour of each comes from
 * the host's own palette; the glyphs themselves are not themeable and carry no
 * meaning beyond "this is the track and this is where you are in it".
 */
const SCROLLBAR_TRACK_GLYPH = "\u2502";
const SCROLLBAR_THUMB_GLYPH = "\u2503";
const SCROLLBAR_ACTIVE_THUMB_GLYPH = "\u2588";

/**
 * The Sessions title. With remote cards in the roster it also shows a total:
 * local sessions plus remote ones not marked `[stale]`. It counts every entry,
 * not the drawn window; `local` is what Main reported. A pane too narrow for the total keeps the local count.
 */
export function rosterHeader(local: number, entries: readonly RosterEntry[], cols: number): string {
  const localOnly = ` Sessions (${local}) `;
  const remotes = entries.filter((entry) => entry.kind === "remote");
  if (remotes.length === 0) return localOnly;
  const total = local + remotes.filter((entry) => entry.remote?.rosterState === "current").length;
  const header = ` Sessions (${local} local, ${total} total) `;
  return visibleWidth(header) <= cols ? header : localOnly;
}

/** Which of the roster's keys the footer may advertise right now. */
export interface RosterKeys {
  readonly toggleLabel: string;
  readonly returnLabel: string;
  /** The roster has the keyboard, so its row keys actually act. */
  readonly navigating: boolean;
  /** `e` would be honoured for the highlighted card. */
  readonly canEdit: boolean;
  readonly canExpand: boolean;
}

/**
 * The footer's hint segments. The move key is its own segment because it is
 * advertised only when it is affordable; it sits with the other row-target
 * actions so it never reorders or displaces another hint. The return chord
 * focuses Main's existing owner and never activates the highlighted row.
 */
export function rosterHints(keys: RosterKeys, withMoveKey: boolean): string[] {
  const { navigating } = keys;
  return [
    `${keys.toggleLabel} toggle`,
    "enter open",
    // An ineligible card shows no Edit affordance it cannot honour.
    ...(navigating && keys.canEdit ? ["e edit name"] : []),
    ...(navigating ? ["d stop/remove"] : []),
    ...(withMoveKey ? ["m move"] : []),
    "esc hide",
    "q quit",
    ...(navigating && keys.canExpand ? ["space expand"] : []),
    ...(navigating ? [`${keys.returnLabel.toLowerCase()} main`] : []),
  ];
}

/** The hints that replace the row actions while the keyboard carries a card. */
export function rosterMoveHints(keys: RosterKeys): string[] {
  return [
    `${keys.toggleLabel} toggle`,
    "up/down place",
    "enter drop",
    "esc cancel",
    ...(keys.navigating ? [`${keys.returnLabel.toLowerCase()} main`] : []),
  ];
}

/** One list window to draw. */
export interface RosterListFrame {
  readonly list: readonly ListedEntry[];
  readonly top: number;
  readonly cols: number;
  /** Pane row the window starts at, and its row budget. */
  readonly listStart: number;
  readonly listRows: number;
  readonly selectedIndex: number;
  readonly navigating: boolean;
  readonly isCollapsed: (entry: RosterEntry) => boolean;
  readonly movingKey: string | undefined;
  /** Where the carried card would land: beside a card, or at the end of the sessions. */
  readonly drop: { readonly key: string; readonly placement: "before" | "after"; readonly atEnd: boolean } | undefined;
  readonly mainOwner: SidebarMainOwnerKey | undefined;
  readonly scrollbar: SidebarScrollbarGeometry | undefined;
  readonly thumbHeld: boolean;
  readonly paint: RosterPaint;
}

/**
 * Draws the window's complete entries and, when the list overflows, the lane in
 * its last column. A clipped card would misrepresent its status, so the first
 * entry that does not fit ends the window. `entries` is the exact hit map of
 * what these lines show.
 */
export function drawRosterList(frame: RosterListFrame): {
  readonly lines: string[];
  readonly entries: ReadonlyMap<string, DrawnEntry>;
} {
  const { list, listRows, scrollbar, drop, paint } = frame;
  // The last column belongs to the track whenever one is painted. Nothing else
  // moves: no entry is hidden or capped to manufacture the overflow.
  const cols = scrollbar === undefined ? frame.cols : frame.cols - 1;
  const lines: string[] = [];
  const entries = new Map<string, DrawnEntry>();
  let lastSession: RosterEntry | undefined;
  for (let index = frame.top; index < list.length; index += 1) {
    const { entry } = list[index];
    const look: RosterEntryLook = {
      cols,
      selected: index === frame.selectedIndex,
      navigating: frame.navigating,
      collapsed: frame.isCollapsed(entry),
      moving: entry.key === frame.movingKey,
      insertion: drop !== undefined && !drop.atEnd && drop.key === entry.key ? drop.placement : undefined,
      mainOwner: frame.mainOwner,
      paint,
    };
    const entryLines = rosterEntryLines(entry, look);
    if (lines.length + entryLines.length > listRows) break;
    entries.set(entry.key, { row: frame.listStart + lines.length, height: entryLines.length, entry });
    lines.push(...entryLines);
    if (isSessionRosterEntry(entry)) lastSession = entry;
  }
  // The end marker is drawn only when the last drawn session card really is the
  // end of the session list, so a remainder under a clipped card of an
  // overflowing window never claims to be the end. It replaces blank padding,
  // and the hit map keeps reporting that row as blank space.
  if (drop?.atEnd === true && lastSession !== undefined && lines.length < listRows
    && sessionListTailKey(list.map(({ entry }) => entry)) === lastSession.key) {
    lines.push(wrapRow(INSERTION_MARKER_END, cols));
  }
  if (scrollbar === undefined) return { lines, entries };
  // The track spans the whole list window — the drawn cards and the blank
  // remainder below them — and never a header, notice, or footer row.
  while (lines.length < listRows) lines.push(wrapRow("", cols));
  const thumbStart = scrollbar.thumbTop - scrollbar.trackTop;
  const thumbGlyph = frame.thumbHeld ? SCROLLBAR_ACTIVE_THUMB_GLYPH : SCROLLBAR_THUMB_GLYPH;
  return {
    lines: lines.map((line, row) => line + (row >= thumbStart && row < thumbStart + scrollbar.thumbHeight
      ? scrollbarCell(thumbGlyph, "scrollbarThumb", paint)
      : scrollbarCell(SCROLLBAR_TRACK_GLYPH, "scrollbarTrack", paint))),
    entries,
  };
}

/**
 * One painted scrollbar cell: a single terminal column carrying exactly one
 * generated role sequence between explicit resets, so it composes with the
 * row it is appended to and never leaks a style past its own cell.
 */
function scrollbarCell(glyph: string, role: SidebarThemeRole, paint: RosterPaint): string {
  return `\x1b[0m${paint(role)}${glyph}\x1b[0m`;
}
