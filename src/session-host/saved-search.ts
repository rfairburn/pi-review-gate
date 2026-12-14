/**
 * Shared saved-conversation search grammar and matching (issue #463, Pi 1.5
 * alignment for issue #603).
 *
 * This module is the single home of the pure text-query helpers. The grammar
 * (the parser below) is shared by every caller; the MATCHING is deliberately
 * split into two distinct matchers, because the two surfaces search different
 * things:
 *
 * - {@link matchSavedSearchText} / {@link filterBySavedSearch} match ONE text
 *   per record. The settings deny pickers use it with the tool NAME only, and
 *   they keep Pi-style fuzzy matching over that single text: every token may
 *   match as a scattered subsequence of the name. This intentional
 *   single-text tool-name matcher is deliberately separate from the
 *   saved-catalog matcher.
 * - {@link matchSavedSessionFields} matches a saved conversation FIELD BY
 *   FIELD (name, id, message text, cwd) with Pi 1.5's native tiers. The
 *   saved-conversation catalog uses it, and the two matchers are never
 *   conflated: a session token never matches across a field boundary, ids and
 *   message text match only as exact substrings, and names and working
 *   directories still match fuzzily.
 *
 * The parser is unchanged from the previous implementation in
 * src/session-host/saved-sessions.ts and from Pi 1.5's native
 * `parseSearchQuery`; the grammar, including quoted phrases, `re:` patterns,
 * and the unbalanced-quote fallback, is byte-equivalent to the native one.
 * Search parsing and scoring are adapted from Pi Coding Agent (MIT;
 * attribution in NOTICE and LICENSES/MIT-pi-session-search.txt). The native
 * selector's threaded/recent UI modes, name filter, and controls are
 * intentionally not part of this data API.
 *
 * The grammar:
 *
 * - `re:<pattern>` is a case-insensitive regular expression. An empty or
 *   invalid pattern is a parse error. For saved conversations the pattern is
 *   tested per field, so it never spans a field boundary; for the deny
 *   pickers it is tested against the single searched text.
 * - Otherwise the query is whitespace-separated fuzzy tokens; a `"quoted
 *   phrase"` is an exact (whitespace-normalized, case-insensitive) phrase.
 *   An unbalanced quote falls back to plain whitespace tokenization.
 * - Every token must match (AND). Different tokens may match different
 *   fields; one token or phrase never matches across a field boundary.
 *
 * Scoring keeps the native meaning: lower is better. For saved
 * conversations, a token is scored by the BEST field it matches and the tier
 * dominates the fuzzy score (name literal < other literal < name/cwd fuzzy).
 * For the single-text deny matcher, a regex or phrase scores its first-match
 * index times 0.1 and a fuzzy token scores pi-tui's fuzzy score. Equal scores
 * keep the caller's incoming order (stable).
 *
 * This module is deliberately text-only. It knows nothing about sessions,
 * tools, catalogs, or the UI, and it never touches the filesystem, the
 * network, or any configuration.
 */

import { fuzzyMatch } from "pi-session-host-tui";

/** One parsed query token: a fuzzy token or an exact quoted phrase. */
export interface SavedSearchToken {
  kind: "fuzzy" | "phrase";
  value: string;
}

/** A parsed query: token mode, or regular-expression mode. */
export interface ParsedSavedSearchQuery {
  mode: "tokens" | "regex";
  tokens: SavedSearchToken[];
  regex: RegExp | null;
  error?: string;
}

/** The result of matching one text against one parsed query. */
export interface SavedSearchMatch {
  matches: boolean;
  score: number;
}

/**
 * The private per-field text of one saved conversation, in the shape Pi 1.5's
 * native session matcher reads. Every field is a plain string (an absent name
 * is the empty string, exactly like the native `session.name ?? ""`).
 *
 * This record is private indexed state. It is never a display row, never an
 * IPC/roster/log field, and never persisted: full names and full message text
 * exist only here, keyed to the exact minted catalog row.
 */
