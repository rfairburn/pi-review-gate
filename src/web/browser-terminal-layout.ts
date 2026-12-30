/** Terminal-width line wrapping private to the Browser* result renderer. */
export function wrapLine(value: string, width: number): string[] {
  const physicalLines = value.split(/\r\n|[\n\r\u2028\u2029]/u);
  const chunks: string[] = [];
  for (const physicalLine of physicalLines) chunks.push(...wrapPhysicalLine(physicalLine, width));
  return chunks;
}

function wrapPhysicalLine(value: string, width: number): string[] {
  if (value.length === 0) return [""];
  const chunks: string[] = [];
  let current = "";
  let currentWidth = 0;
  for (const rawGrapheme of graphemes(value)) {
    const grapheme = rawGrapheme === "\t" ? " " : rawGrapheme;
    const graphemeWidth = graphemeWidthOf(grapheme);
    if (graphemeWidth === 0) {
      current += grapheme;
      continue;
    }
    if (graphemeWidth > width) {
      if (current) chunks.push(current);
      chunks.push("…");
      current = "";
      currentWidth = 0;
      continue;
    }
    if (currentWidth + graphemeWidth > width) {
      chunks.push(current);
      current = "";
      currentWidth = 0;
    }
    current += grapheme;
    currentWidth += graphemeWidth;
  }
  if (current || chunks.length === 0) chunks.push(current);
  return chunks;
}

interface GraphemeSegment { segment: string; }
interface GraphemeSegmenter { segment(value: string): Iterable<GraphemeSegment>; }

const graphemeSegmenter = createGraphemeSegmenter();

function createGraphemeSegmenter(): GraphemeSegmenter | undefined {
  const segmenterConstructor = (Intl as unknown as {
    Segmenter?: new (locales?: string | string[], options?: { granularity?: "grapheme" }) => GraphemeSegmenter;
  }).Segmenter;
  return segmenterConstructor === undefined
    ? undefined
    : new segmenterConstructor(undefined, { granularity: "grapheme" });
}

function graphemes(value: string): string[] {
  if (graphemeSegmenter) return Array.from(graphemeSegmenter.segment(value), ({ segment }) => segment);
  return fallbackGraphemes(value);
}

function fallbackGraphemes(value: string): string[] {
  const clusters: string[] = [];
  let cluster = "";
  let regionalIndicators = 0;
  for (const codePoint of Array.from(value)) {
    const previous = lastCodePoint(cluster);
    const joinsPrevious = cluster.length > 0 && (
      isCombining(codePoint)
      || isVariationSelector(codePoint)
      || isEmojiModifier(codePoint)
      || codePoint === "\u200d"
      || previous === "\u200d"
      || (isRegionalIndicator(codePoint) && regionalIndicators % 2 === 1)
    );
    if (!joinsPrevious) {
      if (cluster) clusters.push(cluster);
      cluster = "";
      regionalIndicators = 0;
    }
    cluster += codePoint;
    if (isRegionalIndicator(codePoint)) regionalIndicators += 1;
  }
  if (cluster) clusters.push(cluster);
  return clusters;
}

function lastCodePoint(value: string): string | undefined {
  return Array.from(value).at(-1);
}

const MARK_RE = /^\p{Mark}$/u;

function isCombining(value: string): boolean { return MARK_RE.test(value); }

function isVariationSelector(value: string): boolean {
  const codePoint = value.codePointAt(0) ?? 0;
  return (codePoint >= 0xfe00 && codePoint <= 0xfe0f) || (codePoint >= 0xe0100 && codePoint <= 0xe01ef);
}

function isEmojiModifier(value: string): boolean {
  const codePoint = value.codePointAt(0) ?? 0;
  return codePoint >= 0x1f3fb && codePoint <= 0x1f3ff;
}

function isRegionalIndicator(value: string): boolean {
  const codePoint = value.codePointAt(0) ?? 0;
  return codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
}

function isWideCodePoint(value: string): boolean {
  const codePoint = value.codePointAt(0) ?? 0;
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f)
    || codePoint === 0x2329
    || codePoint === 0x232a
    || (codePoint >= 0x2e80 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe10 && codePoint <= 0xfe19)
    || (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff01 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x1f1e6 && codePoint <= 0x1faff)
    || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

function graphemeWidthOf(value: string): number {
  if (value.length === 0) return 0;
  const codePoints = Array.from(value);
  let width = 0;
  let emojiPresentation = false;
  for (const codePoint of codePoints) {
    const numericCodePoint = codePoint.codePointAt(0) ?? 0;
    if (numericCodePoint === 0xfe0f) emojiPresentation = true;
    if (isCombining(codePoint) || isVariationSelector(codePoint) || codePoint === "\u200d") continue;
    if (numericCodePoint < 0x20 || (numericCodePoint >= 0x7f && numericCodePoint < 0xa0)) continue;
    width = Math.max(width, isWideCodePoint(codePoint) || numericCodePoint > 0xff ? 2 : 1);
  }
  return emojiPresentation ? 2 : width;
}
