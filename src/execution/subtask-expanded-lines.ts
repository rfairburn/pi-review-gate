import type { SubtaskExpandedRendererTheme } from "./subtask-result-expanded";

/**
 * No presentation-side content cap: expanded rendering is complete. The only
 * width handling is row wrapping — every character of every returned line
 * reaches the display, split into width-safe rows without dropping or
 * compacting any character.
 */

/** Terminal display width of one code point (cell count, not UTF-16 units):
 * East Asian Wide/Fullwidth characters and default-emoji-presentation
 * characters (Unicode's Emoji_Presentation property, e.g. 🚀) occupy two
 * cells, combining marks and zero-width joiners occupy none, everything else
 * one. Ordinary returned evidence can carry CJK text or emoji, so clipping
 * must measure cells — a hand-picked range table alone misses emoji that
 * gained default-wide presentation later.
 */
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;

function codePointWidth(code: number): number {
  if (code === 0x200b
    || code === 0x200c
    || code === 0x200d
    || code === 0xfeff
    || (code >= 0x0300 && code <= 0x036f) // combining diacritical marks
    || (code >= 0xfe00 && code <= 0xfe0f)) { // variation selectors
    return 0;
  }
  if (EMOJI_PRESENTATION.test(String.fromCodePoint(code))) return 2;
  if ((code >= 0x1100 && code <= 0x115f) // Hangul Jamo
    || (code >= 0x2e80 && code <= 0x303e) // CJK radicals, symbols, punctuation
    || (code >= 0x3041 && code <= 0x33ff) // Hiragana..CJK compatibility
    || (code >= 0x3400 && code <= 0x4dbf) // CJK ext A
    || (code >= 0x4e00 && code <= 0x9fff) // CJK unified
    || (code >= 0xa000 && code <= 0xa4cf) // Yi
    || (code >= 0xac00 && code <= 0xd7a3) // Hangul syllables
    || (code >= 0xf900 && code <= 0xfaff) // CJK compatibility ideographs
    || (code >= 0xfe10 && code <= 0xfe19)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60) // fullwidth forms
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1f64f) // emoji pictographs
    || (code >= 0x1f900 && code <= 0x1f9ff)
    || (code >= 0x20000 && code <= 0x3fffd)) { // CJK ext B+
    return 2;
  }
  return 1;
}

/** Display width of a string in terminal cells. */
function displayWidth(text: string): number {
  let width = 0;
  for (const character of text) {
    width += codePointWidth(character.codePointAt(0)!);
  }
  return width;
}

export interface ExpandedLine {
  text: string;
  color?: string;
  bold?: boolean;
  /** True to preserve the text's own whitespace when wrapping. */
  preserve?: boolean;
}

export class LineBuilder {
  private readonly lines: ExpandedLine[] = [];

  add(text: string, color?: string, bold = false): void {
    this.lines.push({ text, color, bold });
  }

  /** Adds a line whose whitespace is significant (submitted text, deep-read
   * chunk content, delivered continuations). */
  addPreserved(text: string, color?: string): void {
    this.lines.push({ text, color, preserve: true });
  }

  label(text: string): void {
    this.add(text, "accent");
  }

  heading(text: string): void {
    this.add(text, "toolTitle", true);
  }

  build(): ExpandedLine[] {
    return this.lines;
  }
}

/** Wraps one plain (unstyled) line into width-safe display rows without
 * dropping or altering any character: no whitespace compaction, no ellipsis.
 * Zero or negative budgets yield a single empty row (a narrow row still renders). */
function wrapByDisplayCells(value: string, cells: number): string[] {
  if (cells <= 0) return [""];
  if (displayWidth(value) <= cells) return [value];
  const rows: string[] = [];
  let row = "";
  let used = 0;
  for (const character of value) {
    const width = codePointWidth(character.codePointAt(0)!);
    if (width > cells) {
      // A single code point wider than the row cannot fit anywhere: emit it
      // alone rather than dropping it or looping.
      if (row) rows.push(row);
      rows.push(character);
      row = "";
      used = 0;
      continue;
    }
    if (used + width > cells) {
      rows.push(row);
      row = "";
      used = 0;
    }
    row += character;
    used += width;
  }
  if (row || rows.length === 0) rows.push(row);
  return rows;
}

/** Text-component contract shared with the other tool renderers. Every line is
 * rendered losslessly: logical lines are split on their own newlines and each
 * segment is wrapped into width-safe display rows without compacting,
 * trimming, or dropping any character — acceptance criteria, queries,
 * previews, outcomes, and submitted text keep their exact whitespace. Long
 * lines wrap; nothing is clipped. */
export function expandedComponent(lines: readonly ExpandedLine[], theme: SubtaskExpandedRendererTheme) {
  return {
    render: (width: number): string[] => {
      const bounded = Math.max(0, Math.min(width, width - 2));
      const rows: string[] = [];
      for (const line of lines) {
        const wrapped = line.text.split("\n").flatMap((text) => wrapByDisplayCells(text, bounded));
        for (const row of wrapped) {
          if (line.color === undefined && !line.bold) rows.push(row);
          else rows.push(theme.fg(line.color ?? "toolTitle", line.bold ? theme.bold(row) : row));
        }
      }
      return rows;
    },
    invalidate() {},
  };
}
