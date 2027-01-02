/**
 * Focused contract tests for the private settings notice-reader owner.
 *
 * These drive the owner's real offer/open/scroll/suspend/restore/return
 * transitions with deterministic host capabilities. They deliberately do not
 * inspect private fields: the observable frames, leases, receipts, and input
 * decisions are the contract.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
} from "pi-session-host-tui";

import {
  SettingsNoticeReader,
  type SettingsNotice,
  type SettingsNoticeAnchor,
  type SettingsNoticeReaderPorts,
  type SettingsNoticeReaderSuspension,
} from "../src/session-host/sidebar-settings-notice-reader";
import { asHostKeyId } from "../src/session-host/host-shortcuts";

const CTRL_O = "\x0f";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ENTER_REPEAT = "\x1b[13;1:2u";
const ESC = "\x1b";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

function plain(lines: readonly string[]): string {
  return lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
}

function eventType(data: string, key: string): "press" | "repeat" | "release" | undefined {
  if (!matchesKey(data, asHostKeyId(key))) return undefined;
  if (isKeyRelease(data)) return "release";
  if (isKeyRepeat(data)) return "repeat";
  return "press";
}

function suffixLength(value: string, marker: string): number {
  for (let length = Math.min(value.length, marker.length - 1); length > 0; length -= 1) {
    if (value.endsWith(marker.slice(0, length))) return length;
  }
  return 0;
}

interface Fixture {
  readonly reader: SettingsNoticeReader;
  readonly events: {
    covered: string[];
    uncovered: Array<string | undefined>;
    cancelled: string[];
    escapes: number;
    invalidations: number;
  };
  readonly paste: { active: boolean; carry: string; routed: string[] };
  readonly claimedPackets: Set<string>;
  host: { toggleKey: string; returnToMainKey: string; toggleLabel: string };
  setAnchor(anchor: SettingsNoticeAnchor | undefined): void;
  render(notice: SettingsNotice, cols?: number, rows?: number): string | undefined;
}

/** A small deterministic host fixture; the reader still makes every decision. */
function fixture(onKeyCheck?: () => void, currentCandidateToken = (): number | undefined => undefined): Fixture {
  let anchor: SettingsNoticeAnchor | undefined = { owner: "review-settings", key: "screen:1" };
  let token = 10;
  const host = { toggleKey: "alt+left", returnToMainKey: "alt+right", toggleLabel: "Alt+Left" };
  const events = {
    covered: [] as string[],
    uncovered: [] as Array<string | undefined>,
    cancelled: [] as string[],
    escapes: 0,
    invalidations: 0,
  };
  const paste = { active: false, carry: "", routed: [] as string[] };
  const claimedPackets = new Set<string>();

  const routePaste = (data: string): boolean => {
    paste.routed.push(data);
    let owned = paste.active;
    let combined = paste.carry + data;
    paste.carry = "";
    for (;;) {
      const marker = paste.active ? PASTE_END : PASTE_START;
      const index = combined.indexOf(marker);
      if (index < 0) {
        const suffix = suffixLength(combined, marker);
        paste.carry = suffix === 0 ? "" : combined.slice(-suffix);
        if (combined === "\x1b" && !owned) return false;
        return owned || suffix > 0;
      }
      owned = true;
      paste.active = !paste.active;
      combined = combined.slice(index + marker.length);
    }
  };

  const ports: SettingsNoticeReaderPorts = {
    anchor: () => anchor,
    hostKeys: () => host,
    keyEventType: eventType,
    keyClaims: (_owner, packet) => {
      onKeyCheck?.();
      return claimedPackets.has(packet);
    },
    currentCandidateToken,
    nextRenderToken: () => ++token,
    cover: (owner) => { events.covered.push(owner); },
    uncover: (owner) => { events.uncovered.push(owner); },
    cancelReturn: (owner) => { events.cancelled.push(owner); },
    invalidate: () => { events.invalidations += 1; },
    claimReturnChord: () => undefined,
    claimEscape: () => { events.escapes += 1; },
    consumeFormEscapeClaim: () => false,
    consumeClaimedReturnChord: () => false,
    handleReservedToggle: () => false,
    paint: () => "",
    renderTooSmall: (cols, rows) => ({
      lines: Array.from({ length: rows }, (_, row) => row === 0 ? `too small ${cols}x${rows}` : ""),
      tooSmall: true,
    }),
    paste: {
      snapshot: () => ({ active: paste.active, carry: paste.carry }),
      route: routePaste,
      unblockLoneEscape: (data) => {
        if (!paste.active && data === ESC && paste.carry === ESC) paste.carry = "";
      },
      clearCarry: () => { paste.carry = ""; },
    },
  };
  const reader = new SettingsNoticeReader(ports);
  return {
    reader,
    events,
    paste,
    claimedPackets,
    host,
    setAnchor: (next) => { anchor = next; },
    render(notice, cols = 28, rows = 9): string | undefined {
      const frame = reader.renderActive("review-settings", " Review settings ", { notice, disclosure: false }, cols, rows);
      return frame === undefined ? undefined : plain(frame.lines);
    },
  };
}

