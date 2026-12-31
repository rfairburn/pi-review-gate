/**
 * Pure row drawing, wrapping, printable-key, hit geometry, and menu-row helpers
 * shared by the session-host sidebar and the panes it hosts. No state, no I/O,
 * and no import of the sidebar.
 */
import { decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth } from "pi-session-host-tui";

import type { SessionHostFieldRender } from "./field-editor";
import { asHostKeyId } from "./host-shortcuts";
import { sanitizeBounded } from "./sidebar-text";

/** Splits text into the grapheme clusters its wrapping keeps whole. */
export const detailGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * One row of the Settings submenu, the Theme pane, or the Logging pane. All are host-owned
 * menus: every label is fixed, bounded text its pane owns, and a row names
 * an existing capability rather than a new one.
 */
export interface SettingsPaneRow {
  readonly key: string;
  readonly text: string;
  /** True for the row marking the current value (the active appearance). */
  readonly current?: boolean;
}

/** One settings menu row paired with the pane row it was actually drawn on. */
export interface DisplayedSettingsRow {
  readonly paneRow: number;
  readonly row: SettingsPaneRow;
}

/** Row identity and drawn wording: a changed label never reuses an old map. */
export function sameSettingsPaneRow(a: SettingsPaneRow, b: SettingsPaneRow): boolean {
  return a.key === b.key && a.text === b.text;
}

/**
 * Standard Shift+Tab, as the pinned matcher identifies it. The canonical xterm
 * back-tab packet is accepted as the same gesture because that legacy encoding
 * carries no modifier bits, exactly like the sidebar's ordinary F-key packets.
 */
export function matchesShiftTab(data: string): boolean {
  return matchesKey(data, asHostKeyId("shift+tab")) || data === "\x1b[Z";
}

/** Printable text of one chunk: Kitty CSI-u decoding or a single byte. */
export function printableOf(data: string): string | undefined {
  const kitty = decodeKittyPrintable(data);
  if (kitty !== undefined) {
    const sanitized = sanitizeBounded(kitty, 1);
    return sanitized.length === 1 ? sanitized : undefined;
  }
  if (data.length === 1) {
    const code = data.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
      return data;
    }
  }
  return undefined;
}

/** Wraps one padded pane row with explicit SGR reset boundaries. */
export function wrapRow(text: string, cols: number, sgr?: string): string {
  const padded = truncateToWidth(text, cols, "...", true);
  return sgr === undefined
    ? `\x1b[0m${padded}\x1b[0m`
    : `\x1b[0m${sgr}${padded}\x1b[0m`;
}

/**
 * Word-wraps generated hint segments into lines of at most `cols` visible
 * width, separated by " | ". Hints are never ellipsized: a segment that does
 * not fit moves whole to the next line, and only a segment wider than the
 * pane is word-wrapped. Returns undefined when even one word cannot fit, so
 * callers fall back to the truthful too-small pane instead of half-hints.
 */
export function wrapHintLines(segments: readonly string[], cols: number, separator = " | "): string[] | undefined {
  const lines: string[] = [];
  let current = "";
  for (const segment of segments) {
    if (visibleWidth(segment) > cols) {
      // Wider than the pane as a unit: it starts its own line and word-wraps,
      // so hint separators are never lost or merged.
      if (current !== "") {
        lines.push(current);
        current = "";
      }
      for (const word of segment.split(" ")) {
        if (word.length === 0) continue;
        if (visibleWidth(word) > cols) return undefined;
        const candidate = current === "" ? word : `${current} ${word}`;
        if (visibleWidth(candidate) <= cols) {
          current = candidate;
        } else {
          lines.push(current);
          current = word;
        }
      }
      continue;
    }
    const candidate = current === "" ? segment : `${current}${separator}${segment}`;
    if (visibleWidth(candidate) <= cols) {
      current = candidate;
    } else {
      lines.push(current);
      current = segment;
    }
  }
  if (current !== "") lines.push(current);
  return lines.length > 0 ? lines : [""];
}

/** Word-wraps each sentence onto its own lines; undefined when a word cannot fit. */
export function wrapSentenceLines(sentences: readonly string[], cols: number): string[] | undefined {
  const lines: string[] = [];
  for (const sentence of sentences) {
    const wrapped = wrapHintLines([sentence], cols);
    if (wrapped === undefined) return undefined;
    lines.push(...wrapped);
  }
  return lines;
}