export interface SavedSessionSearchFields {
  /** SDK session ID. Matched only as an exact (case-insensitive) substring. */
  readonly id: string;
  /** Persisted session name ("" when the session has no name). */
  readonly name: string;
  /** Complete, non-truncated user/assistant message text. Exact substrings only. */
  readonly messages: string;
  /** Session working directory. Fuzzy-matchable, like the name. */
  readonly cwd: string;
}

/**
 * Parse a search query into its tokens or regular expression. A nonempty
 * query that cannot be parsed (an empty or invalid `re:` pattern) yields an
 * `error`; every other query is usable.
 */
export function parseSavedSearchQuery(query: string): ParsedSavedSearchQuery {
  const trimmed = query.trim();
  if (!trimmed) return { mode: "tokens", tokens: [], regex: null };

  if (trimmed.startsWith("re:")) {
    const pattern = trimmed.slice(3).trim();
    if (!pattern) return { mode: "regex", tokens: [], regex: null, error: "Empty regex" };
    try {
      return { mode: "regex", tokens: [], regex: new RegExp(pattern, "i") };
    } catch (error) {
      return {
        mode: "regex",
        tokens: [],
        regex: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const tokens: SavedSearchToken[] = [];
  let buffer = "";
  let inQuote = false;
  let hadUnclosedQuote = false;
  const flush = (kind: SavedSearchToken["kind"]): void => {
    const value = buffer.trim();
    buffer = "";
    if (value) tokens.push({ kind, value });
  };

  for (let index = 0; index < trimmed.length; index += 1) {
    const character = trimmed[index]!;
    if (character === '"') {
      if (inQuote) {
        flush("phrase");
        inQuote = false;
      } else {
        flush("fuzzy");
        inQuote = true;
      }
      continue;
    }
    if (!inQuote && /\s/.test(character)) {
      flush("fuzzy");
      continue;
    }
    buffer += character;
  }

  if (inQuote) hadUnclosedQuote = true;
  if (hadUnclosedQuote) {
    return {
      mode: "tokens",
      tokens: trimmed.split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0)
        .map((value) => ({ kind: "fuzzy" as const, value })),
      regex: null,
    };
  }

  flush(inQuote ? "phrase" : "fuzzy");
  return { mode: "tokens", tokens, regex: null };
}

/** Lowercase and collapse whitespace runs so phrases compare literally. */
function normalizeSearchWhitespace(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Match one text against one parsed query. Every token must match; the score
 * is the sum of the per-token scores (lower is better) and is only
 * meaningful when `matches` is true.
 *
 * This is the GENERIC single-text matcher: the whole searched text is one
 * string, so a token may match scattered anywhere in it (and a regex may
 * match across what would be field boundaries in a session record). The
 * settings deny pickers use it with the tool NAME as that text and keep
 * fuzzy tool-name matching; the saved-conversation catalog uses
 * {@link matchSavedSessionFields} instead.
 */
export function matchSavedSearchText(text: string, parsed: ParsedSavedSearchQuery): SavedSearchMatch {
  if (parsed.mode === "regex") {
    if (!parsed.regex) return { matches: false, score: 0 };
    const index = text.search(parsed.regex);
    return index < 0 ? { matches: false, score: 0 } : { matches: true, score: index * 0.1 };
  }
  if (parsed.tokens.length === 0) return { matches: true, score: 0 };

  let totalScore = 0;
  let normalizedText: string | null = null;
  for (const token of parsed.tokens) {
    if (token.kind === "phrase") {
      normalizedText ??= normalizeSearchWhitespace(text);
      const phrase = normalizeSearchWhitespace(token.value);
      if (!phrase) continue;
      const index = normalizedText.indexOf(phrase);
      if (index < 0) return { matches: false, score: 0 };
      totalScore += index * 0.1;
      continue;
    }
    const match = fuzzyMatch(token.value, text);
    if (!match.matches) return { matches: false, score: 0 };
    totalScore += match.score;
  }
  return { matches: true, score: totalScore };
}

/**
 * Filter an ordered list of records by one search query using the GENERIC
 * single-text matcher.
 *
 * `textOf` supplies the searched text of each record (for the deny pickers:
 * the tool NAME only). An empty or whitespace-only query returns the records
 * unchanged and in their original order. A parse error matches nothing.
 * Otherwise the matching records are ordered by score (lower is better) with
 * the incoming order preserved for equal scores, so the result is stable.
 */
export function filterBySavedSearch<T>(
  records: readonly T[],
  query: string,
  textOf: (record: T) => string,
): T[] {
  if (!Array.isArray(records)) return [];
  if (typeof query !== "string" || query.trim().length === 0) return [...records];
  const parsed = parseSavedSearchQuery(query);
  if (parsed.error) return [];
  const scored: Array<{ record: T; score: number; order: number }> = [];
  records.forEach((record, order) => {
    const match = matchSavedSearchText(textOf(record), parsed);
    if (match.matches) scored.push({ record, score: match.score, order });
  });
  scored.sort((left, right) => (left.score !== right.score ? left.score - right.score : left.order - right.order));
  return scored.map((entry) => entry.record);
}

// ---------------------------------------------------------------------------
// Pi 1.5 native per-field saved-conversation matching
// ---------------------------------------------------------------------------

/** Match tiers, best first. Tiers dominate fuzzy scores. */
const TIER_NAME = 0; // the query text appears in the session name
const TIER_TEXT = 1; // the query text appears in the session id, messages, or cwd
const TIER_FUZZY = 2; // the query characters appear scattered in the name or cwd
const TIER_WEIGHT = 1_000_000;

function tierScore(tier: number, score = 0): number {
  return tier * TIER_WEIGHT + score;
}

/**
 * Lowercased/whitespace-normalized views of one field record.
 *
 * Only the SMALL fields are cached here for the record's lifetime. The
 * message-text views are deliberately NOT part of this cache: message text can
 * be megabytes per conversation and the caller keeps every record of a catalog
 * for that catalog's lifetime, so retaining a lowered and a whitespace-
 * normalized copy of every conversation grew the retained derived text to the
 * size of the whole corpus and re-pinned it on every query refinement
 * (issue #609). Those two views live per {@link matchSavedSessionFields}
 * invocation instead — see {@link createMessageViews}.
 */
interface SavedSessionFieldText {
  lowerId?: string;
  lowerName?: string;
  lowerCwd?: string;
  normalizedName?: string;
  normalizedCwd?: string;
}

const fieldTextCache = new WeakMap<SavedSessionSearchFields, SavedSessionFieldText>();

function fieldText(fields: SavedSessionSearchFields): SavedSessionFieldText {
  let cached = fieldTextCache.get(fields);
  if (cached === undefined) {
    cached = {};
    fieldTextCache.set(fields, cached);
  }
  return cached;
}

function lowerId(fields: SavedSessionSearchFields): string {
  const cached = fieldText(fields);
  cached.lowerId ??= fields.id.toLowerCase();
  return cached.lowerId;
}

function lowerName(fields: SavedSessionSearchFields): string {
  const cached = fieldText(fields);
  cached.lowerName ??= fields.name.toLowerCase();
  return cached.lowerName;
}

function lowerCwd(fields: SavedSessionSearchFields): string {
  const cached = fieldText(fields);
  cached.lowerCwd ??= fields.cwd.toLowerCase();
  return cached.lowerCwd;
}

function normalizedName(fields: SavedSessionSearchFields): string {
  const cached = fieldText(fields);
  cached.normalizedName ??= normalizeSearchWhitespace(fields.name);
  return cached.normalizedName;
}

function normalizedCwd(fields: SavedSessionSearchFields): string {
  const cached = fieldText(fields);
  cached.normalizedCwd ??= normalizeSearchWhitespace(fields.cwd);
  return cached.normalizedCwd;
}

/**
 * Code units processed per window by the bounded message-text matchers
 * below (issue #749).
 *
 * 64 KiB of UTF-16 is large enough that the per-window overheads (slice,
 * `toLowerCase`, boundary probes, phrase tokenization) stay negligible
 * while a corpus of megabyte transcripts is scanned, and small enough that
 * the live derived text of one match is a handful of windows instead of a
 * whole-text `toLowerCase()` copy (and, for phrases, a second whole-text
 * whitespace-normalized copy) per row per keystroke. This is an internal
 * chunking size, not a product limit: nothing caps text sizes, token or
 * phrase lengths, counts, or results, and a match is never truncated at a
 * window boundary.
 */
export const MESSAGE_TEXT_WINDOW_UNITS = 64 * 1024;

/**
 * End (exclusive) of the window starting at `start`, never splitting a
 * UTF-16 surrogate pair: if the fixed cut would land between a high surrogate
 * and its low surrogate, the whole pair moves to the next window. A window
 * therefore always contains whole code points, so lowering it per code point
 * yields exactly the corresponding segment of the whole-text lowered string.
 * The window size is > 1, so backing off one code unit can never stall.
 */
function messageWindowEnd(text: string, start: number): number {
  const end = Math.min(start + MESSAGE_TEXT_WINDOW_UNITS, text.length);
  if (end > start + 1 && end < text.length) {
    const before = text.charCodeAt(end - 1);
    if (before >= 0xd800 && before <= 0xdbff) return end - 1;
  }
  return end;
}

/**
 * Lower one window: the window itself when lowercasing is provably the
 * identity, its lowered copy otherwise. Every non-ASCII uppercase letter is
 * at code point U+00C0 or above and the only ASCII case change under
 * `toLowerCase()` is `A`-`Z`, so a window containing neither is already its
 * own lowered text and needs no derived allocation at all. The check is
 * deliberately conservative: any doubt falls through to the real lowering.
 */
function lowerWindow(window: string): string {
  for (let unit = 0; unit < window.length; unit += 1) {
    const code = window.charCodeAt(unit);
    if ((code >= 0x41 && code <= 0x5a) || code >= 0xc0) return window.toLowerCase();
  }
  return window;
}

/**
 * One bounded windowed pass answering every message-text probe of one
 * invocation: equivalent to testing `text.toLowerCase().includes(needle)`
 * for every literal needle and
 * `normalizeSearchWhitespace(text.toLowerCase()).includes(phrase)` for
 * every normalized phrase, allocating only fixed-size windows and small
 * bounded state (issue #749). Found needles and phrases are added to the
 * returned sets.
 *
 * The windows are contiguous (no overlap) and each is lowered at most
 * once, so the pass derives one window-sized string per window and never a
 * whole-text copy. Two streaming mechanisms share that single lowering:
 *
 * Literal needles (non-empty, shorter than half a window): a plain
 * `includes` on the lowered window catches every match inside one window,
 * and every match spanning the boundary with the previous window lies
 * inside the small probe `tail + head`, where `tail` is the last
 * `maxNeedleLength - 1` lowered code units of the stream so far and `head`
 * is the window's first `maxNeedleLength - 1` code units — never a
 * whole-window concatenation. The probe suffices because lowercasing never
 * shortens UTF-16 length: a lowered match of length L comes from at most L
 * source code units, and with L under half a window no match can reach
 * across two boundaries. Needles at least half a window long (where the
 * probe bound fails) get a separate carry-mode pass below.
 *
 * Phrases (non-empty, already whitespace-normalized): the lowered stream
 * is tokenized into maximal non-whitespace runs (whitespace = `/\s+/`,
 * exactly what {@link normalizeSearchWhitespace} collapses), with
 * per-token state bounded by the longest phrase word — the token's length,
 * its first `maxWordLength` code units, and its last `maxWordLength` code
 * units. A whitespace run closes the current token; a window boundary
 * merely continues it, so arbitrarily long whitespace runs and tokens
 * crossing any number of boundaries behave exactly as in the whole-text
 * form. The collapsed, trimmed whole-text string is exactly these tokens
 * joined by single spaces, and a normalized phrase `w1 ... wk` with
 * k >= 2 words is a substring of it if and only if some k consecutive
 * tokens end with w1, equal w2 ... w(k-1) in the middle, and begin with
 * wk: the phrase's internal spaces can only line up with collapsed
 * whitespace runs, so the first word is a suffix of its token, every
 * middle word is a whole token, and the last word is a prefix of its
 * token. A single-word phrase has no internal space, can never span a
 * token boundary, and is tested as a plain literal needle instead.
 * Leading and trailing trim is irrelevant to all of this: a non-empty
 * normalized phrase never starts or ends with whitespace, so it can never
 * straddle the trimmed ends of the collapsed form.
 *
 * Windows concatenate to the whole lowered text (lowercasing is
 * context-free per code point in the root locale V8/ICU uses, except Greek
 * capital sigma U+03A3 — handled by the whole-text fallback in
 * {@link createMessageViews}) and never split a surrogate pair, so every
 * result is identical to the whole-text form.
 */
function scanMessageWindows(
  text: string,
  literalNeedles: readonly string[],
  phrases: readonly string[],
): { literals: Set<string>; phrases: Set<string> } {
  const literalHits = new Set<string>();
  const phraseHits = new Set<string>();
  const smallNeedles = new Set<string>();
  const longNeedles: string[] = [];
  /** Multi-word phrases: the token sequence to match, and its verdict. */
  const tokenShapes: Array<{ phrase: string; words: string[]; found: boolean }> = [];
  /** Single-word phrases: matched through their word's literal verdict. */
  const wordPhrases: Array<{ phrase: string; word: string }> = [];
  for (const needle of literalNeedles) {
    if (needle.length - 1 < MESSAGE_TEXT_WINDOW_UNITS / 2) smallNeedles.add(needle);
    else longNeedles.push(needle);
  }
  for (const phrase of phrases) {
    const words = phrase.split(" ");
    if (words.length === 1) {
      const word = words[0]!;
      if (word.length - 1 < MESSAGE_TEXT_WINDOW_UNITS / 2) smallNeedles.add(word);
      else longNeedles.push(word);
      wordPhrases.push({ phrase, word });
      continue;
    }
    tokenShapes.push({ phrase, words, found: false });
  }

  let maxTail = 0;
  for (const needle of smallNeedles) maxTail = Math.max(maxTail, needle.length - 1);
  let maxWord = 0;
  let maxWords = 0;
  for (const shape of tokenShapes) {
    maxWords = Math.max(maxWords, shape.words.length);
    for (const word of shape.words) maxWord = Math.max(maxWord, word.length);
  }

  /** Bounded facts about the token currently being streamed. */
  let tokenLength = 0;
  let tokenPrefix = "";
  let tokenSuffix = "";
  /** The most recently completed tokens, newest last, bounded by maxWords. */
  const recent: Array<{ length: number; prefix: string; suffix: string }> = [];
  const feedSegment = (segment: string): void => {
    tokenLength += segment.length;
    if (tokenPrefix.length < maxWord) tokenPrefix = (tokenPrefix + segment).slice(0, maxWord);
    tokenSuffix = (tokenSuffix + segment).slice(-maxWord);
  };
  const shapeMatches = (words: readonly string[]): boolean => {
    const count = words.length;
    if (recent.length < count) return false;
    const first = recent[recent.length - count]!;
    if (!first.suffix.endsWith(words[0]!)) return false;
    for (let index = 1; index < count - 1; index += 1) {
      const token = recent[recent.length - count + index]!;
      const word = words[index]!;
      if (token.length !== word.length || token.prefix !== word) return false;
    }
    return recent[recent.length - 1]!.prefix.startsWith(words[count - 1]!);
  };
  const finishToken = (): void => {
    recent.push({ length: tokenLength, prefix: tokenPrefix, suffix: tokenSuffix });
    if (recent.length > maxWords) recent.shift();
    tokenLength = 0;
    tokenPrefix = "";
    tokenSuffix = "";
    for (const shape of tokenShapes) {
      if (!shape.found && shapeMatches(shape.words)) {
        shape.found = true;
        phraseHits.add(shape.phrase);
        pending -= 1;
      }
    }
  };

  let carry = "";
  let pending = smallNeedles.size + tokenShapes.length;
  const whitespaceRuns = /\s+/g;
  for (let start = 0; start < text.length;) {
    const end = messageWindowEnd(text, start);
    const lowered = lowerWindow(text.slice(start, end));
    for (const needle of smallNeedles) {
      if (!literalHits.has(needle) && lowered.includes(needle)) {
        literalHits.add(needle);
        pending -= 1;
      }
    }
    if (maxTail > 0 && carry.length > 0 && lowered.length > 0) {
      const probe = carry + (lowered.length >= maxTail ? lowered.slice(0, maxTail) : lowered);
      for (const needle of smallNeedles) {
        if (!literalHits.has(needle) && probe.includes(needle)) {
          literalHits.add(needle);
          pending -= 1;
        }
      }
    }
    carry = maxTail === 0
      ? ""
      : lowered.length >= maxTail
        ? lowered.slice(lowered.length - maxTail)
        : (carry + lowered).slice(-maxTail);
    if (maxWords >= 2) {
      whitespaceRuns.lastIndex = 0;
      let cursor = 0;
      let run = whitespaceRuns.exec(lowered);
      while (run !== null) {
        if (run.index > cursor) feedSegment(lowered.slice(cursor, run.index));
        if (tokenLength > 0) finishToken();
        cursor = run.index + run[0].length;
        run = whitespaceRuns.exec(lowered);
      }
      if (cursor < lowered.length) feedSegment(lowered.slice(cursor));
    }
    if (pending === 0) break;
    start = end;
  }
  if (tokenLength > 0) finishToken();
  for (const needle of longNeedles) {
    if (!literalHits.has(needle) && loweredTextContainsCarry(text, needle)) literalHits.add(needle);
  }
  for (const entry of wordPhrases) {
    if (literalHits.has(entry.word)) phraseHits.add(entry.phrase);
  }
  return { literals: literalHits, phrases: phraseHits };
}

/**
 * Carry-mode pass for needles at least half a window long, where the
 * bounded probe of {@link scanMessageWindows} would not cover a match
 * reaching across two boundaries: windows partition the text and the last
 * `needle.length - 1` lowered code units carry into the next window, so a
 * spanning match is always contained in `carry + loweredWindow`. The carry
 * is bounded by the needle length.
 */
function loweredTextContainsCarry(text: string, needle: string): boolean {
  if (needle.length === 0) return true;
  const carryLength = needle.length - 1;
  let carry = "";
  for (let start = 0; start < text.length;) {
    const end = messageWindowEnd(text, start);
    const lowered = lowerWindow(text.slice(start, end));
    const haystack = carry.length === 0 ? lowered : carry + lowered;
    if (haystack.includes(needle)) return true;
    carry = haystack.slice(-carryLength);
    start = end;
  }
  return false;
}

/** Standalone single-needle scan for values outside the precomputed batch. */
function loweredTextContains(text: string, needle: string): boolean {
  if (needle.length === 0) return true;
  return scanMessageWindows(text, [needle], []).literals.has(needle);
}

/** Standalone single-phrase scan for values outside the precomputed batch. */
function normalizedTextContains(text: string, phrase: string): boolean {
  if (phrase.length === 0) return true;
  return scanMessageWindows(text, [], [phrase]).phrases.has(phrase);
}

/**
 * The message-text matching of ONE {@link matchSavedSessionFields}
 * invocation, bounded instead of materialized (issue #749).
 *
 * The semantics are exactly the ones the whole-text views produced
 * (`fields.messages.toLowerCase()`, then {@link normalizeSearchWhitespace}
 * over that lowered text), so matching, tiers, and scores are unchanged —
 * but a message-text test allocates only fixed-size windows plus small
 * bounded state, never a whole-text derived copy of the conversation. Like
 * the views they replace, both tests are evaluated lazily, only when a
 * token actually falls through to message text, and nothing derived from
 * message text is retained beyond the invocation (issue #609). The whole
 * batch of literal needles is answered by one {@link scanMessageWindows}
 * pass and the whole batch of phrases by another, so a multi-token query
 * does not re-scan the conversation once per token (the whole-text views
 * memoized one lowered copy across tokens; this keeps that work bounded
 * instead). The two passes stay separate and lazy, exactly like the two
 * views they replace: a phrase scan runs only if every token before the
 * phrase has matched, because the match loop stops at the first failing
 * token (and likewise for a literal scan after a phrase).
 *
 * The one documented exception is the exactness fallback: lowercasing is
 * context-free per code point in the root locale V8/ICU uses EXCEPT Greek
 * capital sigma U+03A3 (the Final_Sigma context decides σ vs ς), so a text
 * containing U+03A3 anywhere is matched through the old whole-text path for
 * that invocation. Exactness wins over memory there.
 */
interface SavedSessionMessageViews {
  containsLoweredText(needle: string): boolean;
  containsNormalizedPhrase(phrase: string): boolean;
}

function createMessageViews(
  fields: SavedSessionSearchFields,
  literalNeedles: readonly string[],
  phrases: readonly string[],
): SavedSessionMessageViews {
  const messages = fields.messages;
  const uniqueLiterals = [...new Set(literalNeedles)].filter((needle) => needle.length > 0);
  const uniquePhrases = [...new Set(phrases)].filter((phrase) => phrase.length > 0);
  let sigmaChecked = false;
  let wholeText = false;
  let lower: string | undefined;
  let normalized: string | undefined;
  let literalScan: Set<string> | null = null;
  let phraseScan: Set<string> | null = null;
  const usesWholeText = (): boolean => {
    if (!sigmaChecked) {
      sigmaChecked = true;
      wholeText = messages.includes("\u03A3");
    }
    return wholeText;
  };
  const lowerMessages = (): string => {
    lower ??= messages.toLowerCase();
    return lower;
  };
  const normalizedMessages = (): string => {
    normalized ??= normalizeSearchWhitespace(lowerMessages());
    return normalized;
  };
  const literalHits = (): Set<string> => {
    literalScan ??= scanMessageWindows(messages, uniqueLiterals, []).literals;
    return literalScan;
  };
  const phraseHits = (): Set<string> => {
    phraseScan ??= scanMessageWindows(messages, [], uniquePhrases).phrases;
    return phraseScan;
  };
  return {
    containsLoweredText: (needle: string): boolean => {
      if (needle.length === 0) return true;
      if (usesWholeText()) return lowerMessages().includes(needle);
      // A needle outside the precomputed batch (cannot happen through
      // matchSavedSessionFields, which builds the batch from the very
      // tokens that probe these views) still gets the exact answer.
      return literalHits().has(needle)
        || (!uniqueLiterals.includes(needle) && loweredTextContains(messages, needle));
    },
    containsNormalizedPhrase: (phrase: string): boolean => {
      if (phrase.length === 0) return true;
      if (usesWholeText()) return normalizedMessages().includes(phrase);
      return phraseHits().has(phrase)
        || (!uniquePhrases.includes(phrase) && normalizedTextContains(messages, phrase));
    },
  };
}

/**
 * Exact (case-insensitive) text match. Messages and ids are only matched
 * exactly: scattered matches in them are noise (the Pi 1.5 `/resume` fix —
 * e.g. `1024` no longer matching inside a session UUID).
 */
function matchLiteralFieldToken(
  fields: SavedSessionSearchFields,
  messages: SavedSessionMessageViews,
  lowerValue: string,
): number | undefined {
  const name = lowerName(fields);
  if (name.includes(lowerValue)) return tierScore(TIER_NAME, fuzzyMatch(lowerValue, name).score);
  if (lowerId(fields).includes(lowerValue)) return tierScore(TIER_TEXT);
  if (messages.containsLoweredText(lowerValue)) return tierScore(TIER_TEXT);
  if (lowerCwd(fields).includes(lowerValue)) return tierScore(TIER_TEXT);
  return undefined;
}

/** A fuzzy token: its literal match first, otherwise scattered in the name or cwd only. */
function matchFuzzyFieldToken(
  fields: SavedSessionSearchFields,
  messages: SavedSessionMessageViews,
  value: string,
): number | undefined {
  const literal = matchLiteralFieldToken(fields, messages, value.toLowerCase());
  if (literal !== undefined) return literal;
  let best: number | undefined;
  for (const field of [fields.name, fields.cwd]) {
    const match = fuzzyMatch(value, field);
    if (match.matches && (best === undefined || match.score < best)) best = match.score;
  }
  return best === undefined ? undefined : tierScore(TIER_FUZZY, best);
}

/** A quoted phrase: exact, whitespace-normalized, per field. */
function matchPhraseFieldToken(
  fields: SavedSessionSearchFields,
  messages: SavedSessionMessageViews,
  phrase: string,
): number | undefined {
  const name = normalizedName(fields);
  if (name.includes(phrase)) return tierScore(TIER_NAME, fuzzyMatch(phrase, name).score);
  if (lowerId(fields).includes(phrase)) return tierScore(TIER_TEXT);
  if (messages.containsNormalizedPhrase(phrase)) return tierScore(TIER_TEXT);
  if (normalizedCwd(fields).includes(phrase)) return tierScore(TIER_TEXT);
  return undefined;
}

/** A regular expression, tested per field: it never spans a field boundary. */
function matchFieldRegex(fields: SavedSessionSearchFields, regex: RegExp): number | undefined {
  if (fields.name && regex.test(fields.name)) return tierScore(TIER_NAME);
  if (regex.test(fields.id) || regex.test(fields.messages) || regex.test(fields.cwd)) return tierScore(TIER_TEXT);
  return undefined;
}

/**
 * Match one saved conversation against one parsed query with Pi 1.5's native
 * per-field semantics.
 *
 * Each field is matched separately, so a token, phrase, or regular expression
 * never matches across field boundaries; different tokens may match different
 * fields. A token scores its best field's tier, and the tier dominates the
 * fuzzy score, so an exact hit anywhere ranks above a scattered subsequence.
 * Every token must match (AND) and the total score is the sum of the per-token
 * scores (lower is better); it is only meaningful when `matches` is true.
 */
export function matchSavedSessionFields(
  fields: SavedSessionSearchFields,
  parsed: ParsedSavedSearchQuery,
): SavedSearchMatch {
  if (parsed.mode === "regex") {
    if (!parsed.regex) return { matches: false, score: 0 };
    const score = matchFieldRegex(fields, parsed.regex);
    return score === undefined ? { matches: false, score: 0 } : { matches: true, score };
  }
  // The message-text views are scoped to this one invocation: a multi-token
  // query scans the message text at most once per kind of scan, and nothing
  // derived from it outlives the match (issues #609 and #749). The batch is
  // built from exactly the tokens that may probe the views below.
  const literalNeedles: string[] = [];
  const phraseBatch: string[] = [];
  for (const token of parsed.tokens) {
    if (token.kind === "phrase") {
      const phrase = normalizeSearchWhitespace(token.value);
      if (phrase) phraseBatch.push(phrase);
    } else {
      literalNeedles.push(token.value.toLowerCase());
    }
  }
  const messages = createMessageViews(fields, literalNeedles, phraseBatch);
  let totalScore = 0;
  for (const token of parsed.tokens) {
    let score: number | undefined;
    if (token.kind === "phrase") {
      const phrase = normalizeSearchWhitespace(token.value);
      if (!phrase) continue;
      score = matchPhraseFieldToken(fields, messages, phrase);
    } else {
      score = matchFuzzyFieldToken(fields, messages, token.value);
    }
    if (score === undefined) return { matches: false, score: 0 };
    totalScore += score;
  }
  return { matches: true, score: totalScore };
}
