/**
 * Strict, pure parser for the rendered session-host sidebar roster, shared by
 * the native Main, Saved-main, and Windows ConPTY acceptance harnesses and
 * their pure witness tests.
 *
 * The current production contract renders every native session as a fixed
 * variable-height card inside the sidebar pane:
 *
 *   row 1  ONLY the sanitized canonical title (no marker, no badge, no status)
 *   row 2  the selection marker plus the observed/unknown/not-applicable agent
 *          and input status
 *   row 3  honest nullable background counts, never inferred zero
 *   row 4  generic sanitized activity (expanded only)
 *   row 5  generic sanitized activity (expanded only)
 *
 *   row 6  the Resume or Retry offer, only on a row with no live process whose
 *          saved conversation its host can reopen (#922); row 4 when collapsed
 *
 * A card is therefore exactly 5 rows expanded (default) or 3 rows collapsed,
 * plus that one offer row,
 * one card's extent never overlaps another's, and the three required fixed
 * actions ("Saved conversations", "New session", "Quit host") follow every
 * native card as ordered one-row entries. ONE optional one-row action may
 * appear, only at the renderer's own position: "Settings" (#613), present when
 * at least one grouped settings entry point is available, sits between "New
 * session" and the final "Quit host" action.
 * There is no independent top-level "Network" or "Host shortcuts" row: those
 * are Settings submenus, drawn in the content pane, never in the roster. Only
 * the leftmost sidebar columns (the wide 35-column pane or the full
 * narrow-overlay width) are inspected, extracted by the pinned terminal-cell
 * width model so wide/combining characters can never pull the divider or native
 * right pane into scope.
 *
 * The older inline `title [AGENT: …]` / `[exited (code 0)]` badge rows are not
 * cards under this grammar and yield no parse: a stale witness cannot silently
 * accept them. Public consumers are fail-closed: a frame is only usable when
 * the header-declared native count, every native card's full 3/5-row extent,
 * the ordered required action tail (with the optional Settings action only
 * between "New session" and the final "Quit host") all agree, so a partially
 * painted roster can never satisfy an entry, card, selection, or "hidden"
 * witness.
 *
 * A Network-shaped row is never an accepted roster action any more: that entry
 * point moved under Settings. It stays a visible-sidebar remnant marker for the
 * hide witness, together with a half-painted Settings row, so a stale paint can
 * never satisfy a "hidden" claim.
 */
import { sliceByColumn, truncateToWidth, visibleWidth } from "pi-session-host-tui";

/**
 * The serializer-generated SGR pattern (`\x1b[<params>m`) documented by
 * `stripGeneratedSgr`; stripped before width-aware pane extraction.
 */
