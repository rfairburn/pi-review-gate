/**
 * The read-only settings notice reader and the fence for the pane it covered.
 *
 * This module owns the reader's offer, identity and scroll position, its key
 * claims, notice clipping/chrome, and the return fence (including its written
 * frame token and cancel-only fallback). The sidebar owns the anchors, the
 * review session, the shared field and paste parser, and the surrounding pane
 * presentation. Those dependencies are narrow capabilities below; no sidebar
 * state is copied into this owner.
 *
 * A reader never acquires action authority. Opening it covers the current
 * anchor, and returning arms a fence which opens only after Main reports the
 * writer receipt for the exact returned frame. A suspended reader is held by
 * an opaque lease so a left-bar leave/decline can restore the very same reader
 * and position without putting reader state back in the sidebar.
 */
import {
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  parseKey,
  truncateToWidth,
  TUI_KEYBINDINGS,
  visibleWidth,
} from "pi-session-host-tui";

import { BRACKETED_PASTE_START } from "./sidebar-form-field";
import { blankLines, wrapHintLines, wrapRow } from "./sidebar-pane-support";
import type { SidebarThemeRole } from "./sidebar-theme";

/** The settings surfaces which can offer a clipped notice. */
export type SettingsNoticeOwner = "review-settings" | "settings";

/** Where one clipped notice belongs; a reader never crosses this identity. */
export interface SettingsNoticeAnchor {
  readonly owner: SettingsNoticeOwner;
  readonly key: string;
}

/** One bounded settings notice. */
export interface SettingsNotice {
  readonly text: string;
  readonly type: "info" | "warning" | "error";
}

/** One complete settings-pane frame, including the truthful too-small form. */
export interface SettingsPaneFrame {
  lines: string[];
  cursor?: { column: number; row: number };
  tooSmall?: true;
}

/** The drawn review-settings frame Main pairs with its writer receipt. */
export interface SidebarReviewSettingsPresentation {
  readonly renderToken: number;
  readonly cols: number;
  readonly rows: number;
}

/**
 * Opaque identity of a reader suspended for a leave confirmation. The sidebar
 * stores only this lease; the reader owner retains the actual position.
 */
export type SettingsNoticeReaderSuspension = symbol;

export type SettingsNoticeKeyEventType = "press" | "repeat" | "release";

/** The result of fitting one notice into the available rows. */
export interface SettingsNoticeFit {
  readonly lines: string[];
  readonly clipped: boolean;
  readonly cueInChrome?: boolean;
}

/** The live host values needed to choose and paint the reader key. */
export interface SettingsNoticeReaderHostKeys {
  readonly toggleKey: string;
  readonly returnToMainKey: string;
  readonly toggleLabel: string;
}

/** The shared paste parser remains in the sidebar; this is its narrow port. */
export interface SettingsNoticeReaderPastePort {
  /** Read the parser's current state for one decision; never retained here. */
  snapshot(): { readonly active: boolean; readonly carry: string };
  /** Route one chunk through the shared bracketed-paste fence. */
  route(data: string): boolean;
  /** Apply the sidebar's lone-Escape/paste-opener disambiguation. */
  unblockLoneEscape(data: string): void;
  /** Drop only a carried lone Escape, never an active paste. */
  clearCarry(): void;
}

/**
 * Services the sidebar lends to the reader. Each capability has one meaning;
 * none is a getter for a collection of sidebar private state.
 */
