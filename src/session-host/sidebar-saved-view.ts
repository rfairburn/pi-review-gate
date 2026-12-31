/**
 * Stateless presentation for Saved conversation rows, details, query lines,
 * and key hints. The controller retains native Input ownership, scrolling,
 * layout, and authority; this module receives rendered native rows and key
 * lists instead of calling into the controller.
 */
import { CURSOR_MARKER, truncateToWidth, visibleWidth } from "pi-session-host-tui";

import type { SidebarSavedRow } from "./sidebar";
import { blankLines, wrapBoundedField, wrapRow } from "./sidebar-pane-support";
import { sanitizeBounded } from "./sidebar-text";

export const SAVED_CAPTION_MAX_CODEPOINTS = 256;
const MAX_SAVED_QUERY_DISPLAY_CODEPOINTS = 4096;
/** Bounded recorded-workspace (cwd) display limit; the raw catalog keeps the full value for admission. */
export const SAVED_WORKSPACE_MAX_CODEPOINTS = 4096;
/** Fixed reserved details-area height between the saved list and the footer. */
export const SAVED_DETAILS_ROWS = 3;

/** Project an already-rendered native query row without owning the Input. */
export function projectSavedQueryLine(
  rendered: readonly string[],
  cols: number,
  row = 1,
): {
  readonly line: string;
  readonly cursor: { column: number; row: number };
  /** The native Input row exactly as rendered, when its columns survived display sanitizing unchanged. */
  readonly mouseSource?: string;
} {
  const source = rendered[0] ?? "";
  const markerIndex = source.indexOf(CURSOR_MARKER);
  const beforeMarker = markerIndex >= 0 ? source.slice(0, markerIndex) : source;
  const safeBefore = sanitizeBounded(beforeMarker, MAX_SAVED_QUERY_DISPLAY_CODEPOINTS);
  const withoutMarker = source.split(CURSOR_MARKER).join("");
  const safeLine = sanitizeBounded(withoutMarker, MAX_SAVED_QUERY_DISPLAY_CODEPOINTS);
  // A pointer column means the same cell to the native Input only when
  // display sanitizing removed no visible cell from its single row.
  const columnsPreserved = rendered.length === 1 && visibleWidth(safeLine) === visibleWidth(withoutMarker)
    && visibleWidth(safeLine) <= cols;
  return {
    ...(columnsPreserved ? { mouseSource: source } : {}),
    line: wrapRow(safeLine, cols),
    cursor: {
      column: Math.min(visibleWidth(safeBefore), cols - 1),
      row,
    },
  };
}

/** Format a non-empty native key list; the controller owns the fallback. */
export function formatSavedKeyHint(keys: readonly string[]): string {
  return keys.map((key) => key === "escape" ? "esc" : key).join("/");
}

/**
 * The fixed details area for one highlighted saved row: the conversation
 * caption and its EXACT recorded workspace, wrapped within the reserved
 * rows. A missing recorded workspace renders as unavailable, never a
 * current-workspace guess. Display only; it never feeds admission.
 */
export function savedDetails(row: SidebarSavedRow | undefined, cols: number): string[] {
  if (row === undefined) {
    return blankLines(SAVED_DETAILS_ROWS);
  }
  const caption = sanitizeBounded(row.caption, SAVED_CAPTION_MAX_CODEPOINTS);
  const workspace = row.cwd !== undefined
    ? sanitizeBounded(row.cwd, SAVED_WORKSPACE_MAX_CODEPOINTS)
    : "workspace unavailable";
  // Reserve independent capacity for each field so a long multiword caption
  // cannot consume every row and hide the workspace (and vice versa). The
  // caption gets one row; the workspace gets the remaining rows with
  // column-safe wrapping that splits long path tokens across rows.
  const captionLines = wrapBoundedField(caption, cols, 1);
  const workspaceLines = wrapBoundedField(workspace, cols, SAVED_DETAILS_ROWS - 1);
  return [...captionLines, ...workspaceLines];
}

/** Build one Saved row's text; the controller adds its selected paint lazily. */
export function savedRowText(row: SidebarSavedRow, selected: boolean, cols: number): string {
  const marker = selected ? "> " : "  ";
  const markerWidth = visibleWidth(marker);
  const caption = sanitizeBounded(row.caption, SAVED_CAPTION_MAX_CODEPOINTS);
  let text: string;
  if (row.cwd !== undefined) {
    // One single line per entry: caption and recorded workspace summaries,
    // each fairly bounded and visibly ellipsized. The caption stays the
    // row's leading identity so picker witnesses keep matching.
    const separator = " | ";
    const available = Math.max(0, cols - markerWidth - visibleWidth(separator));
    const captionWidth = Math.floor(available / 2);
    const cwdWidth = Math.max(0, available - captionWidth);
    const cwd = sanitizeBounded(row.cwd, SAVED_WORKSPACE_MAX_CODEPOINTS);
    const visibleCaption = captionWidth > 0 ? truncateToWidth(caption, captionWidth, "...", true) : "";
    const visibleCwd = cwdWidth > 0 ? truncateToWidth(cwd, cwdWidth, "...", true) : "";
    text = `${marker}${visibleCaption}${separator}${visibleCwd}`;
  } else {
    // No recorded workspace: caption only, never a fabricated default.
    const labelWidth = Math.max(0, cols - markerWidth);
    const visibleLabel = labelWidth > 0 ? truncateToWidth(caption, labelWidth, "...", true) : "";
    text = `${marker}${visibleLabel}`;
  }
  return text;
}