/** Wrap without clipping: undefined means the complete value cannot be shown. */
export function wrapExactField(text: string, cols: number, maxLines: number): string[] | undefined {
  if (cols < 1 || maxLines < 1) return undefined;
  const lines: string[] = [];
  let line = "";
  let width = 0;
  for (const grapheme of detailGraphemes.segment(text)) {
    const graphemeWidth = visibleWidth(grapheme.segment);
    if (graphemeWidth > cols) return undefined;
    if (width + graphemeWidth > cols) {
      lines.push(line);
      if (lines.length >= maxLines) return undefined;
      line = "";
      width = 0;
    }
    line += grapheme.segment;
    width += graphemeWidth;
  }
  lines.push(line);
  return lines.length <= maxLines ? lines : undefined;
}

export function blankLines(count: number): string[] {
  return Array.from({ length: count }, () => "");
}

/**
 * Column-safe wrapping of one bounded field into at most `maxLines` rows of
 * visible width `cols`. Grapheme clusters (including spaces and wide Unicode)
 * are preserved in order; a token longer than a row is split across rows
 * rather than immediately ellipsized. When the content overflows the reserved
 * rows, the last row carries an explicit truncation marker instead of silently
 * dropping text.
 */
export function wrapBoundedField(text: string, cols: number, maxLines: number): string[] {
  const lines: string[] = [];
  let current = "";
  let truncated = false;
  for (const { segment: char } of detailGraphemes.segment(text)) {
    if (lines.length >= maxLines) {
      truncated = true;
      break;
    }
    const candidate = current + char;
    if (visibleWidth(candidate) <= cols) {
      current = candidate;
    } else {
      lines.push(current);
      current = char; // preserve the character (including spaces) on the new row
      if (lines.length >= maxLines) {
        truncated = true;
        break;
      }
    }
  }
  if (current !== "") {
    if (lines.length < maxLines) lines.push(current);
    else truncated = true;
  }
  if (truncated && lines.length > 0) {
    const last = lines[lines.length - 1];
    const base = truncateToWidth(last, Math.max(1, cols - 3), "", true);
    lines[lines.length - 1] = `${base}...`;
  }
  while (lines.length < maxLines) lines.push("");
  return lines.slice(0, maxLines);
}

/**
 * The rows one labeled native field occupies, in pane order.
 *
 * The label belongs beside the field's editable body row, which the field
 * adapter reports from the pinned Editor's own layout contract: the public
 * Editor renders its top border first and its editable rows after it, so the
 * body row is structural and never the caret. The label therefore stays put
 * while the caret moves within the field or a value wraps over several rows.
 * Every other row keeps the same-width gutter, so the value column, the native
 * cursor geometry, the Editor's clipping, and its tiny-pane refusal stay exactly
 * as the field rendered them. All session-host field panes (New/Edit, Host
 * shortcuts, and the Network listen/Add-destination editors) place their label
 * through this one seam instead of assuming row 0.
 *
 * A frame whose row budget never reaches the Editor's body row returns
 * undefined: callers keep their existing truthful too-small refusal rather than
 * labelling a border row or forcing out-of-range native geometry into range.
 */
export function labeledFieldRows(
  frame: SessionHostFieldRender,
  rowCount: number,
  prefix: string,
  prefixWidth: number,
  cols: number,
): string[] | undefined {
  const bodyRow = frame.contentRow;
  if (!Number.isSafeInteger(bodyRow) || bodyRow < 0 || bodyRow >= rowCount) return undefined;
  const gutter = " ".repeat(prefixWidth);
  const rows: string[] = [];
  for (let index = 0; index < rowCount; index += 1) {
    const source = frame.lines[index] ?? "";
    rows.push(wrapRow(index === bodyRow ? `${prefix}${source}` : `${gutter}${source}`, cols));
  }
  return rows;
}

export function validHitGeometry(column: number, row: number, cols: number, rows: number): boolean {
  return Number.isSafeInteger(column) && column >= 0 && Number.isSafeInteger(row) && row >= 0
    && Number.isSafeInteger(cols) && cols > 0 && column < cols
    && Number.isSafeInteger(rows) && rows > 0 && row < rows;
}