export interface SettingsNoticeReaderPorts {
  /** Resolve the current anchor; the sidebar owns anchor identity. */
  anchor(owner: SettingsNoticeOwner): SettingsNoticeAnchor | undefined;
  /** Current reserved chords and their display label. */
  hostKeys(): SettingsNoticeReaderHostKeys;
  /** Classify a packet using the sidebar's exact host-key parser. */
  keyEventType(data: string, key: string): SettingsNoticeKeyEventType | undefined;
  /** Whether the open session or shared field claims this reader candidate. */
  keyClaims(owner: SettingsNoticeOwner, packet: string): boolean;
  /** Allocate a return-only token without sharing a screen candidate's proof. */
  nextRenderToken(): number;
  /** Read at frame completion, after any reentrant rendering during key matching. */
  currentCandidateToken(): number | undefined;
  /** Cover the anchor and revoke its old action/pointer authority. */
  cover(owner: SettingsNoticeOwner): void;
  /** Uncover the anchor and revoke the covered view's old authority. */
  uncover(owner: SettingsNoticeOwner | undefined): void;
  /** Perform the sidebar's ordinary cancellation for a written fallback. */
  cancelReturn(owner: SettingsNoticeOwner): void;
  invalidate(): void;
  claimReturnChord(): void;
  claimEscape(): void;
  consumeFormEscapeClaim(data: string): boolean;
  consumeClaimedReturnChord(data: string): boolean;
  handleReservedToggle(data: string, beforeToggle: () => void): boolean;
  paint(role: SidebarThemeRole): string;
  /** Generic too-small presentation remains sidebar-owned. */
  renderTooSmall(cols: number, rows: number): SettingsPaneFrame;
  readonly paste: SettingsNoticeReaderPastePort;
}

interface ReaderState extends SettingsNoticeAnchor {
  /** The notice last shown; a different notice starts at its top. */
  notice: SettingsNotice | undefined;
  offset: number;
}

interface ReturnFrame extends SidebarReviewSettingsPresentation {
  readonly signature: string;
  drawn: boolean;
  readonly cancelOnly: boolean;
}

interface ReturnFence extends SettingsNoticeAnchor {
  /** The exact reader restored by a declined leave, if there is one. */
  readonly reader?: ReaderState;
  presented: boolean;
  cancelOnly: boolean;
  frame: ReturnFrame | undefined;
  readonly freshKeys: Set<string>;
  discardingPaste: boolean;
}

/** Reader-key candidates in their stable preference order. */
const SETTINGS_NOTICE_READER_KEYS: ReadonlyArray<{ readonly key: string; readonly packet: string }> = [
  { key: "ctrl+o", packet: "\x0f" },
  { key: "f2", packet: "\x1bOQ" },
  { key: "f3", packet: "\x1bOR" },
  { key: "f4", packet: "\x1bOS" },
  { key: "f5", packet: "\x1b[15~" },
  { key: "f6", packet: "\x1b[17~" },
  { key: "f7", packet: "\x1b[18~" },
  { key: "f8", packet: "\x1b[19~" },
];

/** Every native `tui.*` action a settings screen or shared field may bind. */
const SETTINGS_NOTICE_READER_ACTIONS: readonly string[] = Object.keys(TUI_KEYBINDINGS);

/**
 * True when any configured native `tui.*` action matches a packet. A failing
 * matcher claims the packet, just as the sidebar's fail-closed key choice did.
 */
