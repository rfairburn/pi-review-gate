/**
 * Stateless presentation for the Saved conversation pane's list/body states,
 * final frame assembly, chrome, geometry, rows, details, query lines, and key
 * hints. The controller retains native Input ownership, scrolling, controller
 * state, draw-derived identity, and authority; this module receives rendered
 * native rows, key lists, display values, and a narrow paint seam instead of
 * calling into the controller.
 */
import { CURSOR_MARKER, truncateToWidth, visibleWidth } from "pi-session-host-tui";

import type { SidebarSavedRow } from "./sidebar";
import { blankLines, wrapBoundedField, wrapHintLines, wrapRow } from "./sidebar-pane-support";
import { sanitizeBounded } from "./sidebar-text";

export const SAVED_CAPTION_MAX_CODEPOINTS = 256;
const MAX_SAVED_QUERY_DISPLAY_CODEPOINTS = 4096;
/** Bounded recorded-workspace (cwd) display limit; the raw catalog keeps the full value for admission. */
export const SAVED_WORKSPACE_MAX_CODEPOINTS = 4096;
/** Fixed reserved details-area height between the saved list and the footer. */
const SAVED_DETAILS_ROWS = 3;
const SAVED_HEADER = " Saved conversations ";
const SAVED_HOST_PREFIX = "Host: ";

/** The narrow host styling seam used while the view draws a frame. */
export type SavedViewPaint = (role: "selected" | "hint") => string;

/** One controller-projected Saved list/body item. */
type SavedListBodyItem =
  | { readonly kind: "row"; readonly row: SidebarSavedRow; readonly selected: boolean }
  | { readonly kind: "placeholder"; readonly selected: boolean }
  | { readonly kind: "loading" }
  | { readonly kind: "empty"; readonly query: string; readonly issueCount: number }
  | { readonly kind: "remote-unavailable"; readonly message: string }
  | { readonly kind: "not-loaded" };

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

/** The query row is below the optional Host row. */
export function savedQueryRow(hostLine: boolean): number {
  return hostLine ? 2 : 1;
}

/** Deduplicate and wrap the pane's bounded notices. */
export function savedNoticeLines(
  notices: readonly (string | undefined)[],
  cols: number,
): string[] | undefined {
  const unique = notices.filter((message, index, all): message is string =>
    message !== undefined && all.indexOf(message) === index);
  return unique.length === 0 ? [] : wrapHintLines(unique.map((message) => `! ${message}`), cols);
}

/** Wrap the catalog-issue notice when issues were reported. */
function savedIssueLines(issueCount: number, cols: number): string[] | undefined {
  return issueCount > 0
    ? wrapHintLines([`${issueCount} catalog issue(s) not shown`], cols)
    : [];
}

interface SavedPaneLayout {
  readonly header: string;
  readonly listRows: number;
  readonly footerLines: readonly string[];
  readonly noticeLines: readonly string[];
  readonly issueLines: readonly string[];
}

/** Return the complete Saved chrome and list budget, or undefined when it cannot fit. */
export function savedPaneLayout(
  cols: number,
  rows: number,
  hostLine: boolean,
  footerLines: readonly string[] | undefined,
  noticeLines: readonly string[] | undefined,
  issueCount: number,
): SavedPaneLayout | undefined {
  const issueLines = savedIssueLines(issueCount, cols);
  if (footerLines === undefined || noticeLines === undefined || issueLines === undefined
    || visibleWidth(SAVED_HEADER) > cols) return undefined;
  const fixedRows = savedQueryRow(hostLine) + 1 + SAVED_DETAILS_ROWS
    + noticeLines.length + issueLines.length + footerLines.length;
  const listRows = rows - fixedRows;
  if (listRows < 1) return undefined;
  return { header: SAVED_HEADER, listRows, footerLines, noticeLines, issueLines };
}

