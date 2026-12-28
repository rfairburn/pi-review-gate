/** Shared text wrapping for the ApplyPatch and tool-discovery result views. */

import { visibleLineWidth, wrapAnsiAwareRows } from "./presentation-hints";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * Word-boundary wrapping for one already-encoded display line (no ANSI).
 *
 * Added for the tool-protection audit rows (#547): a hard character break in
 * the middle of a word made the gate's own status rows unreadable, while the
 * native tool rows around them reflow at word boundaries. Breaking happens at
 * whitespace; a token wider than the width still has to be broken (the
 * unavoidable long-token behavior of {@link wrapPreserving}), and no non-space
 * character is ever dropped. Whitespace that lands on a break is not carried
 * to the start of the next row, exactly like the host's own wrapping, so no
 * row exceeds the width; leading indentation of the line itself is preserved.
 *
 * Cells, not code points: the per-token measurement and the accumulated row
 * width both use the shared host-aware {@link visibleLineWidth} (the running
 * Pi host's own pi-tui `visibleWidth`, with the shared conservative count only
 * when no host measurement is resolvable), and an oversized token is split
 * with the shared {@link wrapAnsiAwareRows} (the host's own ANSI-aware and
 * grapheme-aware `wrapTextWithAnsi`). The rows produced here are measured and
 * padded downstream by the same host helpers, so a wide-emoji auditor reason —
 * one `✅` counts one cell in a code-point count and two cells in the host —
 * can never emit a row wider than the card and trip the host's width guard.
 * No second width algorithm is introduced.
 *
 * The ApplyPatch and tool-discovery result views use {@link wrapPreserving}
 * instead, which keeps the whitespace at a break.
 */
export function wrapAtWordBoundaries(value: string, width: number): string[] {
  if (value.length === 0) return [""];
  if (width <= 0) return [value];
  const rows: string[] = [];
  let current = "";
  let currentWidth = 0;
  const endRow = (): void => {
    if (current.length > 0) rows.push(current.trimEnd());
    current = "";
    currentWidth = 0;
  };
  for (const token of value.split(/(\s+)/)) {
    if (token.length === 0) continue;
    const tokenWidth = visibleLineWidth(token);
    if (tokenWidth === 0) {
      // Zero-width run (combining marks only): keep it attached to the row.
      current += token;
      continue;
    }
    if (/\s/.test(token[0]!)) {
      // Whitespace run. Never start a continuation row with it, but keep the
      // line's own leading indentation on the first row.
      if (currentWidth === 0 && rows.length > 0) continue;
      current += token;
      currentWidth += tokenWidth;
      continue;
    }
    if (tokenWidth > width) {
      if (currentWidth > 0) endRow();
      // The host's own ANSI-aware, grapheme-aware splitter: its pieces fit the
      // width by the host's own measurement, and a multi-code-point emoji
      // grapheme is never broken apart.
      const pieces = wrapAnsiAwareRows(token, width);
      for (let index = 0; index < pieces.length - 1; index += 1) rows.push(pieces[index]!);
      current = pieces[pieces.length - 1]!;
      currentWidth = visibleLineWidth(current);
      continue;
    }
    if (currentWidth > 0 && currentWidth + tokenWidth > width) endRow();
    current += token;
    currentWidth += tokenWidth;
  }
  if (current.length > 0) rows.push(current.trimEnd());
  return rows.length > 0 ? rows : [""];
}

/**
 * Cells one grapheme cluster can take. The host counts a joined emoji sequence
 * as one emoji, but some terminals draw each part, so the wider count is used.
 */
function clusterWidth(cluster: string): number {
  const joined = visibleLineWidth(cluster);
  if (cluster.length === 1) return joined;
  let parts = 0;
  for (const character of cluster) parts += visibleLineWidth(character);
  return Math.max(joined, parts);
}

/**
 * Wraps without clipping: every character remains in the returned rows, and
 * whitespace at a break is kept. Rows are measured in terminal cells with the
 * shared host-aware {@link visibleLineWidth}. A grapheme cluster is split only
 * when it is wider than a whole row; a single character that is wider than
 * `width` still gets a row of its own.
 */
export function wrapPreserving(value: string, width: number): string[] {
  if (value.length === 0) return [""];
  if (width <= 0) return [value];
  const rows: string[] = [];
  // Printable ASCII is one cell per character: no measuring needed.
  if (PRINTABLE_ASCII.test(value)) {
    for (let start = 0; start < value.length; start += width) rows.push(value.slice(start, start + width));
    return rows;
  }
  let current = "";
  let currentWidth = 0;
  const append = (text: string, cells: number): void => {
    if (current.length > 0 && cells > 0 && currentWidth + cells > width) {
      rows.push(current);
      current = "";
      currentWidth = 0;
    }
    current += text;
    currentWidth += cells;
  };
  for (const { segment } of graphemes.segment(value)) {
    const cells = clusterWidth(segment);
    if (cells <= width) append(segment, cells);
    else for (const character of segment) append(character, visibleLineWidth(character));
  }
  rows.push(current);
  return rows;
}