export function settingsNoticeReaderBindingClaims(
  manager: { matches(data: string, keybinding: string): boolean },
  packet: string,
): boolean {
  for (const action of SETTINGS_NOTICE_READER_ACTIONS) {
    try {
      if (manager.matches(packet, action)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Columns of notice text a clipped row keeps before its reader cue shares it. */
const SETTINGS_NOTICE_CUE_MIN_TEXT = 8;

/** True when the combined chunk still ends in a possible paste-marker prefix. */
export function markerSuffixLength(value: string, marker: string): number {
  const limit = Math.min(value.length, marker.length - 1);
  for (let length = limit; length > 0; length -= 1) {
    if (value.endsWith(marker.slice(0, length))) return length;
  }
  return 0;
}

/**
 * Wraps bounded notice text to the pane width: words first, then a hard break
 * for a single word (an absolute path) wider than the pane. Never truncates.
 */
export function wrapSettingsNoticeLines(text: string, cols: number): string[] {
  const words = wrapHintLines([text], cols);
  if (words !== undefined) return words;
  const lines: string[] = [];
  let current = "";
  for (const character of text) {
    const candidate = current + character;
    if (current !== "" && visibleWidth(candidate) > cols) {
      lines.push(current);
      current = character === " " ? "" : character;
    } else {
      current = candidate;
    }
  }
  if (current !== "" || lines.length === 0) lines.push(current);
  return lines;
}

/** One private owner for the settings notice reader and its return fence. */
export class SettingsNoticeReader {
  private reader: ReaderState | undefined;
  private offer: SettingsNoticeAnchor | undefined;
  private keyClaim: string | undefined;
  private page = 1;
  private returnFence: ReturnFence | undefined;
  /** Leases are removed on restore or explicit cancellation/discard. */
  private readonly suspended = new Map<SettingsNoticeReaderSuspension, ReaderState>();

  constructor(private readonly ports: SettingsNoticeReaderPorts) {}

  /** The open reader only while its anchor is still current. */
  private activeReader(owner: SettingsNoticeOwner): ReaderState | undefined {
    const reader = this.reader;
    if (reader === undefined || reader.owner !== owner) return undefined;
    const anchor = this.ports.anchor(owner);
    if (anchor === undefined || anchor.key !== reader.key) {
      this.reader = undefined;
      return undefined;
    }
    return reader;
  }

  isActive(owner: SettingsNoticeOwner): boolean {
    return this.activeReader(owner) !== undefined;
  }

  /** The reader key advertised for this owner, with all action claims honored. */
  key(owner: SettingsNoticeOwner): string {
    const host = this.ports.hostKeys();
    for (const candidate of SETTINGS_NOTICE_READER_KEYS) {
      const packet = candidate.packet;
      if (this.ports.keyEventType(packet, host.toggleKey) !== undefined
        || this.ports.keyEventType(packet, host.returnToMainKey) !== undefined) continue;
      if (this.ports.keyClaims(owner, packet)) continue;
      return candidate.key;
    }
    return host.returnToMainKey;
  }

  /** Consume the held reader key's repeat/release after it opened or closed. */
  consumeKeyClaim(data: string): boolean {
    const claimed = this.keyClaim;
    if (claimed === undefined) return false;
    const event = this.ports.keyEventType(data, claimed);
    if (event === undefined) return false;
    if (event === "repeat") return true;
    this.keyClaim = undefined;
    return event === "release";
  }

  /** Open only the offer this anchor actually drew, on a fresh reader-key press. */
  openFromKey(data: string, owner: SettingsNoticeOwner): boolean {
    const offer = this.offer;
    if (offer === undefined || offer.owner !== owner) return false;
    const key = this.key(owner);
    if (this.ports.keyEventType(data, key) !== "press") return false;
    const anchor = this.ports.anchor(owner);
    if (anchor === undefined || anchor.key !== offer.key) return false;
    this.keyClaim = key;
    if (key === this.ports.hostKeys().returnToMainKey) this.ports.claimReturnChord();
    this.reader = { owner, key: anchor.key, notice: undefined, offset: 0 };
    this.offer = undefined;
    this.ports.cover(owner);
    return true;
  }

  /** Leave the reader for its covered pane and arm a fresh return fence. */
  private close(): void {
    const reader = this.reader;
    this.reader = undefined;
    if (reader !== undefined) {
      this.returnFence = {
        owner: reader.owner,
        key: reader.key,
        presented: false,
        cancelOnly: false,
        frame: undefined,
        freshKeys: new Set(),
        // A possible paste opener begun inside the reader stays opaque across Back.
        discardingPaste: this.pasteInProgress(),
      };
    }
    this.ports.uncover(reader?.owner);
  }

  /** Suspend the active reader without exposing its mutable state to Sidebar. */
  suspend(owner: SettingsNoticeOwner): SettingsNoticeReaderSuspension | undefined {
    const reader = this.activeReader(owner);
    let suspension: SettingsNoticeReaderSuspension | undefined;
    if (reader !== undefined) {
      suspension = Symbol("settings-notice-reader");
      this.suspended.set(suspension, reader);
    }
    this.reader = undefined;
    this.offer = undefined;
    this.returnFence = undefined;
    return suspension;
  }

  /**
   * Restore a suspended reader (or arm a plain return for no reader). A stale
   * lease is ignored rather than replacing a newer reader or fence.
   */
  restore(
    owner: SettingsNoticeOwner,
    suspension: SettingsNoticeReaderSuspension | undefined,
  ): boolean {
    // Sidebar has already matched the leave against the current session.
    // A consumed or discarded suspension no longer identifies a reader.
    let reader: ReaderState | undefined;
    if (suspension !== undefined) {
      const suspended = this.suspended.get(suspension);
      if (suspended === undefined || suspended.owner !== owner) return false;
      reader = suspended;
    }
    if (suspension !== undefined) this.suspended.delete(suspension);
    this.offer = undefined;
    this.reader = reader;
    // Restore before resolving the return anchor. The next active read
    // checks that the reader still belongs to the displayed screen.
    const anchor = this.ports.anchor(owner);
    this.returnFence = anchor === undefined ? undefined : {
      owner,
      key: anchor.key,
      ...(reader === undefined ? {} : { reader }),
      presented: false,
      cancelOnly: false,
      frame: undefined,
      freshKeys: new Set(),
      discardingPaste: this.pasteInProgress(),
    };
    return true;
  }

  /** Forget a suspended reader when its leave closes without restoration. */
  discard(suspension: SettingsNoticeReaderSuspension | undefined): void {
    if (suspension !== undefined) this.suspended.delete(suspension);
  }

  /** A pane change drops the active reader/offer/fence, not a suspended lease. */
  reset(): void {
    this.reader = undefined;
    this.offer = undefined;
    this.returnFence = undefined;
  }

  /** Begin one pane render: only this render may offer a reader or return frame. */
  beginFrame(): void {
    this.offer = undefined;
    if (this.returnFence?.frame !== undefined) this.returnFence.frame.drawn = false;
  }

  /** Revoke the drawn offer and re-fence a returned pane after invalidation. */
  invalidate(): void {
    this.offer = undefined;
    if (this.returnFence !== undefined) {
      this.returnFence.presented = false;
      this.returnFence.cancelOnly = false;
      this.returnFence.frame = undefined;
      this.returnFence.freshKeys.clear();
    }
  }

  private pasteInProgress(): boolean {
    const paste = this.ports.paste.snapshot();
    return paste.active || paste.carry.length > 0;
  }

  /** The returned pane's latest complete frame while its anchor is current. */
  returnPresentation(): SidebarReviewSettingsPresentation | undefined {
    const fence = this.returnFence;
    const frame = fence?.frame;
    if (fence === undefined || frame === undefined || !frame.drawn
      || this.ports.anchor(fence.owner)?.key !== fence.key) return undefined;
    return Object.freeze({ renderToken: frame.renderToken, cols: frame.cols, rows: frame.rows });
  }

  /** Accept Main's receipt only for the exact current return frame. */
  settleReturn(renderToken: number): boolean {
    const returned = this.returnPresentation();
    if (returned?.renderToken !== renderToken || this.returnFence === undefined) return false;
    const fence = this.returnFence;
    fence.cancelOnly = fence.frame?.cancelOnly === true;
    fence.presented = !fence.cancelOnly;
    fence.frame = undefined;
    return true;
  }

  /**
   * Record a complete returned-pane render. A screen candidate token is supplied
   * by Sidebar only for a non-fallback review frame; return-only frames allocate
   * their own token through the sidebar's monotonic presentation allocator.
   */
  markReturnDrawn(
    owner: SettingsNoticeOwner,
    cols: number,
    rows: number,
    lines: readonly string[],
    cancelOnly = false,
  ): void {
    const fence = this.returnFence;
    if (fence === undefined || fence.owner !== owner || this.ports.anchor(owner)?.key !== fence.key) return;
    if (cancelOnly ? fence.cancelOnly : fence.presented) return;
    fence.presented = false;
    fence.cancelOnly = false;
    fence.freshKeys.clear();
    const signature = lines.join("\n");
    const previous = fence.frame;
    const sameFrame = previous !== undefined && previous.cols === cols && previous.rows === rows
      && previous.signature === signature && previous.cancelOnly === cancelOnly;
    const renderToken = (cancelOnly ? undefined : this.ports.currentCandidateToken())
      ?? (sameFrame ? previous.renderToken : this.ports.nextRenderToken());
    fence.frame = { renderToken, cols, rows, signature, drawn: true, cancelOnly };
  }

  /** Add the advertised Escape to a returned pane's truthful too-small frame. */
  offerReturnFallback(frame: SettingsPaneFrame, cols: number, rows: number): SettingsPaneFrame {
    const fence = this.returnFence;
    if (frame.tooSmall !== true || fence === undefined
      || (this.reader !== undefined && this.reader !== fence.reader)
      || this.ports.anchor(fence.owner)?.key !== fence.key) return frame;
    const hint = "esc back";
    if (rows >= 2 && cols >= visibleWidth(hint)) frame.lines[1] = wrapRow(hint, cols, this.ports.paint("hint"));
    else if (cols >= visibleWidth(`too small | ${hint}`)) {
      frame.lines[0] = wrapRow(`too small | ${hint}`, cols, this.ports.paint("hint"));
    } else return frame;
    this.markReturnDrawn(fence.owner, cols, rows, frame.lines, true);
    return frame;
  }

  /** Fence keys for the returned pane until its exact frame is written. */
  consumeReturn(data: string, owner: SettingsNoticeOwner): boolean {
    const fence = this.returnFence;
    if (fence === undefined) return false;
    if (fence.owner !== owner || this.ports.anchor(owner)?.key !== fence.key) {
      this.returnFence = undefined;
      return false;
    }
    const restoredReader = fence.reader !== undefined && this.reader === fence.reader;
    const host = this.ports.hostKeys();
    if (this.ports.keyEventType(data, host.toggleKey) !== undefined) return false;
    const returnEvent = this.ports.keyEventType(data, host.returnToMainKey);
    if (returnEvent !== undefined) {
      if (!restoredReader) return false;
      if (!fence.presented && returnEvent === "press") this.ports.claimReturnChord();
    }
    if (!fence.presented) {
      // A lone Escape consumed here was a whole key: it never joins the next one.
      if (this.ports.paste.snapshot().carry === "\x1b") this.ports.paste.clearCarry();
      if (fence.cancelOnly && !isKeyRepeat(data) && !isKeyRelease(data) && matchesKey(data, "escape")) {
        this.ports.claimEscape();
        if (restoredReader) this.close();
        else this.ports.cancelReturn(owner);
      }
      return true;
    }
    const key = parseKey(data);
    if (isKeyRelease(data)) {
      if (key !== undefined) fence.freshKeys.delete(key);
      return true;
    }
    if (isKeyRepeat(data)) return key === undefined || !fence.freshKeys.has(key);
    if (key !== undefined) fence.freshKeys.add(key);
    return false;
  }

  /** Discard a paste begun before the returned pane was presented again. */
  discardPasteBeforeReturn(data: string, owner: SettingsNoticeOwner): boolean {
    const fence = this.returnFence;
    if (fence === undefined || fence.owner !== owner || this.ports.anchor(owner)?.key !== fence.key) return false;
    if (fence.presented && !fence.discardingPaste) return false;
    const before = this.ports.paste.snapshot();
    if ((fence.presented || fence.cancelOnly) && !before.active && before.carry === "\x1b" && data === "\x1b") {
      // Two separate Escape bytes cannot continue a bracketed paste opener.
      this.ports.paste.clearCarry();
      fence.discardingPaste = false;
      return false;
    }
    if (fence.cancelOnly && !before.active && before.carry.length === 0 && data === "\x1b") {
      // On the written fallback, a lone Escape is that advertised Escape.
      return false;
    }
    const combined = before.carry + data;
    const pasting = before.active || before.carry.length > 0
      || combined.includes(BRACKETED_PASTE_START) || markerSuffixLength(combined, BRACKETED_PASTE_START) > 0;
    if (!pasting && !fence.discardingPaste) return false;
    const owned = this.ports.paste.route(data);
    const after = this.ports.paste.snapshot();
    fence.discardingPaste = after.active || after.carry.length > 0;
    return owned || fence.discardingPaste;
  }

  /** Route every key while the reader is open; only its own keys act. */
  handleInput(data: string, beforeToggle: () => void): void {
    const reader = this.reader;
    if (reader === undefined) return;
    const restored = this.returnFence?.reader === reader;
    if (restored && this.discardPasteBeforeReturn(data, reader.owner)) return;
    this.ports.paste.unblockLoneEscape(data);
    if (this.ports.paste.route(data)) return;
    if (this.ports.consumeFormEscapeClaim(data)) return;
    if (this.ports.consumeClaimedReturnChord(data)) return;
    if (this.consumeKeyClaim(data)) return;
    if (this.ports.handleReservedToggle(data, beforeToggle)) return;
    if (restored && this.consumeReturn(data, reader.owner)) return;
    const key = this.key(reader.owner);
    if (this.ports.keyEventType(data, key) === "press") {
      this.keyClaim = key;
      if (key === this.ports.hostKeys().returnToMainKey) this.ports.claimReturnChord();
      this.close();
      return;
    }
    const returnEvent = this.ports.keyEventType(data, this.ports.hostKeys().returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.ports.claimReturnChord();
      return;
    }
    if (isKeyRelease(data)) return;
    const fresh = !isKeyRepeat(data);
    if (matchesKey(data, "escape")) {
      if (fresh) {
        this.ports.claimEscape();
        // A lone Escape may also be the first chunk of a paste opener.
        this.close();
      }
      return;
    }
    const step = matchesKey(data, "up") ? -1
      : matchesKey(data, "down") ? 1
        : matchesKey(data, "pageUp") ? -Infinity
          : matchesKey(data, "pageDown") || matchesKey(data, "space") ? Infinity
            : matchesKey(data, "home") ? -Number.MAX_SAFE_INTEGER
              : matchesKey(data, "end") ? Number.MAX_SAFE_INTEGER
                : 0;
    if (step === 0) return;
    const page = Math.max(1, this.page);
    const delta = step === -Infinity ? -page : step === Infinity ? page : step;
    reader.offset = Math.max(0, reader.offset + delta);
    this.ports.invalidate();
  }

  /**
   * Render the active reader, or undefined when there is no active reader (or
   * its current anchor no longer has a notice to show).
   */
  renderActive(
    owner: SettingsNoticeOwner,
    header: string,
    notice: { readonly notice: SettingsNotice; readonly disclosure: boolean } | undefined,
    cols: number,
    rows: number,
  ): SettingsPaneFrame | undefined {
    const reader = this.activeReader(owner);
    if (reader === undefined) return undefined;
    if (notice === undefined) {
      this.reader = undefined;
      return undefined;
    }
    if (reader.notice?.text !== notice.notice.text || reader.notice.type !== notice.notice.type) {
      reader.notice = notice.notice;
      reader.offset = 0;
    }
    const key = this.key(reader.owner);
    const prefix = notice.disclosure || notice.notice.type === "info" ? "" : "! ";
    const wrapped = wrapSettingsNoticeLines(`${prefix}${notice.notice.text}`, cols);
    const footerFor = (first: number, last: number, compact: boolean): string[] | undefined => {
      const position = `lines ${first}-${last} of ${wrapped.length}`;
      return wrapHintLines(compact
        ? ["up/down scroll", "pgup/pgdn page", "esc back", position]
        : [
          `${this.ports.hostKeys().toggleLabel} toggle`,
          "up/down pgup/pgdn scroll",
          `esc or ${key} back`,
          position,
          notice.disclosure ? "read only: answer on the screen" : "read only",
        ], cols);
    };
    let compact = false;
    let widest = footerFor(wrapped.length, wrapped.length, compact);
    if (widest === undefined || widest.length > rows - 2) {
      compact = true;
      widest = footerFor(wrapped.length, wrapped.length, compact);
    }
    if (widest === undefined || visibleWidth(header) > cols) return this.ports.renderTooSmall(cols, rows);
    const page = rows - 1 - widest.length;
    if (page < 1) return this.ports.renderTooSmall(cols, rows);
    this.page = page;
    reader.offset = Math.min(reader.offset, Math.max(0, wrapped.length - page));
    const shown = wrapped.slice(reader.offset, reader.offset + page);
    const footerLines = footerFor(reader.offset + 1, reader.offset + shown.length, compact) ?? widest;
    const role = notice.disclosure ? undefined : notice.notice.type === "info" ? "secondary" : "error";
    const lines: string[] = [wrapRow(header, cols, this.ports.paint("header"))];
    for (const line of shown) lines.push(role === undefined ? wrapRow(line, cols) : wrapRow(line, cols, this.ports.paint(role)));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines.slice(0, Math.max(0, rows - lines.length))) {
      lines.push(wrapRow(line, cols, this.ports.paint("hint")));
    }
    if (this.returnFence?.reader === reader) {
      this.markReturnDrawn(reader.owner, cols, rows, lines);
    }
    return { lines };
  }

  /** Clip a wrapped notice to a row budget, retaining a whole-notice cue. */
  clipNoticeLines(
    wrapped: readonly string[],
    cols: number,
    budget: number,
    key: string,
    suffix = "",
  ): { lines: string[]; clipped: boolean } | undefined {
    if (wrapped.length <= budget) return { lines: [...wrapped], clipped: false };
    if (budget < 1) return undefined;
    const cueText = `... ${key} read all${suffix}`;
    const room = cols - visibleWidth(cueText) - 1;
    if (room >= SETTINGS_NOTICE_CUE_MIN_TEXT) {
      const kept = wrapped.slice(0, budget);
      kept[budget - 1] = `${truncateToWidth(kept[budget - 1] ?? "", room, "")} ${cueText}`;
      return { lines: kept, clipped: true };
    }
    const cue = wrapHintLines([cueText], cols);
    if (cue === undefined || cue.length > budget) return undefined;
    return { lines: [...wrapped.slice(0, budget - cue.length), ...cue], clipped: true };
  }

  /** Fit one selected notice, moving an unplaceable cue into existing chrome. */
  fitNotice(
    notice: SettingsNotice,
    cols: number,
    budget: number,
    readerKey: string,
  ): SettingsNoticeFit {
    const rowsLeft = Math.max(0, budget);
    const wrapped = this.wrapNotice(notice, cols);
    if (wrapped.length <= rowsLeft) return { lines: wrapped, clipped: false };
    const fit = rowsLeft >= 1 ? this.clipNoticeLines(wrapped, cols, rowsLeft, readerKey) : undefined;
    if (fit !== undefined) return fit;
    return { lines: wrapped.slice(0, rowsLeft), clipped: true, cueInChrome: true };
  }

  /** Wrap a selected non-disclosure notice without shortening it. */
  wrapNotice(notice: SettingsNotice, cols: number): string[] {
    return wrapSettingsNoticeLines(`${notice.type === "info" ? "" : "! "}${notice.text}`, cols);
  }

  /** Put a reader cue in existing chrome, never in a menu or field row. */
  chrome(header: string, footer: string[], key: string, cols: number): string {
    let cue = `${key} read all`;
    if (visibleWidth(cue) > cols) {
      const compact = key.replace(/ctrl\+/g, "C-").replace(/shift\+/g, "S-").replace(/alt\+/g, "A-").replace(/super\+/g, "Win-")
        .replace(/pageUp$/, "PgUp").replace(/pageDown$/, "PgDn");
      cue = `${compact} read all`;
    }
    const title = `${header.trimEnd()} | ${cue} `;
    if (visibleWidth(title) <= cols) return title;
    const last = footer.length - 1;
    if (last >= 0) {
      const combined = `${footer[last]} | ${cue}`;
      footer[last] = visibleWidth(combined) <= cols ? combined : cue;
    }
    return header;
  }

  /** Offer the current anchor's clipped notice to the reader key. */
  offerCurrent(owner: SettingsNoticeOwner): void {
    const anchor = this.ports.anchor(owner);
    if (anchor !== undefined) this.offer = anchor;
  }
}