const GENERATED_SGR_PATTERN = /\x1b\[[0-9;]*m/g;

function stripSgr(line: string): string {
  return line.replace(GENERATED_SGR_PATTERN, "");
}

/** Wide-layout sidebar pane width in columns (production compositor). */
export const SIDEBAR_COLUMNS = 35;
/** One divider column separates the wide sidebar from the native pane. */
export const DIVIDER_COLUMNS = 1;
/** First native-pane column in the wide layout (0-based). */
export const NATIVE_PANE_START = SIDEBAR_COLUMNS + DIVIDER_COLUMNS;
/** Below this outer width the sidebar is a full-width overlay, not a 35-col pane. */
export const SIDEBAR_OVERLAY_MIN_OUTER_COLUMNS = SIDEBAR_COLUMNS + DIVIDER_COLUMNS + 20;
/** Marker drawn below a card title for the highlighted entry. */
const MARKER_SELECTED = "> ";
const MARKER_PLAIN = "  ";
const ACTIVITY_PREFIX = "    ";
/** Two-cell marker + one-cell separator are always ASCII and never clipped. */
const MARKER_CELLS = 2;

/** The one extra row of a card whose saved conversation can be reopened (#922). */
const RESUME_OFFER = `${MARKER_PLAIN}Resume (enter to resume)`;
const RETRY_OFFER = `${MARKER_PLAIN}Retry (enter to retry)`;

/** The three required fixed host actions, in their rendered order. */
export const ROSTER_ACTIONS = ["Saved conversations", "New session", "Quit host"] as const;
/**
 * The optional grouped settings action (#613). The renderer draws it only
 * between `"New session"` and the final `"Quit host"`, and only when at least
 * one entry point it offers (Theme, Network, Host shortcuts) is available, so
 * it is never part of the required labels and never follows the destructive
 * Quit action.
 */
export const SETTINGS_ACTION = "Settings";
/**
 * Not roster actions any more: Network and Host shortcuts live inside the
 * Settings submenu. Their text stays known so the hide witness can still treat
 * any painted occurrence as a visible sidebar remnant.
 */
export const NETWORK_ACTION = "Network";
const HOST_SHORTCUTS_ACTION = "Host shortcuts";
export type RosterActionLabel =
  | (typeof ROSTER_ACTIONS)[number]
  | typeof SETTINGS_ACTION;

/**
 * The renderer's complete action-tail order for one availability state. Quit
 * host is always last; Settings, when present, separates it from New session.
 */
export function rosterActionOrder(settingsAvailable: boolean): readonly RosterActionLabel[] {
  const [saved, newSession, quitHost] = ROSTER_ACTIONS;
  return settingsAvailable
    ? [saved, newSession, SETTINGS_ACTION, quitHost]
    : [saved, newSession, quitHost];
}

export interface RosterCardEntry {
  readonly kind: "native";
  /** Index of this entry in the rendered roster entry order. */
  readonly position: number;
  /** Complete first-line canonical title exactly as rendered (may be clipped). */
  readonly title: string;
  /** Alias for `title`, kept uniform with action entries. */
  readonly label: string;
  /** Status text from the second row after its selection marker. */
  readonly status: string;
  /** Honest background-count text from the third row. */
  readonly background: string;
  /** Non-empty generic activity lines drawn in the fourth/fifth rows. */
  readonly activity: readonly string[];
  readonly selected: boolean;
  /** The recovery its last row offers, when the card offers one. */
  readonly recovery?: "resume" | "retry";
  /** Complete drawn card extent: 5 expanded or 3 collapsed, plus one offer row. */
  readonly rows: 3 | 4 | 5 | 6;
  /** The complete drawn card, joined for diagnostics; never a fabricated badge. */
  readonly raw: string;
}

export interface RosterActionEntry {
  readonly kind: "action";
  readonly position: number;
  readonly label: RosterActionLabel;
  readonly selected: boolean;
  readonly rows: 1;
  readonly raw: string;
}

export type RosterEntry = RosterCardEntry | RosterActionEntry;

export interface RosterNavigationTarget {
  readonly position: number;
  readonly label: string;
}

export interface OwnedRosterLabel {
  readonly rowProbe: string;
  readonly displayName: string;
}

export interface ParsedRoster {
  /** Sidebar header text, or the first line when no roster header is present. */
  readonly header: string | undefined;
  /** Header-declared native session count, or undefined without a valid header. */
  readonly count: number | undefined;
  /**
   * Parsed entries. Empty unless `complete` is true: an incomplete/partial
   * roster never exposes partial cards, actions, or selections to consumers.
   */
  readonly entries: readonly RosterEntry[];
  readonly cards: readonly RosterCardEntry[];
  readonly actions: readonly RosterActionEntry[];
  /**
   * Body-relative offset of the first row after the last parsed entry. Rows at
   * and beyond this offset are notice/padding/footer content, never entries.
   */
  readonly entryEnd: number;
  /**
   * True only for a complete roster: exactly `count` full native cards followed
   * by the ordered required action tail, with the optional Settings action
   * only between "New session" and the final "Quit host", and no extra
   * entry-shaped row.
   */
  readonly complete: boolean;
}

const HEADER_PATTERN = /^\s*Sessions \((\d+)\)\s*$/u;
/**
 * The closed value lexemes the sidebar card formatter can actually emit.
 * `N/A` is `NATIVE_STATUS_NOT_APPLICABLE_TEXT`
 * (`src/session-host/native-status.ts`): the word the renderer draws in the
 * agent cell, the input cell, or either count cell for a category the row's own
 * observer POSITIVELY declared unreportable. It is a value word exactly like
 * `unknown` — a different fact, never zero, never rest — and it is admitted
 * literally: `n/a`, `NA`, `N/A (…)` or any other annotation stays no parse.
 *
 * A starting or live row's first cell is labeled with its harness name, or with
 * the generic `agent` when a remote owner's channel could not report one. Only a
 * `Claude` row may draw the separator as `| `: the renderer reclaims that one cell when the
 * row would not otherwise fit its pane (#1132).
 */
const STATUS_PATTERN = /^(?:(?:(?:agent|Pi|Codex|Claude) (?:starting|running|bg work|waiting|idle|unknown|N\/A) \| |Claude (?:starting|running|bg work|waiting|idle|unknown|N\/A)\| )input (?:pending|none|unknown|N\/A)|exited(?: \(code -?\d+\))?|error(?: \(code -?\d+\))?)$/u;
/**
 * The two independently labeled count cells the shared card formatter emits.
 * There is no combined-unknown alternative: both `bg tasks` and `shells` are
 * always named, even when neither was observed.
 */
const BACKGROUND_CANONICAL = /^bg tasks (?:unknown|\d+|N\/A) \| shells (?:unknown|\d+|N\/A)$/u;
const ROOT_HEAD = "bg tasks ";
const SHELLS_MID = " | shells";
/** One completely rendered nullable count cell: `unknown`, digits, or `N/A`. */
const COUNT_TOKEN_COMPLETE = /^(?:unknown|\d+|N\/A)$/u;

function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

function isActivityRow(line: string): boolean {
  return line.startsWith(ACTIVITY_PREFIX);
}

/**
 * A complete or partial prefix of a nullable count token: `unknown`, digits, or
 * the not-applicable word. Prefixes only ever matter for a row the renderer
 * clipped with its `...` ellipsis, so `N`, `N/`, and `N/A` are prefixes here,
 * while `N/A ` or `N/A/` are not.
 */
function isCountTokenPrefix(text: string): boolean {
  if (text.length === 0) return false;
  if (/^\d+$/u.test(text)) return true;
  return "unknown".startsWith(text) || "N/A".startsWith(text);
}

/** True when `tail` is a prefix of the canonical " | shells" suffix (optionally a count). */
function isShellsSuffixPrefix(tail: string): boolean {
  if (SHELLS_MID.startsWith(tail)) return true;
  if (!tail.startsWith(SHELLS_MID)) return false;
  const after = tail.slice(SHELLS_MID.length);
  if (after.length === 0) return true;
  if (!after.startsWith(" ")) return false;
  const token = after.slice(1);
  return token.length === 0 || isCountTokenPrefix(token);
}

/** True when `core` is a prefix of some canonical `bg tasks … | shells …` string. */
function isBackgroundPrefix(core: string): boolean {
  if (core.length < ROOT_HEAD.length) return ROOT_HEAD.startsWith(core);
  if (!core.startsWith(ROOT_HEAD)) return false;
  const rest = core.slice(ROOT_HEAD.length);
  for (let end = 1; end <= rest.length; end += 1) {
    const token = rest.slice(0, end);
    if (!isCountTokenPrefix(token)) continue;
    // A separator proves the preceding token was completely rendered; an
    // incomplete token prefix (e.g. "unk" or "N/") before it cannot be clipping.
    if (end < rest.length && !COUNT_TOKEN_COMPLETE.test(token)) continue;
    if (isShellsSuffixPrefix(rest.slice(end))) return true;
  }
  return false;
}

/**
 * Validates the complete background row (after its two-cell marker) against
 * the actual nullable-count grammar, modeling the renderer's width-bounded
 * ellipsis: an unclipped row must fit the pane, and a clipped row must expose
 * exactly `width - 2` cells ending in "..." whose visible core is a prefix of
 * a canonical background string. Malformed suffixes, missing counts, and
 * fabricated text are rejected.
 */
function isBackgroundRow(text: string, width: number): boolean {
  if (BACKGROUND_CANONICAL.test(text)) return visibleWidth(text) + MARKER_CELLS <= width;
  if (!text.endsWith("...")) return false;
  if (visibleWidth(text) !== width - MARKER_CELLS) return false;
  return isBackgroundPrefix(text.slice(0, -3));
}

/**
 * A two-column selection marker. Activity rows (four leading spaces) are never
 * markers, so a marker line is always a card status/background row or a
 * one-row action entry.
 */
function statusMarker(line: string): "selected" | "unselected" | undefined {
  if (line.startsWith(MARKER_SELECTED)) return "selected";
  if (line.startsWith(MARKER_PLAIN) && !line.startsWith(ACTIVITY_PREFIX)) return "unselected";
  return undefined;
}

/** The exact plain-text row exposed by truncateToWidth after pane extraction. */
function renderedActionRow(text: string, width: number): string {
  return stripSgr(truncateToWidth(text, width, "...", true)).trimEnd();
}

/**
 * Returns the canonical label only for a complete action row the production
 * renderer can draw at this pane width. In particular, the legacy annotation
 * is matched against its exact width-clipped form, never an arbitrary suffix.
 */
function rosterActionLabel(line: string, width: number): RosterActionLabel | undefined {
  const marker = statusMarker(line);
  if (marker === undefined) return undefined;
  const prefix = marker === "selected" ? MARKER_SELECTED : MARKER_PLAIN;
  const rendered = line.trimEnd();
  for (const label of ROSTER_ACTIONS) {
    if (rendered === renderedActionRow(`${prefix}${label}`, width)) return label;
  }
  // Only the grouped Settings row is an action any more. An annotated Network
  // or Host shortcuts row is submenu content, never a roster action, so it
  // leaves the parse incomplete exactly as an unknown row does.
  return rendered === renderedActionRow(`${prefix}${SETTINGS_ACTION}`, width) ? SETTINGS_ACTION : undefined;
}

/**
 * A partial repaint of the grouped Settings row is still a visible sidebar
 * remnant, but is never a parsed action. Match only proper prefixes of the
 * renderer-valid Settings row so unrelated native-pane text cannot block the
 * witness.
 */
function isSettingsActionRemnant(line: string, width: number): boolean {
  const marker = statusMarker(line);
  if (marker === undefined) return false;
  const prefix = marker === "selected" ? MARKER_SELECTED : MARKER_PLAIN;
  const rendered = line.trimEnd();
  const candidates = [renderedActionRow(`${prefix}${SETTINGS_ACTION}`, width)];
  return candidates.some((candidate) => rendered.length < candidate.length
    && candidate.slice(0, rendered.length) === rendered);
}

/**
 * A Network-shaped row in any paint state is a visible sidebar remnant: the
 * exact label, a half-painted prefix of it, or the annotated pending-consent
 * form. None of them is a roster action any more (Network lives in the Settings
 * submenu), and each still proves a sidebar surface is drawn, so none may
 * accompany a "hidden" witness.
 */
function isNetworkActionRemnant(line: string, width: number): boolean {
  const marker = statusMarker(line);
  if (marker === undefined) return false;
  const prefix = marker === "selected" ? MARKER_SELECTED : MARKER_PLAIN;
  const rendered = line.trimEnd();
  if (isSubmenuRowRemnant(rendered, `${prefix}${NETWORK_ACTION}`, width)) return true;
  const text = rendered.startsWith(prefix) ? rendered.slice(prefix.length) : "";
  return text.startsWith(`${NETWORK_ACTION} (`);
}

/**
 * The Host shortcuts submenu row (and any half-painted prefix of it) is likewise
 * proof that a sidebar surface is still drawn, never a roster action.
 */
function isHostShortcutsSubmenuRemnant(line: string, width: number): boolean {
  const marker = statusMarker(line);
  if (marker === undefined) return false;
  const prefix = marker === "selected" ? MARKER_SELECTED : MARKER_PLAIN;
  return isSubmenuRowRemnant(line.trimEnd(), `${prefix}${HOST_SHORTCUTS_ACTION}`, width);
}

/**
 * True for the exact submenu row, its renderer-padded form, or any proper prefix
 * of either. Submenu rows are never parsed as roster actions after #613, but a
 * leftover one on screen still means the sidebar is visible.
 */
function isSubmenuRowRemnant(rendered: string, unpadded: string, width: number): boolean {
  for (const candidate of [unpadded, renderedActionRow(unpadded, width)]) {
    if (rendered === candidate) return true;
    if (rendered.length < candidate.length && candidate.startsWith(rendered)) return true;
  }
  return false;
}

/** The offer row exactly as the renderer draws it at this width, or undefined. */
function recoveryOffer(line: string | undefined, width: number): "resume" | "retry" | undefined {
  const rendered = line?.trimEnd();
  if (rendered === renderedActionRow(RESUME_OFFER, width)) return "resume";
  return rendered === renderedActionRow(RETRY_OFFER, width) ? "retry" : undefined;
}

interface CardRead {
  readonly entry: RosterCardEntry;
  readonly next: number;
}

/** Reads one complete native card, or undefined for anything else. */
function readCard(body: readonly string[], start: number, position: number, width: number): CardRead | undefined {
  const titleLine = body[start];
  if (titleLine === undefined || isBlank(titleLine)) return undefined;
  // Canonical names may legitimately begin with marker-like printable text.
  // The following exact status/background rows, not the title's content,
  // establish the card grammar.
  const statusLine = body[start + 1];
  if (statusLine === undefined) return undefined;
  const marker = statusMarker(statusLine);
  if (marker === undefined) return undefined;
  const status = statusLine.slice(MARKER_CELLS).trimEnd();
  if (!STATUS_PATTERN.test(status)) return undefined;
  const backgroundLine = body[start + 2];
  if (backgroundLine === undefined || statusMarker(backgroundLine) !== "unselected") return undefined;
  const background = backgroundLine.slice(MARKER_CELLS).trimEnd();
  if (!isBackgroundRow(background, width)) return undefined;

  // Expanded cards claim two more rows; a blank padded activity row is a valid
  // placeholder, and anything else means this card is collapsed at three rows.
  const fourth = body[start + 3];
  const fourthIsActivity = fourth !== undefined && (isBlank(fourth) || isActivityRow(fourth));
  const fifth = body[start + 4];
  const expanded = fourthIsActivity && fifth !== undefined && (isBlank(fifth) || isActivityRow(fifth));
  if (fourthIsActivity && !expanded) return undefined;
  const title = titleLine.trimEnd();
  const activity = expanded
    ? [fourth!, fifth!].filter((line) => isActivityRow(line)).map((line) => line.slice(ACTIVITY_PREFIX.length).trimEnd())
    : [];
  const offerLine = body[start + (expanded ? 5 : 3)];
  const recovery = /^(?:exited|error)\b/u.test(status) ? recoveryOffer(offerLine, width) : undefined;
  const rawLines = [
    titleLine, statusLine, backgroundLine,
    ...(expanded ? [fourth!, fifth!] : []),
    ...(recovery === undefined ? [] : [offerLine!]),
  ];
  const rows = rawLines.length as RosterCardEntry["rows"];
  return {
    entry: {
      kind: "native",
      position,
      title,
      label: title,
      status,
      background,
      activity,
      selected: marker === "selected",
      ...(recovery === undefined ? {} : { recovery }),
      rows,
      raw: rawLines.join("\n"),
    },
    next: start + rows,
  };
}

function emptyParse(header: string | undefined): ParsedRoster {
  return { header, count: undefined, entries: [], cards: [], actions: [], entryEnd: 0, complete: false };
}

function incomplete(header: string | undefined, count: number | undefined, entryEnd: number): ParsedRoster {
  return { header, count, entries: [], cards: [], actions: [], entryEnd, complete: false };
}

/** Parses already pane-scoped roster lines (the sidebar header is line 0). */
export function parseRosterLines(lines: readonly string[], width: number = SIDEBAR_COLUMNS): ParsedRoster {
  const header = lines[0];
  const headerMatch = header === undefined ? null : HEADER_PATTERN.exec(header);
  if (headerMatch === null) return emptyParse(header === undefined ? undefined : header.trimEnd());
  const count = Number(headerMatch[1]);
  const body = lines.slice(1);
  const cards: RosterCardEntry[] = [];
  const entries: RosterEntry[] = [];
  let index = 0;

  for (let position = 0; position < count; position += 1) {
    const card = readCard(body, index, position, width);
    if (card === undefined) return incomplete(header, count, index);
    cards.push(card.entry);
    entries.push(card.entry);
    index = card.next;
  }

  const actions: RosterActionEntry[] = [];
  const consumeAction = (expected: RosterActionLabel): boolean => {
    const line = body[index];
    const marker = line === undefined ? undefined : statusMarker(line);
    if (line === undefined || marker === undefined || rosterActionLabel(line, width) !== expected) {
      return false;
    }
    const action: RosterActionEntry = {
      kind: "action",
      position: entries.length,
      label: expected,
      selected: marker === "selected",
      rows: 1,
      raw: line,
    };
    actions.push(action);
    entries.push(action);
    index += 1;
    return true;
  };

  // The renderer's fixed tail, in its actual order. Saved conversations and New
  // session stay mandatory first; Settings is optional between them and the
  // final mandatory Quit host. There is no optional Network row any more: a
  // Network-shaped row anywhere in the roster leaves the parse incomplete
  // rather than being accepted as an entry point.
  const [saved, newSession, quitHost] = ROSTER_ACTIONS;
  if (!consumeAction(saved)) return incomplete(header, count, index);
  if (!consumeAction(newSession)) return incomplete(header, count, index);

  // Settings is the one grouped settings action and appears only when an entry
  // point it offers is available. It must be before Quit host and is accepted
  // only in the exact form the renderer produces.
  const optionalLine = body[index];
  if (optionalLine !== undefined && rosterActionLabel(optionalLine, width) === SETTINGS_ACTION) {
    const marker = statusMarker(optionalLine)!;
    const action: RosterActionEntry = {
      kind: "action",
      position: entries.length,
      label: SETTINGS_ACTION,
      selected: marker === "selected",
      rows: 1,
      raw: optionalLine,
    };
    actions.push(action);
    entries.push(action);
    index += 1;
  }
  if (!consumeAction(quitHost)) return incomplete(header, count, index);

  // Anything extra that looks like an entry (a marker row or another full
  // card) means the roster is stale/duplicated, not complete. Footer hints,
  // notices, and blank padding are not entries.
  for (let cursor = index; cursor < body.length; cursor += 1) {
    const line = body[cursor]!;
    if (isBlank(line)) continue;
    if (statusMarker(line) !== undefined) return incomplete(header, count, index);
    if (readCard(body, cursor, entries.length, width) !== undefined) {
      return incomplete(header, count, index);
    }
  }

  return { header, count, entries, cards, actions, entryEnd: index, complete: true };
}

/** Extracts exactly `sidebarColumns` terminal cells from one composed line. */
function paneCell(line: string, sidebarColumns: number): string {
  let clipped = sliceByColumn(stripSgr(line), 0, sidebarColumns, true);
  if (visibleWidth(clipped) > sidebarColumns) clipped = sliceByColumn(clipped, 0, sidebarColumns, true);
  if (visibleWidth(clipped) > sidebarColumns) clipped = "";
  return clipped + " ".repeat(sidebarColumns - visibleWidth(clipped));
}

/**
 * The three glyphs the #613 roster scrollbar paints: a light box for the track,
 * a heavy box for an idle thumb, and a full block for a thumb the operator is
 * holding. They are drawn in the pane's LAST column, across the list window
 * only, and the list's own rows are clipped to the remaining columns.
 */
const SCROLLBAR_LANE_GLYPHS = new Set(["\u2502", "\u2503", "\u2588"]);

/**
 * Remove the #613 scrollbar lane from SGR-stripped pane text so consumers keep
 * reading ROSTER TEXT: while the roster overflows, the renderer clips the list's
 * own rows to one column fewer and paints the track/thumb in the pane's last
 * column. That decoration is not a title, status, background, or activity cell,
 * and every existing witness rule (markers, card extents, action tail, hide
 * proof) must be able to ignore it.
 *
 * Fail-closed recognition: the lane is only stripped when at least TWO rows end
 * in one of the three glyphs, because the renderer always paints the whole track
 * at once (track rows plus at least one thumb row). A single content row whose
 * own text happens to end in a box glyph is therefore never trimmed, and a pane
 * with no lane comes back unchanged.
 */
export function withoutScrollbarLane(texts: readonly string[]): string[] {
  const marked = texts.map((text) => {
    const code = text.codePointAt(text.length - 1) ?? 0;
    return code !== 0 && SCROLLBAR_LANE_GLYPHS.has(String.fromCodePoint(code));
  });
  if (marked.filter(Boolean).length < 2) return [...texts];
  return texts.map((text, index) => {
    if (!marked[index]) return text;
    const code = text.codePointAt(text.length - 1) ?? 0;
    return text.slice(0, text.length - (code > 0xffff ? 2 : 1));
  });
}

/**
 * Scopes a frame or pane to the actual sidebar columns using the pinned
 * terminal-cell width model, so a wide/combining character can never pull the
 * divider or native right-pane content into the inspected region. The #613
 * scrollbar lane is removed (see `withoutScrollbarLane`) and every row keeps its
 * full pane width.
 */
export function sidebarPaneLines(text: string, sidebarColumns: number = SIDEBAR_COLUMNS): string[] {
  const cells = withoutScrollbarLane(text.split("\n").map((line) => paneCell(line, sidebarColumns)));
  return cells.map((cell) => cell + " ".repeat(Math.max(0, sidebarColumns - visibleWidth(cell))));
}

/** Offset of the roster's first line within pane lines (0 pane-only, 1 composed). */
function rosterOffset(pane: readonly string[]): number {
  return HEADER_PATTERN.test(pane[0] ?? "") ? 0 : 1;
}

/**
 * Parses a composed host frame (line 0 is the outer header, the roster starts
 * on line 1) or a raw sidebar pane (line 0 is the roster header), scoped to
 * the actual sidebar columns. Only the sidebar pane is read.
 */
export function parseRosterFrame(text: string, sidebarColumns: number = SIDEBAR_COLUMNS): ParsedRoster {
  const pane = sidebarPaneLines(text, sidebarColumns);
  return parseRosterLines(pane.slice(rosterOffset(pane)), sidebarColumns);
}

/**
 * The single highlighted roster entry, only for a complete roster with exactly
 * one highlight. Partial rosters and duplicate highlights are ambiguous and
 * return undefined so they can never authorize an action.
 */
export function selectedRosterEntry(text: string, sidebarColumns: number = SIDEBAR_COLUMNS): RosterEntry | undefined {
  const parsed = parseRosterFrame(text, sidebarColumns);
  if (!parsed.complete) return undefined;
  const selected = parsed.entries.filter((entry) => entry.selected);
  return selected.length === 1 ? selected[0] : undefined;
}

/**
 * Complete native cards only; a partial/incomplete roster exposes no cards.
 */
export function rosterCards(text: string, sidebarColumns: number = SIDEBAR_COLUMNS): readonly RosterCardEntry[] {
  const parsed = parseRosterFrame(text, sidebarColumns);
  return parsed.complete ? parsed.cards : [];
}

/** The selected native card, never an action, partial card, or duplicate highlight. */
export function selectedRosterCard(text: string, sidebarColumns: number = SIDEBAR_COLUMNS): RosterCardEntry | undefined {
  const selected = selectedRosterEntry(text, sidebarColumns);
  return selected !== undefined && selected.kind === "native" ? selected : undefined;
}

/** True when a rendered (possibly clipped) title belongs to the canonical title. */
export function renderedTitleMatches(rendered: string | undefined, canonical: string): boolean {
  if (rendered === undefined) return false;
  if (rendered === canonical) return true;
  const clippedPrefix = rendered.endsWith("...") ? rendered.slice(0, -3) : "";
  return clippedPrefix.length > 0 && canonical.startsWith(clippedPrefix) && canonical.length > clippedPrefix.length;
}

/**
 * The card title the renderer draws for one observed Pi caption (#841): Pi's
 * empty-conversation caption is not a title, so that card is named by its
 * harness. Cards only: the outer header still draws the caption itself, so header
 * witnesses keep matching it exactly.
 */
export function rosterTitleFor(displayName: string): string {
  return displayName === "(no messages)" ? "Pi" : displayName;
}

/** True when a rendered (possibly clipped) CARD title belongs to one observed caption. */
export function rosterTitleMatches(rendered: string | undefined, displayName: string): boolean {
  return renderedTitleMatches(rendered, rosterTitleFor(displayName));
}

/**
 * Maps a complete rendered roster to its real navigation order. Native cards
 * must correlate one-to-one with owned session labels; action entries come
 * only from the parsed frame, including an optional final settings row.
 */
export function rosterNavigationTargets(
  parsed: ParsedRoster,
  owned: readonly OwnedRosterLabel[],
): readonly RosterNavigationTarget[] | undefined {
  if (!parsed.complete || parsed.entries.length === 0) return undefined;
  const matched = new Set<OwnedRosterLabel>();
  const targets: RosterNavigationTarget[] = [];
  for (const entry of parsed.entries) {
    if (entry.kind === "action") {
      targets.push({ position: entry.position, label: entry.label });
      continue;
    }
    const owners = owned.filter((session) => rosterTitleMatches(entry.title, session.displayName));
    if (owners.length !== 1 || matched.has(owners[0]!)) return undefined;
    matched.add(owners[0]!);
    targets.push({ position: entry.position, label: owners[0]!.rowProbe });
  }
  if (matched.size !== owned.length
    || new Set(targets.map((target) => target.label)).size !== targets.length
    || new Set(targets.map((target) => target.position)).size !== targets.length) return undefined;
  return targets;
}

/**
 * Index of the target drawn at `position`, or undefined when no target or more
 * than one target claims it. A duplicated position is ambiguous, so stepping
 * from it is refused rather than resolved by list order.
 */
function uniqueTargetIndex(targets: readonly RosterNavigationTarget[], position: number): number | undefined {
  let found = -1;
  for (let index = 0; index < targets.length; index += 1) {
    if (targets[index]!.position !== position) continue;
    if (found >= 0) return undefined;
    found = index;
  }
  return found < 0 ? undefined : found;
}

/** Index of the single target labelled `label`, or undefined when absent or duplicated. */
function uniqueTargetLabelIndex(targets: readonly RosterNavigationTarget[], label: string): number | undefined {
  let found = -1;
  for (let index = 0; index < targets.length; index += 1) {
    if (targets[index]!.label !== label) continue;
    if (found >= 0) return undefined;
    found = index;
  }
  return found < 0 ? undefined : found;
}

/**
 * The shortest known cyclic step direction from the uniquely highlighted
 * position to `targetLabel`, or undefined when the step cannot be established:
 * empty targets, a missing or duplicated current position, a missing or
 * duplicated label, or a target that is already highlighted. Ties go to
 * `"down"`, the direction every existing driver can press.
 */
export function rosterNavigationDirection(
  targets: readonly RosterNavigationTarget[],
  currentPosition: number,
  targetLabel: string,
): "up" | "down" | undefined {
  if (targets.length === 0) return undefined;
  const currentIndex = uniqueTargetIndex(targets, currentPosition);
  if (currentIndex === undefined) return undefined;
  const targetIndex = uniqueTargetLabelIndex(targets, targetLabel);
  if (targetIndex === undefined || targetIndex === currentIndex) return undefined;
  const forward = (targetIndex - currentIndex + targets.length) % targets.length;
  const backward = (currentIndex - targetIndex + targets.length) % targets.length;
  return backward < forward ? "up" : "down";
}

/**
 * The actual roster target one cyclic step away from the uniquely highlighted
 * position in `direction` (default `"down"`, matching the existing drivers).
 * Empty targets, a missing or duplicated highlight, and an unknown direction
 * are all refused, so no caller can step on an ambiguous roster.
 */
export function nextRosterNavigationTarget(
  targets: readonly RosterNavigationTarget[],
  currentPosition: number,
  direction: "up" | "down" = "down",
): RosterNavigationTarget | undefined {
  if (targets.length === 0) return undefined;
  if (direction !== "up" && direction !== "down") return undefined;
  const currentIndex = uniqueTargetIndex(targets, currentPosition);
  if (currentIndex === undefined) return undefined;
  const step = direction === "up" ? -1 : 1;
  return targets[(currentIndex + step + targets.length) % targets.length];
}

/** Outer header line (line 0), sans generated SGR and trailing padding. */
export function frameHeader(text: string): string {
  const first = text.split("\n")[0] ?? "";
  return stripSgr(first).replace(/\s+$/u, "");
}

/** True when the active outer header is exactly (or a clipped form of) `title`. */
export function frameHeaderMatches(text: string, title: string): boolean {
  return renderedTitleMatches(frameHeader(text), title);
}

/**
 * True only when a complete roster is drawn AND the footer rows that follow the
 * last entry expose every sidebar-only action of a focused pane: the toggle,
 * enter/open, edit, stop/remove, hide, quit, and (for a non-empty roster) the
 * Space expansion hint. A partially updated footer — for example the new
 * `e edit name` hint coexisting with a stale Main-focused `q quit` while the
 * delete/Space hints are still absent — is not completed sidebar focus. The
 * footer is read strictly after the parsed entry extent inside the sidebar
 * pane, so a card title or the native pane can never fake sidebar focus.
 */
export function isSidebarFocusedFrame(text: string, sidebarColumns: number = SIDEBAR_COLUMNS): boolean {
  const pane = sidebarPaneLines(text, sidebarColumns);
  const offset = rosterOffset(pane);
  const parsed = parseRosterLines(pane.slice(offset), sidebarColumns);
  if (!parsed.complete) return false;
  const footer = pane.slice(offset + 1 + parsed.entryEnd)
    .filter((line) => !isBlank(line))
    .join(" ")
    .replace(/\s+/gu, " ");
  const requiredHints = [
    "F8 toggle", "enter open", "e edit name",
    "d stop/remove", "esc hide", "q quit",
    ...((parsed.count ?? 0) > 0 ? ["space expand"] : []),
  ];
  return requiredHints.every((hint) => footer.includes(hint));
}

/**
 * Fail-closed witness that the sidebar pane has actually been hidden. Header
 * absence alone is not evidence: the writer redraws rows sequentially, so the
 * header can vanish while cards, background/status rows, actions, footer, or
 * the wide divider remain. Hiding is only reported when none of those remain
 * inside the pre-transition sidebar columns and no wide-layout divider is still
 * drawn at the sidebar boundary. `sidebarColumns` must be the width observed
 * before the hide transition, not a width recomputed afterwards.
 */
export function sidebarRosterHidden(text: string, sidebarColumns: number = SIDEBAR_COLUMNS): boolean {
  const pane = sidebarPaneLines(text, sidebarColumns);
  const hasRosterRemnant = pane.some((line) => {
    if (/^\s*Sessions \(/u.test(line)) return true;
    if (statusMarker(line) !== undefined) {
      const contents = line.slice(MARKER_CELLS).trimEnd();
      if (STATUS_PATTERN.test(contents)
        || isBackgroundRow(contents, sidebarColumns)
        || rosterActionLabel(line, sidebarColumns) !== undefined
        || isSettingsActionRemnant(line, sidebarColumns)
        || isHostShortcutsSubmenuRemnant(line, sidebarColumns)
        || isNetworkActionRemnant(line, sidebarColumns)
        || recoveryOffer(line, sidebarColumns) !== undefined) return true;
    }
    return /(?:F8 toggle|e edit name|d stop\/remove|esc hide|q quit|space expand)/u.test(line);
  });
  if (hasRosterRemnant) return false;
  // Any remaining wide-layout divider means the hide repaint is unfinished.
  return !text.split("\n").slice(1).some((line) => {
    const prefix = sliceByColumn(stripSgr(line), 0, sidebarColumns + 1, true);
    return visibleWidth(prefix) === sidebarColumns + 1 && prefix.endsWith("│");
  });
}