const LONG_NOTICE: SettingsNotice = {
  text: "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon",
  type: "info",
};

function position(frame: string | undefined): { first: number; last: number } | undefined {
  const match = frame === undefined ? null : /lines (\d+)-(\d+) of (\d+)/.exec(frame);
  return match === null ? undefined : { first: Number(match[1]), last: Number(match[2]) };
}

function openReader(f: Fixture): void {
  f.reader.offerCurrent("review-settings");
  assert.equal(f.reader.openFromKey(CTRL_O, "review-settings"), true);
  assert.equal(f.reader.isActive("review-settings"), true);
}

test("reader key choice skips host and configured claims, and offers only the current anchor", () => {
  const f = fixture();
  f.host.toggleKey = "ctrl+o";
  f.host.returnToMainKey = "f2";
  f.claimedPackets.add("\x1bOR"); // F3 is claimed by the open settings screen.
  assert.equal(f.reader.key("review-settings"), "f4");

  const offered = fixture();
  offered.reader.offerCurrent("review-settings");
  offered.setAnchor({ owner: "review-settings", key: "screen:2" });
  assert.equal(offered.reader.openFromKey(CTRL_O, "review-settings"), false,
    "an offer for screen:1 cannot open on screen:2");
  offered.setAnchor({ owner: "review-settings", key: "screen:1" });
  assert.equal(offered.reader.openFromKey(CTRL_O, "review-settings"), true);
  assert.deepEqual(offered.events.covered, ["review-settings"]);
});

test("a render during key matching can renew the reader offer for the same anchor", () => {
  let renewed = false;
  const f = fixture(() => {
    if (renewed) return;
    renewed = true;
    f.setAnchor({ owner: "review-settings", key: "screen:1" });
    f.reader.beginFrame();
    f.reader.offerCurrent("review-settings");
  });
  f.reader.offerCurrent("review-settings");
  assert.equal(f.reader.openFromKey(CTRL_O, "review-settings"), true);
  assert.equal(renewed, true);
  assert.equal(f.reader.isActive("review-settings"), true);
});

test("reader scroll and anchor invalidation are owned transitions, not helper-only state", () => {
  const f = fixture();
  openReader(f);
  const top = f.render(LONG_NOTICE);
  assert.ok(position(top) !== undefined, top);
  f.reader.handleInput(DOWN, () => {});
  f.reader.handleInput(DOWN, () => {});
  const scrolled = f.render(LONG_NOTICE);
  assert.notEqual(scrolled, top);
  assert.ok((position(scrolled)?.first ?? 0) > (position(top)?.first ?? 0), `${top}\n${scrolled}`);

  f.setAnchor({ owner: "review-settings", key: "screen:2" });
  assert.equal(f.reader.isActive("review-settings"), false);
  assert.equal(f.render(LONG_NOTICE), undefined, "a reader cannot follow a different anchor");
});

test("leave suspension restores the same reader position and rejects a stale lease", () => {
  const f = fixture();
  openReader(f);
  f.render(LONG_NOTICE);
  f.reader.handleInput(DOWN, () => {});
  const before = f.render(LONG_NOTICE);
  const lease: SettingsNoticeReaderSuspension | undefined = f.reader.suspend("review-settings");
  assert.ok(lease !== undefined);
  assert.equal(f.reader.isActive("review-settings"), false);

  assert.equal(f.reader.restore("review-settings", lease), true);
  const restored = f.render(LONG_NOTICE);
  assert.equal(restored, before, "the same reader and scroll position return after decline");
  assert.ok(f.reader.returnPresentation() !== undefined, "the restored reader frame is offered for receipt");
  assert.equal(f.reader.restore("review-settings", lease), false, "a lease cannot be restored twice");
  assert.equal(f.reader.isActive("review-settings"), true, "a stale restore does not replace the live reader");

  const discarded = f.reader.suspend("review-settings");
  assert.ok(discarded !== undefined);
  f.reader.discard(discarded);
  assert.equal(f.reader.restore("review-settings", discarded), false);
});

test("a restored reader shares the candidate token current after key matching", () => {
  let token: number | undefined;
  let restoring = false;
  const f = fixture(() => { if (restoring) token = 81; }, () => token);
  openReader(f);
  const lease = f.reader.suspend("review-settings");
  assert.ok(lease);
  assert.equal(f.reader.restore("review-settings", lease), true);
  restoring = true;
  f.render(LONG_NOTICE);
  assert.equal(f.reader.returnPresentation()?.renderToken, 81);
  assert.equal(f.reader.settleReturn(81), true);
});