/** Build the Host row's clipped text and its drawn value span. */
export function savedHostRow(
  focused: boolean,
  label: string,
  cols: number,
): {
  readonly text: string;
  readonly valueStart: number;
  readonly valueEnd: number;
} {
  const prefix = focused ? `> ${SAVED_HOST_PREFIX}` : `  ${SAVED_HOST_PREFIX}`;
  const prefixWidth = Math.min(visibleWidth(prefix), cols - 1);
  const available = Math.max(1, cols - prefixWidth);
  const value = truncateToWidth(`[ ${label} ]`, available, "...", true);
  return {
    text: `${prefix}${value}`,
    valueStart: prefixWidth,
    valueEnd: prefixWidth + Math.max(1, visibleWidth(value)),
  };
}

/**
 * Pure visible-window top shared by local rendering and remote retention.
 * Callers retain their existing listRows normalization; the controller alone
 * writes the returned top to savedListTop.
 */
export function savedVisibleTop(
  listTop: number,
  selectedIndex: number,
  listRows: number,
  count: number,
): number {
  const maxTop = Math.max(0, count - 1);
  let top = Math.min(Math.max(listTop, 0), maxTop);
  if (selectedIndex < top) {
    top = selectedIndex;
  } else if (selectedIndex >= top + listRows) {
    top = selectedIndex - listRows + 1;
  }
  return top;
}

/**
 * The fixed details area for one highlighted saved row: the conversation
 * caption and its EXACT recorded workspace, wrapped within the reserved
 * rows. A missing recorded workspace renders as unavailable, never a
 * current-workspace guess. Display only; it never feeds admission.
 */
function savedDetails(row: SidebarSavedRow | undefined, cols: number): string[] {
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

/** Build one Saved row's text; the view adds its selected paint lazily. */
function savedRowText(row: SidebarSavedRow, selected: boolean, cols: number): string {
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

/**
 * Project one already-authorized Saved list/body item. The controller chooses
 * the state and performs any visible-row iteration; this module owns the text,
 * wrapping, and lazy selected paint without inspecting controller state.
 */
export function savedListLine(
  item: SavedListBodyItem,
  cols: number,
  paint: SavedViewPaint,
): string {
  let text: string;
  let selected = false;
  if (item.kind === "row") {
    text = savedRowText(item.row, item.selected, cols);
    selected = item.selected;
  } else if (item.kind === "placeholder") {
    text = `${item.selected ? "> " : "  "}loading...`;
    selected = item.selected;
  } else if (item.kind === "loading") {
    text = " Loading saved conversations... ";
  } else if (item.kind === "empty") {
    text = item.query.trim().length > 0
      ? " No matching saved conversations "
      : item.issueCount > 0 ? " No conversations could be listed " : " No saved conversations ";
  } else if (item.kind === "remote-unavailable") {
    text = ` ${item.message} `;
  } else {
    text = " Not loaded; edit the query or choose the host again ";
  }
  return wrapRow(text, cols, selected ? paint("selected") : undefined);
}

/** Append the fixed tail to the drawn prefix without changing its row positions. */
export function appendSavedPaneTail(
  lines: string[],
  layout: SavedPaneLayout,
  cols: number,
  rows: number,
  listRowsUsed: number,
  selectedRow: SidebarSavedRow | undefined,
  paint: SavedViewPaint,
): void {
  const { listRows, noticeLines, issueLines, footerLines } = layout;
  lines.push(...blankLines(Math.max(0, listRows - listRowsUsed)));
  for (const detailLine of savedDetails(selectedRow, cols)) {
    lines.push(wrapRow(detailLine, cols));
  }
  for (const noticeLine of noticeLines) lines.push(wrapRow(noticeLine, cols));
  for (const issueLine of issueLines) lines.push(wrapRow(issueLine, cols));
  lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
  for (const footerLine of footerLines) {
    lines.push(wrapRow(footerLine, cols, paint("hint")));
  }
}