test("return authority stays closed until the exact written receipt and then fences held keys", () => {
  const f = fixture();
  openReader(f);
  f.reader.handleInput(CTRL_O, () => {}); // the reader key closes without starting a paste
  assert.equal(f.reader.isActive("review-settings"), false);

  f.reader.markReturnDrawn("review-settings", 40, 10, ["returned pane"]);
  const presentation = f.reader.returnPresentation();
  if (presentation === undefined) throw new Error("expected a return frame");
  assert.equal(f.reader.consumeReturn("x", "review-settings"), true, "an unwritten return consumes input");
  assert.equal(f.reader.settleReturn(presentation.renderToken + 1), false, "a stale receipt is refused");
  assert.equal(f.reader.consumeReturn("x", "review-settings"), true);
  assert.equal(f.reader.settleReturn(presentation.renderToken), true);
  assert.equal(f.reader.consumeReturn("x", "review-settings"), false, "a fresh key acts after receipt");
  assert.equal(f.reader.consumeReturn(ENTER_REPEAT, "review-settings"), true,
    "a key held in the reader cannot repeat on the returned pane");
  assert.equal(f.reader.consumeReturn(ENTER, "review-settings"), false, "a fresh Enter is allowed");
  assert.equal(f.reader.consumeReturn("\x1b[13;1:3u", "review-settings"), true, "its release is consumed");

  f.setAnchor({ owner: "review-settings", key: "screen:2" });
  assert.equal(f.reader.returnPresentation(), undefined, "a stale anchor cannot present the old return frame");
  assert.equal(f.reader.consumeReturn("x", "review-settings"), false);
});

test("a written too-small return advertises Escape but cancels only after its receipt", () => {
  const f = fixture();
  openReader(f);
  f.reader.handleInput(CTRL_O, () => {});
  const fallback = f.reader.offerReturnFallback({ lines: ["too small", ""], tooSmall: true }, 40, 2);
  assert.match(plain(fallback.lines), /esc back/);
  const presentation = f.reader.returnPresentation();
  if (presentation === undefined) throw new Error("expected a return frame");
  assert.equal(f.reader.consumeReturn(ESC, "review-settings"), true);
  assert.deepEqual(f.events.cancelled, [], "an unwritten fallback cannot cancel");
  assert.equal(f.reader.settleReturn(presentation.renderToken), true);
  assert.equal(f.reader.consumeReturn(ESC, "review-settings"), true);
  assert.deepEqual(f.events.cancelled, ["review-settings"], "the advertised Escape cancels once written");
  assert.equal(f.events.escapes, 1, "the cancelling Escape is fenced across focus changes");
});

test("a paste opener split across Back is discarded to its end before the returned pane accepts input", () => {
  const f = fixture();
  openReader(f);
  f.reader.handleInput(CTRL_O, () => {});
  assert.equal(f.reader.discardPasteBeforeReturn(PASTE_START.slice(0, 1), "review-settings"), true);
  assert.equal(f.reader.discardPasteBeforeReturn(`${PASTE_START.slice(1)}secret${PASTE_END}`, "review-settings"), true);
  assert.equal(f.paste.active, false);
  assert.equal(f.paste.carry, "");

  f.reader.markReturnDrawn("review-settings", 40, 10, ["returned pane"]);
  const presentation = f.reader.returnPresentation();
  if (presentation === undefined) throw new Error("expected a return frame");
  assert.equal(f.reader.settleReturn(presentation.renderToken), true);
  assert.equal(f.reader.discardPasteBeforeReturn("ordinary", "review-settings"), false,
    "a later ordinary key is not swallowed by the old paste fence");
});

test("stale leave leases cannot replace a newer reader or cross an anchor", () => {
  const f = fixture();
  openReader(f);
  const stale = f.reader.suspend("review-settings");
  assert.ok(stale !== undefined);
  f.reader.discard(stale);
  f.reader.offerCurrent("review-settings");
  assert.equal(f.reader.openFromKey(CTRL_O, "review-settings"), true, "a newer reader opens");
  assert.equal(f.reader.restore("review-settings", stale), false);
  assert.equal(f.reader.isActive("review-settings"), true, "the newer reader remains active");

  const moved = fixture();
  openReader(moved);
  const oldScreen = moved.reader.suspend("review-settings");
  assert.ok(oldScreen !== undefined);
  moved.setAnchor({ owner: "review-settings", key: "screen:2" });
  assert.equal(moved.reader.restore("review-settings", oldScreen), true, "the current leave is restored before anchor validation");
  assert.equal(moved.reader.isActive("review-settings"), false,
    "the old screen's reader cannot be restored onto screen:2");
  assert.equal(moved.render(LONG_NOTICE), undefined);
});
