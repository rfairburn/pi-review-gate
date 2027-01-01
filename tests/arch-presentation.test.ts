/**
 * Owner tests for the outer-terminal pointer (`outer-pointer.ts`), the two
 * stores it is built on, and the feature-frame receipts
 * (`feature-frame-owner.ts`) in the second half.
 *
 * Each owner runs for real against a scripted Sidebar and terminal, driven by the
 * same SGR/X10 bytes a terminal sends. Every case asserts what the owner did at
 * its seams: the exact mode writes, the exact Sidebar calls, the returned
 * outcome, and which later packets stay fenced. Timers are scripted, and no
 * process, file, socket, or real terminal is involved, so each case behaves the
 * same on every platform.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { computeHostLayout, type HostLayout, type HostPaneRect } from "../src/session-host/compositor";
import {
  createFeatureFrameOwner,
  type CreateFormClaim,
  type EditFormClaim,
  type FeatureFrameFacts,
  type FeatureFrameOwner,
  type FeatureFrameSidebar,
  type RemoteDeleteTarget,
  type SavedPickerClaim,
} from "../src/session-host/feature-frame-owner";
import type { SessionHostFrameDisposition } from "../src/session-host/frame-writer";
import { parseMouseInput } from "../src/session-host/input";
import { createMouseButtons, readMousePacket, type PointerGesture } from "../src/session-host/mouse-buttons";
import { chooseMouseCapture, createMouseCapture } from "../src/session-host/mouse-capture";
import { sameWrittenBoundary, type MouseFramePresentation } from "../src/session-host/mouse-presentation";
import {
  createOuterPointer,
  type OuterPointer,
  type PointerFacts,
  type PointerOutcome,
  type PointerSidebar,
} from "../src/session-host/outer-pointer";
import type { SidebarMousePresentation } from "../src/session-host/sidebar";
import type { TerminalMouseReportingRequest } from "../src/session-host/terminal-surface";

const PRESS_ONLY = "\x1b[?1000h";
const PRESS_ONLY_OFF = "\x1b[?1000l";
const DRAG = "\x1b[?1002h";
const DRAG_OFF = "\x1b[?1002l";
const SGR = "\x1b[?1006h";
const SGR_OFF = "\x1b[?1006l";

const CONSUMED: PointerOutcome = { deliberate: false, refresh: "none", forwardToMain: false };
const REDRAW: PointerOutcome = { deliberate: false, refresh: "redraw", forwardToMain: false };
const FORWARD: PointerOutcome = { deliberate: false, refresh: "none", forwardToMain: true };

const ROSTER: HostPaneRect = { column: 0, row: 1, cols: 30, rows: 20 };
const RIGHT: HostPaneRect = { column: 31, row: 1, cols: 69, rows: 20 };

function wide(over: Partial<HostLayout> = {}): HostLayout {
  return { cols: 100, rows: 21, headerRows: 1, native: RIGHT, sidebar: ROSTER, sidebarOverlay: false, ...over };
}

// The scripted roster draws one card, one host action row, and a scrollbar lane.
const CARD = { x: 4, y: 3 };
const ACTION_ROW = { x: 4, y: 8 };
const THUMB = { x: 29, y: 5 };
const TRACK = { x: 29, y: 15 };
// The scripted form slot draws one Review-settings list row.
const REVIEW_ROW = { x: 40, y: 6 };
const MAIN = { x: 50, y: 10 };

type Point = { readonly x: number; readonly y: number };

function sgr(button: number, at: Point, release = false): string {
  return `\x1b[<${button};${at.x + 1};${at.y + 1}${release ? "m" : "M"}`;
}

function x10(button: number, at: Point): string {
  return `\x1b[M${String.fromCharCode(32 + button, 33 + at.x, 33 + at.y)}`;
}

interface FrameScript {
  readonly name?: string;
  readonly layout?: HostLayout;
  readonly focus?: MouseFramePresentation["focus"];
  readonly key?: string;
  readonly overrides?: Partial<MouseFramePresentation>;
}

/** One host around the real owner: the facts are mutable and read live. */
class Host {
  readonly calls: string[] = [];
  readonly writes: string[] = [];
  redraws = 0;
  phase: PointerFacts["phase"] = "active";
  terminalStarted = true;
  layout: HostLayout = wide();
  local: TerminalMouseReportingRequest | undefined;
  remote: TerminalMouseReportingRequest | undefined;
  sourceCurrent = true;
  /** Refuses a write; it may also re-enter the owner the way a failing terminal does. */
  refuse: (sequence: string) => boolean = () => false;
  /** What the Sidebar does synchronously inside one of its own cancellations. */
  onSidebarCancel: (gesture: PointerGesture) => void = () => {};
  /** What one finished gesture changes in the Sidebar. */
  onFinish: () => void = () => {};
  canScroll = true;
  live: PointerGesture | undefined;
  focus: PointerSidebar["focus"] = "sidebar";
  selectedId: string | undefined = "a";
  visible = true;
  readonly pointer: OuterPointer;

  constructor() {
    const host = this;
    const cancel = (gesture: PointerGesture): void => {
      host.calls.push(`cancel ${gesture}`);
      if (host.live === gesture) host.live = undefined;
      host.onSidebarCancel(gesture);
    };
    const sidebar: PointerSidebar = {
      get focus() { return host.focus; },
      get selectedId() { return host.selectedId; },
      get visible() { return host.visible; },
      get sessionPointerActive() { return host.live === "session"; },
      get scrollbarDragActive() { return host.live === "scrollbar"; },
      get reviewPointerActive() { return host.live === "review-list"; },
      cancelSessionPointer: () => cancel("session"),
      cancelScrollbarDrag: () => cancel("scrollbar"),
      cancelReviewPointer: () => cancel("review-list"),
      focusMainFromNativeClick: () => {
        host.calls.push("focus main");
        if (!host.visible || host.focus !== "sidebar") return false;
        host.focus = "main";
        return true;
      },
    };
    this.pointer = createOuterPointer({
      facts: () => ({ phase: host.phase, terminalStarted: host.terminalStarted, layout: host.layout, sidebar }),
      requestedCapture: () => ({ local: host.local, remote: host.remote }),
      sourceIsCurrent: () => host.sourceCurrent,
      write: (sequence) => {
        if (host.refuse(sequence)) return false;
        host.writes.push(sequence);
        return true;
      },
      requestRedraw: () => { host.redraws += 1; },
    });
  }

  private map(name: string, authorizationKey: string): SidebarMousePresentation {
    const host = this;
    const on = (point: Point, pane: HostPaneRect, column: number, row: number): boolean =>
      column === point.x - pane.column && row === point.y - pane.row;
    const begin = (gesture: PointerGesture, hit: boolean): boolean => {
      if (!hit) return false;
      host.calls.push(`${name} begin ${gesture}`);
      host.live = gesture;
      return true;
    };
    const move = (gesture: PointerGesture, column: number, row: number): boolean => {
      host.calls.push(`${name} move ${gesture} ${column},${row}`);
      return host.live === gesture;
    };
    const finish = (gesture: PointerGesture): boolean => {
      host.calls.push(`${name} finish ${gesture}`);
      host.live = undefined;
      host.onFinish();
      return true;
    };
    return {
      authorizationKey,
      remoteClose: undefined,
      activateRosterAt: (column, row) => {
        host.calls.push(`${name} activate roster ${column},${row}`);
        return on(ACTION_ROW, ROSTER, column, row);
      },
      scrollRosterAt: (_column, _row, _cols, _rows, direction) => {
        host.calls.push(`${name} scroll roster ${direction}`);
        return true;
      },
      beginScrollbarAt: (column, row) => begin("scrollbar", on(THUMB, ROSTER, column, row)),
      jumpScrollbarAt: (column, row) => {
        if (!on(TRACK, ROSTER, column, row)) return false;
        host.calls.push(`${name} jump`);
        return true;
      },
      moveScrollbarAt: (column, row) => move("scrollbar", column, row),
      endScrollbarAt: () => finish("scrollbar"),
      activateSavedAt: () => false,
      activatePeerAt: () => false,
      activateFormRowAt: (column, row) => {
        host.calls.push(`${name} activate form ${column},${row}`);
        return true;
      },
      activateFormHostAt: () => false,
      beginSessionPointerAt: (column, row) => begin("session", on(CARD, ROSTER, column, row)),
      updateSessionPointerAt: (column, row) => move("session", column, row),
      finishSessionPointerAt: () => finish("session"),
      tickSessionPointerEdge: () => {
        host.calls.push(`${name} tick`);
        return host.canScroll;
      },
      beginReviewPointerAt: (column, row) => begin("review-list", on(REVIEW_ROW, RIGHT, column, row)),
      updateReviewPointerAt: (column, row) => move("review-list", column, row),
      finishReviewPointerAt: () => finish("review-list"),
      scrollReviewSettingsAt: (_column, _row, _cols, _rows, direction) => {
        host.calls.push(`${name} scroll review ${direction}`);
        return true;
      },
      cancelReviewPointer: () => {},
    };
  }

  frame(script: FrameScript = {}): MouseFramePresentation {
    return {
      layout: script.layout ?? this.layout,
      focus: script.focus ?? this.focus,
      sidebar: this.map(script.name ?? "map", script.key ?? "key"),
      nativeOwnerId: "row-a",
      nativeContent: (script.layout ?? this.layout).native,
      remoteContent: undefined,
      nativeGeometry: { cols: 69, rows: 20, revision: 1 },
      contentKey: "local|row-a",
      contentSource: "local|row-a",
      remoteCloseEpoch: 0,
      nativeInput: undefined,
      ...script.overrides,
    };
  }

  /** Composes one frame and has the writer report it written. */
  show(script: FrameScript = {}): MouseFramePresentation {
    const frame = this.frame(script);
    this.pointer.offer(frame).settle("written");
    return frame;
  }

  send(data: string): PointerOutcome {
    const mouse = parseMouseInput(data);
    assert.ok(mouse, `unparsed mouse packet ${JSON.stringify(data)}`);
    return this.pointer.route(data, mouse);
  }

  takeCalls(): string[] { return this.calls.splice(0); }
  takeWrites(): string[] { return this.writes.splice(0); }
}

interface GestureCase {
  readonly gesture: PointerGesture;
  readonly at: Point;
  /** Puts the matching pane on screen. */
  readonly open: (host: Host) => void;
  readonly begun: PointerOutcome;
  readonly moved: PointerOutcome;
  readonly released: PointerOutcome;
}

const GESTURES: readonly GestureCase[] = [
  {
    gesture: "session", at: CARD, open: () => {},
    begun: { deliberate: true, refresh: "none", forwardToMain: false },
    moved: CONSUMED,
    released: { deliberate: false, refresh: "layout", forwardToMain: false },
  },
  { gesture: "scrollbar", at: THUMB, open: () => {}, begun: REDRAW, moved: REDRAW, released: REDRAW },
  {
    gesture: "review-list", at: REVIEW_ROW,
    open: (host) => { host.focus = "form"; host.layout = wide({ form: RIGHT }); },
    begun: REDRAW,
    moved: CONSUMED,
    released: { deliberate: false, refresh: "layout", forwardToMain: false },
  },
];

/** A host whose ordinary press-only capture is up and whose gesture is held. */
function holding(entry: GestureCase): Host {
  const host = new Host();
  entry.open(host);
  host.pointer.syncCapture();
  host.show();
  assert.deepEqual(host.takeWrites(), [PRESS_ONLY, SGR]);
  assert.deepEqual(host.send(sgr(0, entry.at)), entry.begun);
  assert.deepEqual(host.takeCalls(), [`map begin ${entry.gesture}`]);
  assert.deepEqual(host.takeWrites(), [PRESS_ONLY_OFF, DRAG], "drag reporting lasts for this gesture");
  return host;
}

/** Draws Main uncovered and focused, where nothing but a fence stops a packet. */
function uncoverMain(host: Host): void {
  host.layout = wide();
  host.focus = "main";
  host.show();
}

/** The abandoned press still owns its own release, and only that one. */
function assertFencedUntilRelease(host: Host): void {
  uncoverMain(host);
  assert.deepEqual(host.send(sgr(32, MAIN)), CONSUMED, "motion of the abandoned press");
  assert.deepEqual(host.send(sgr(0, MAIN, true)), CONSUMED, "its own release");
  assert.deepEqual(host.takeCalls(), [], "neither packet reaches the Sidebar");
  assert.deepEqual(host.send(sgr(0, MAIN, true)), FORWARD, "the fence ends with that one release");
}

for (const entry of GESTURES) {
  test(`outer pointer: a ${entry.gesture} gesture owns its motion and its one release`, (t) => {
    useScriptedTimers(t);
    const host = holding(entry);
    const outside = { x: 90, y: 20 };
    const pane = entry.gesture === "review-list" ? RIGHT : ROSTER;
    assert.deepEqual(host.send(sgr(32, outside)), entry.moved);
    assert.deepEqual(host.send(sgr(0, outside, true)), entry.released);
    assert.deepEqual(host.takeCalls(), [
      `map move ${entry.gesture} ${outside.x - pane.column},${outside.y - pane.row}`,
      `map finish ${entry.gesture}`,
    ]);
    host.pointer.syncCapture();
    assert.deepEqual(host.takeWrites(), [DRAG_OFF, PRESS_ONLY]);
    uncoverMain(host);
    assert.deepEqual(host.send(sgr(0, MAIN, true)), FORWARD, "no fence outlives the release it waited for");
  });

  for (const [cause, abandon] of [
    ["revocation", (host: Host) => host.pointer.revoke()],
    ["reflow", (host: Host) => host.pointer.reflow()],
    ["editor handoff", (host: Host) => { host.phase = "suspended"; host.pointer.suspend(); host.phase = "active"; }],
  ] as const) {
    test(`outer pointer: ${cause} cancels a held ${entry.gesture} gesture and keeps its button fenced`, () => {
      const host = holding(entry);
      abandon(host);
      assert.deepEqual(host.takeCalls(), [`cancel ${entry.gesture}`]);
      assert.deepEqual(host.takeWrites(), [DRAG_OFF, PRESS_ONLY]);
      assertFencedUntilRelease(host);
    });
  }

  test(`outer pointer: a ${entry.gesture} gesture the Sidebar retired is followed on any settled frame`, () => {
    const host = holding(entry);
    const before = host.pointer.evidence().written;
    host.live = undefined;
    host.pointer.offer(host.frame()).settle("unchanged");
    assert.deepEqual(host.takeCalls(), [], "the Sidebar already ended its half");
    assert.deepEqual(host.takeWrites(), [DRAG_OFF, PRESS_ONLY]);
    assert.equal(host.pointer.evidence().written, before, "an unchanged frame publishes no evidence");
    assertFencedUntilRelease(host);
  });

  test(`outer pointer: motion the Sidebar refuses retires a ${entry.gesture} gesture without activating`, () => {
    const host = holding(entry);
    host.live = undefined;
    assert.deepEqual(host.send(sgr(32, entry.at)), CONSUMED);
    assert.equal(host.takeCalls().length, 1, "only the refused motion");
    assert.deepEqual(host.takeWrites(), [DRAG_OFF, PRESS_ONLY]);
    assertFencedUntilRelease(host);
  });

  test(`outer pointer: teardown drops a held ${entry.gesture} gesture without calling the Sidebar`, () => {
    const host = holding(entry);
    host.phase = "stopped";
    host.pointer.dispose();
    host.pointer.revoke();
    assert.deepEqual(host.takeCalls(), []);
    assert.deepEqual(host.takeWrites(), [], "a stopped host no longer syncs capture");
    assert.equal(host.pointer.releaseCapture("attempt-all"), true);
    assert.deepEqual(host.takeWrites(), [DRAG_OFF, SGR_OFF], "the temporary upgrade is what gets disabled");
  });
}

test("outer pointer: a card release reports a deliberate action only when the selection moved", () => {
  const host = holding(GESTURES[0]!);
  host.onFinish = () => { host.selectedId = "b"; };
  assert.deepEqual(host.send(sgr(0, CARD, true)), { deliberate: true, refresh: "layout", forwardToMain: false });
});

test("outer pointer: a release after the roster moved cancels instead of finishing", () => {
  const host = holding(GESTURES[0]!);
  host.layout = wide({ sidebar: { ...ROSTER, cols: 24 } });
  assert.deepEqual(host.send(sgr(0, CARD, true)), REDRAW);
  assert.deepEqual(host.takeCalls(), ["cancel session"]);
  assert.deepEqual(host.takeWrites(), [DRAG_OFF, PRESS_ONLY]);
});

test("outer pointer: the fence exists before the Sidebar's own cancellation re-enters the owner", () => {
  const host = holding(GESTURES[0]!);
  const seen: unknown[] = [];
  host.onSidebarCancel = () => {
    // Main's onInvalidate path, plus the packet a fence must already stop.
    host.pointer.sidebarInvalidated();
    host.pointer.syncCapture();
    seen.push(host.takeWrites(), host.send(sgr(0, MAIN, true)));
  };
  host.pointer.revoke();
  assert.deepEqual(seen, [[DRAG_OFF, PRESS_ONLY], CONSUMED]);
  assert.deepEqual(host.takeCalls(), ["cancel session"], "the re-entry cancels nothing twice");
  assert.deepEqual(host.takeWrites(), [], "the outer cancellation has nothing left to change");
});

test("outer pointer: unrelated input retires a Review press with the Sidebar first, and keeps its own route", () => {
  for (const [packet, expected] of [
    [sgr(64, REVIEW_ROW), ["cancel review-list", "map scroll review -1"]],
    [sgr(2, REVIEW_ROW), ["cancel review-list"]],
  ] as const) {
    const host = holding(GESTURES[2]!);
    const during: string[][] = [];
    host.onSidebarCancel = () => {
      host.pointer.syncCapture();
      during.push(host.takeWrites());
    };
    host.send(packet);
    assert.deepEqual(during, [[]], "the press still held capture while the Sidebar dropped it");
    assert.deepEqual(host.takeCalls(), expected);
    assert.deepEqual(host.takeWrites(), [DRAG_OFF, PRESS_ONLY]);
    assertFencedUntilRelease(host);
  }
});

test("outer pointer: a fresh press of the held Review button starts over under its own authorization", () => {
  const host = holding(GESTURES[2]!);
  assert.deepEqual(host.send(sgr(0, REVIEW_ROW)), REDRAW);
  assert.deepEqual(host.takeCalls(), ["cancel review-list", "map begin review-list"]);
  assert.deepEqual(host.send(sgr(0, REVIEW_ROW, true)), GESTURES[2]!.released);
  assert.deepEqual(host.takeCalls(), ["map finish review-list"]);
});

test("outer pointer: a wheel report never ends a held card or lane gesture", () => {
  for (const entry of GESTURES.slice(0, 2)) {
    const host = holding(entry);
    assert.deepEqual(host.send(sgr(65, CARD)), REDRAW);
    assert.deepEqual(host.takeCalls(), ["map scroll roster 1"]);
    assert.deepEqual(host.send(sgr(0, CARD, true)), entry.released);
  }
});

test("outer pointer: an anonymous legacy release completes a Review press only when one button was down", () => {
  const alone = new Host();
  GESTURES[2]!.open(alone);
  alone.pointer.syncCapture();
  alone.show();
  alone.send(x10(0, REVIEW_ROW));
  alone.takeCalls();
  assert.deepEqual(alone.send(x10(3, REVIEW_ROW)), GESTURES[2]!.released);
  assert.deepEqual(alone.takeCalls(), ["map finish review-list"]);

  const overlapped = new Host();
  GESTURES[2]!.open(overlapped);
  overlapped.pointer.syncCapture();
  overlapped.show();
  overlapped.send(x10(2, REVIEW_ROW));
  overlapped.send(x10(0, REVIEW_ROW));
  overlapped.takeCalls();
  assert.deepEqual(overlapped.send(x10(3, REVIEW_ROW)), CONSUMED);
  assert.deepEqual(overlapped.takeCalls(), ["cancel review-list"], "it may have been the other button");
  uncoverMain(overlapped);
  assert.deepEqual(overlapped.send(x10(3, MAIN)), CONSUMED, "the second release accounts for both");
  assert.deepEqual(overlapped.send(x10(3, MAIN)), FORWARD);
  assert.deepEqual(overlapped.takeCalls(), []);
});

test("outer pointer: a frame offered before a reflow authorizes no roster press when it settles late", () => {
  const host = new Host();
  host.show();
  const late = host.pointer.offer(host.frame({ name: "late" }));
  host.pointer.reflow();
  late.settle("written");
  assert.deepEqual(host.send(sgr(0, CARD)), CONSUMED, "the same size does not revive it");
  assert.deepEqual(host.takeCalls(), []);
  host.send(sgr(0, CARD, true));

  const fresh = host.pointer.offer(host.frame({ name: "fresh" }));
  fresh.settle("unchanged");
  assert.deepEqual(host.send(sgr(0, CARD)), CONSUMED, "an unchanged frame is not an actual write");
  host.send(sgr(0, CARD, true));
  fresh.settle("written");
  host.send(sgr(0, CARD));
  assert.deepEqual(host.takeCalls(), ["fresh begin session"]);
});

test("outer pointer: a press is consumed while a different target waits to be written", () => {
  const host = new Host();
  host.show({ name: "shown", key: "one" });
  const pending = host.pointer.offer(host.frame({ name: "next", key: "two" }));
  assert.equal(pending.requiresWrite, true);
  assert.deepEqual(host.send(sgr(0, ACTION_ROW)), CONSUMED);
  assert.deepEqual(host.takeCalls(), []);
  host.send(sgr(0, ACTION_ROW, true));
  pending.settle("written");
  host.send(sgr(0, ACTION_ROW));
  assert.deepEqual(host.takeCalls(), ["next activate roster 4,7"]);
});

test("outer pointer: an offer is compared with both the written frame and the latest candidate", () => {
  const host = new Host();
  const offer = (key: string) => host.pointer.offer(host.frame({ key }));
  const first = offer("one");
  assert.equal(first.requiresWrite, false, "nothing to differ from yet");
  first.settle("written");
  assert.equal(offer("one").requiresWrite, false);
  assert.equal(offer("two").requiresWrite, true, "differs from the written frame");
  assert.equal(offer("one").requiresWrite, true, "matches the screen, but not the candidate queued behind it");
  host.pointer.forgetFrames();
  assert.deepEqual(host.pointer.evidence(), { written: undefined, latest: undefined });
  assert.equal(offer("three").requiresWrite, false);
});

test("mouse presentation: a drawn remote row or native input fact crosses the written boundary without new bytes", () => {
  const host = new Host();
  const base = host.frame();
  const row = {
    hostId: "h", hostRunId: "run", rowId: "r", row: 2, height: 4, cols: 30, rows: 20,
    focus: "sidebar", title: "Title", hostLabel: "Host",
  } as const;
  const remoteClose = { ...row, lifecycle: "alive", hasLiveProcess: true, idle: false } as const;
  const remoteEdit = { ...row, nativeSessionId: "n", nativeSessionEpoch: 1 };
  const remoteNativeEdit = { ...row, backend: "codex", nativeNameSelection: "one" } as const;
  const geometry = { cols: 69, rows: 20, revision: 1 };
  const nativeInput: NonNullable<MouseFramePresentation["nativeInput"]> = {
    hostId: "h", hostRunId: "run", rowId: "r", selectionGeneration: 1, subscriptionId: "s",
    source: { hostRunId: "run", sessionId: "r", phase: "startup", geometry, viewerRevision: 1, sourceToken: "t" },
    inputModes: {
      kittyFlags: 0, applicationCursorKeys: false, applicationKeypad: false, bracketedPaste: false,
      mouseTracking: "none", modifyOtherKeys: 0, mouseEncoding: "default",
    },
    geometry, nativeContent: RIGHT, resizeEpoch: 0, policyGeneration: 0,
  };
  const drawn = (sidebar: Partial<SidebarMousePresentation>, input = nativeInput) =>
    host.frame({ overrides: { sidebar: { ...base.sidebar, ...sidebar }, nativeInput: input } });
  const rows = { remoteClose, remoteEdit, remoteNativeEdit };
  const shown = drawn(rows);
  assert.equal(sameWrittenBoundary(shown, drawn({
    remoteClose: { ...remoteClose }, remoteEdit: { ...remoteEdit }, remoteNativeEdit: { ...remoteNativeEdit },
  }, { ...nativeInput })), true);
  for (const [name, next] of [
    ["idleness", drawn({ ...rows, remoteClose: { ...remoteClose, idle: true } })],
    ["no highlight", drawn({ ...rows, remoteClose: undefined })],
    ["conversation epoch", drawn({ ...rows, remoteEdit: { ...remoteEdit, nativeSessionEpoch: 2 } })],
    ["name selection", drawn({ ...rows, remoteNativeEdit: { ...remoteNativeEdit, nativeNameSelection: "two" } })],
    ["input modes", drawn(rows, { ...nativeInput, inputModes: { ...nativeInput.inputModes, bracketedPaste: true } })],
    ["input preference", drawn(rows, { ...nativeInput, policyGeneration: 1 })],
  ] as const) assert.equal(sameWrittenBoundary(shown, next), false, name);
});

test("mouse presentation: every authorizing fact crosses the written boundary on its own", () => {
  const host = new Host();
  const base = host.frame();
  assert.equal(sameWrittenBoundary(base, host.frame()), true, "compared by value, not identity");
  const changed: Partial<MouseFramePresentation>[] = [
    { focus: "main" },
    { nativeOwnerId: "row-b" },
    { nativeContent: { ...RIGHT, cols: 10 } },
    { nativeGeometry: { cols: 69, rows: 20, revision: 2 } },
    { remoteContent: { rect: RIGHT, subscriptionId: "s", geometryRevision: 1 } },
    { contentKey: "remote|x" },
    { remoteCloseEpoch: 1 },
    { layout: wide({ form: RIGHT }) },
    { sidebar: { ...base.sidebar, authorizationKey: "other" } },
  ];
  for (const overrides of changed) {
    assert.equal(sameWrittenBoundary(base, host.frame({ overrides })), false, Object.keys(overrides)[0]);
  }
});

test("outer pointer: composing a layout retires only a Review press, reconciling one also ends roster gestures", () => {
  const hidden = wide({ sidebar: undefined });
  for (const entry of GESTURES.slice(0, 2)) {
    const host = holding(entry);
    host.pointer.layoutChanging(hidden, "compose");
    assert.deepEqual(host.takeCalls(), []);
    host.pointer.layoutChanging(wide(), "reconcile");
    assert.deepEqual(host.takeCalls(), [], "a roster that stays drawn keeps its gesture");
    host.pointer.layoutChanging(hidden, "reconcile");
    assert.deepEqual(host.takeCalls(), [`cancel ${entry.gesture}`]);
  }
  for (const cause of ["compose", "reconcile"] as const) {
    const host = holding(GESTURES[2]!);
    host.pointer.layoutChanging(host.layout, cause);
    assert.deepEqual(host.takeCalls(), []);
    host.pointer.layoutChanging(wide({ form: { ...RIGHT, row: 3, rows: 18 } }), cause);
    assert.deepEqual(host.takeCalls(), ["cancel review-list"], "a moved slot ends the press even if it moves back");
  }
});

test("outer pointer: the Sidebar's own invalidation withdraws a retired Review press without a frame", () => {
  const host = holding(GESTURES[2]!);
  host.pointer.sidebarInvalidated();
  assert.deepEqual(host.takeWrites(), [], "a live press keeps drag reporting");
  host.live = undefined;
  host.pointer.sidebarInvalidated();
  assert.deepEqual(host.takeWrites(), [DRAG_OFF, PRESS_ONLY]);
  assertFencedUntilRelease(host);
});

test("outer pointer: host panes consume every report, and a confirmation owns the right-hand slot", () => {
  const host = new Host();
  host.focus = "confirm";
  host.layout = wide({ form: RIGHT });
  host.show();
  assert.deepEqual(host.send(sgr(0, MAIN)), CONSUMED);
  assert.deepEqual(host.send(sgr(0, MAIN, true)), CONSUMED);
  assert.deepEqual(host.takeCalls(), []);

  host.focus = "form";
  host.show();
  assert.deepEqual(host.send(sgr(0, MAIN)), { deliberate: false, refresh: "layout", forwardToMain: false });
  assert.deepEqual(host.takeCalls(), ["map activate form 19,9"]);
  assert.deepEqual(host.send(sgr(0, MAIN, true)), CONSUMED);
  assert.deepEqual(host.send(sgr(0, TRACK)), REDRAW);
  assert.deepEqual(host.takeCalls(), ["map jump"]);
  assert.deepEqual(host.send(sgr(0, TRACK, true)), CONSUMED);
  assert.deepEqual(host.send(sgr(66, CARD)), CONSUMED, "a horizontal notch scrolls nothing");
  assert.deepEqual(host.takeCalls(), []);
});

test("outer pointer: a focus click fences its button before the focus change raises reporting", () => {
  const host = new Host();
  host.pointer.syncCapture();
  host.show();
  host.takeWrites();
  assert.deepEqual(host.send(sgr(0, MAIN)), { deliberate: true, refresh: "layout", forwardToMain: false });
  assert.deepEqual(host.takeCalls(), ["focus main"]);
  // Narrow Main now shows only the child, which asked for hover reporting.
  host.local = { mouseTracking: "any", mouseEncoding: "sgr" };
  host.layout = wide({ sidebar: undefined });
  host.pointer.syncCapture();
  assert.deepEqual(host.takeWrites(), [PRESS_ONLY_OFF, "\x1b[?1003h"]);
  assert.deepEqual(host.send(sgr(32, MAIN)), CONSUMED);
  assert.deepEqual(host.send(x10(3, MAIN)), CONSUMED, "an anonymous release cannot end a named press");
  assert.deepEqual(host.send(sgr(0, MAIN, true)), CONSUMED);
  assert.deepEqual(host.send(sgr(0, MAIN)), FORWARD, "the next press belongs to Main");
});

test("outer pointer: a focus click needs drawn content, a current source, and a remote frame after the reflow", () => {
  const remote: Partial<MouseFramePresentation> = {
    nativeOwnerId: undefined,
    nativeContent: undefined,
    nativeGeometry: undefined,
    remoteContent: { rect: RIGHT, subscriptionId: "s", geometryRevision: 1 },
    contentKey: "remote|a",
    contentSource: "remote|a|seq=1",
  };
  const cases: [string, FrameScript, (host: Host) => void, boolean][] = [
    ["local", {}, () => {}, true],
    ["padding", { overrides: { nativeContent: { ...RIGHT, cols: 5 } } }, () => {}, false],
    ["replaced source", {}, (host) => { host.sourceCurrent = false; }, false],
    ["local after reflow", {}, (host) => host.pointer.reflow(), true],
    ["remote", { overrides: remote }, () => {}, true],
    ["remote after reflow", { overrides: remote }, (host) => host.pointer.reflow(), false],
    ["newer candidate", {}, (host) => { host.pointer.offer(host.frame({ overrides: remote })); }, false],
  ];
  for (const [name, script, then, focuses] of cases) {
    const host = new Host();
    host.show(script);
    then(host);
    const outcome = host.send(sgr(0, MAIN));
    assert.equal(outcome.deliberate, focuses, name);
    assert.equal(outcome.forwardToMain, !focuses, name);
    assert.deepEqual(host.takeCalls(), focuses ? ["focus main"] : [], name);
  }
});

test("outer pointer: a legacy focus press keeps releases reported until every button is accounted for", () => {
  const host = new Host();
  host.pointer.syncCapture();
  host.show();
  host.send(x10(0, MAIN));
  host.layout = wide({ sidebar: undefined });
  host.local = { mouseTracking: "x10", mouseEncoding: "default" };
  host.takeWrites();
  host.pointer.syncCapture();
  assert.deepEqual(host.takeWrites(), [], "mode 9 would never report the release");
  assert.deepEqual(host.send(x10(2, MAIN)), CONSUMED, "an overlapping press cannot be told apart");
  assert.deepEqual(host.send(x10(3, MAIN)), CONSUMED);
  assert.deepEqual(host.takeWrites(), [], "one of two releases is not enough");
  assert.deepEqual(host.send(x10(3, MAIN)), CONSUMED);
  assert.deepEqual(host.takeWrites(), [PRESS_ONLY_OFF, "\x1b[?9h"]);
  assert.deepEqual(host.send(x10(0, MAIN)), FORWARD);
});

test("outer pointer: a hidden host pane drops ordinary presses but never a gesture's fence", () => {
  const host = holding(GESTURES[0]!);
  host.pointer.reflow();
  host.takeCalls();
  host.send(sgr(2, ACTION_ROW));
  host.layout = wide({ sidebar: undefined });
  host.pointer.syncCapture();
  assert.deepEqual(host.send(sgr(2, MAIN, true)), FORWARD, "its release could no longer be reported");
  assert.deepEqual(host.send(sgr(0, MAIN, true)), CONSUMED, "the abandoned card press is still owned");
});

test("outer pointer: an editor handoff drops ordinary host presses but not a focus click's fence", () => {
  const host = new Host();
  host.show();
  host.send(sgr(2, ACTION_ROW));
  host.send(sgr(0, MAIN));
  host.pointer.suspend();
  uncoverMain(host);
  assert.deepEqual(host.send(sgr(2, MAIN, true)), FORWARD);
  assert.deepEqual(host.send(sgr(0, MAIN, true)), CONSUMED);
});

test("outer pointer: an inactive host routes nothing, and only a stopped or unstarted one stops syncing", () => {
  const host = new Host();
  host.show();
  for (const phase of ["suspended", "stopped"] as const) {
    host.phase = phase;
    assert.deepEqual(host.send(sgr(0, CARD)), CONSUMED);
  }
  host.pointer.syncCapture();
  assert.deepEqual(host.takeWrites(), []);
  host.phase = "active";
  host.terminalStarted = false;
  host.pointer.syncCapture();
  assert.deepEqual(host.takeWrites(), []);
  host.phase = "suspended";
  host.terminalStarted = true;
  host.pointer.syncCapture();
  assert.deepEqual(host.takeWrites(), [PRESS_ONLY, SGR]);
  assert.deepEqual(host.takeCalls(), []);
});

test("outer pointer: a refused mode write may tear the owner down while a press is being taken", () => {
  const host = new Host();
  host.pointer.syncCapture();
  host.show();
  host.takeWrites();
  host.refuse = (sequence) => {
    if (sequence !== DRAG) return false;
    host.phase = "stopped";
    host.pointer.dispose();
    host.pointer.revoke();
    return true;
  };
  host.send(sgr(0, CARD));
  assert.deepEqual(host.takeCalls(), ["map begin session"], "teardown leaves the Sidebar alone");
  assert.deepEqual(host.takeWrites(), [PRESS_ONLY_OFF]);
  assert.equal(host.pointer.releaseCapture("attempt-all"), true);
  assert.deepEqual(host.takeWrites(), [SGR_OFF], "only the mode that is really still on");
});

// --- The edge-hold timer. ---

interface ScriptedTimer { readonly run: () => void; readonly ms: number | undefined; unrefs: number; cleared: boolean }

/** Replaces the global timers with handles the test fires itself. */
function useScriptedTimers(t: TestContext): { readonly all: ScriptedTimer[]; pending(): ScriptedTimer[] } {
  const all: ScriptedTimer[] = [];
  const handles = new Map<unknown, ScriptedTimer>();
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms?: number) => {
    const timer: ScriptedTimer = {
      ms, unrefs: 0, cleared: false,
      run: () => { timer.cleared = true; callback(); },
    };
    const handle = { unref: () => { timer.unrefs += 1; } };
    handles.set(handle, timer);
    all.push(timer);
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle: unknown) => {
    const timer = handles.get(handle);
    if (timer !== undefined) timer.cleared = true;
  });
  return { all, pending: () => all.filter((timer) => !timer.cleared) };
}

test("outer pointer: an edge hold steps once per written frame and never on its own", (t) => {
  const timers = useScriptedTimers(t);
  const host = holding(GESTURES[0]!);
  assert.equal(timers.all.length, 0, "the press alone arms nothing");
  host.send(sgr(32, CARD));
  assert.deepEqual(timers.pending().map(({ ms, unrefs }) => ({ ms, unrefs })), [{ ms: 120, unrefs: 1 }]);
  host.takeCalls();

  timers.pending()[0]!.run();
  assert.deepEqual(host.takeCalls(), ["map tick"]);
  assert.equal(host.redraws, 1);
  assert.equal(timers.pending().length, 0, "a scrolled step waits for its frame");

  const scrolled = host.pointer.offer(host.frame({ name: "scrolled" }));
  scrolled.settle("unchanged");
  assert.equal(timers.pending().length, 0, "only an actual write re-arms");
  scrolled.settle("written");
  scrolled.settle("written");
  assert.equal(timers.pending().length, 1, "never a second timer");
  host.canScroll = false;
  timers.pending()[0]!.run();
  assert.deepEqual(host.takeCalls(), ["scrolled tick"], "each step uses the frame on screen");
  assert.equal(host.redraws, 1);
  assert.equal(timers.pending().length, 0, "a list at its end stops");
});

test("outer pointer: whatever ends a card drag also ends its edge timer", (t) => {
  const timers = useScriptedTimers(t);
  const endings: [string, (host: Host) => void][] = [
    ["release", (host) => { host.send(sgr(0, CARD, true)); }],
    ["reflow", (host) => host.pointer.reflow()],
    ["handoff", (host) => host.pointer.suspend()],
    ["revocation", (host) => host.pointer.revoke()],
    ["teardown", (host) => host.pointer.dispose()],
    ["Sidebar retirement", (host) => { host.live = undefined; host.pointer.offer(host.frame()).settle("unchanged"); }],
  ];
  for (const [name, end] of endings) {
    const host = holding(GESTURES[0]!);
    host.send(sgr(32, CARD));
    assert.equal(timers.pending().length, 1, name);
    end(host);
    assert.equal(timers.pending().length, 0, name);
  }
});

test("outer pointer: an edge step over a roster that moved cancels the drag", (t) => {
  const timers = useScriptedTimers(t);
  const host = holding(GESTURES[0]!);
  host.send(sgr(32, CARD));
  host.takeCalls();
  host.layout = wide({ sidebar: { ...ROSTER, rows: 10 } });
  timers.pending()[0]!.run();
  assert.deepEqual(host.takeCalls(), ["cancel session"]);
  assert.equal(host.redraws, 0);
  assertFencedUntilRelease(host);
});

// --- The reporting modes. ---

test("mouse capture: the least permissive mode that still serves every current need", () => {
  const request = (mouseTracking: TerminalMouseReportingRequest["mouseTracking"],
    mouseEncoding: TerminalMouseReportingRequest["mouseEncoding"] = "sgr") => ({ mouseTracking, mouseEncoding });
  const none = {
    local: undefined, remote: undefined, hostPaneVisible: false, gestureHeld: false, awaitingLegacyRelease: false,
  };
  const cases: [string, Partial<Parameters<typeof chooseMouseCapture>[0]>, number | undefined, boolean][] = [
    ["nothing", {}, undefined, false],
    ["host pane", { hostPaneVisible: true }, 1000, true],
    ["host pane over a press-only child", { hostPaneVisible: true, local: request("x10") }, 1000, true],
    ["host pane beside a hovering child", { hostPaneVisible: true, local: request("any") }, 1003, true],
    ["press-only child alone", { local: request("x10", "default") }, 9, true],
    ["pixel coordinates are never requested", { local: request("any", "sgr-pixels") }, undefined, false],
    ["remote owner", { remote: request("vt200"), hostPaneVisible: true }, 1000, true],
    ["press-only remote owner", { remote: request("x10"), hostPaneVisible: true }, 9, true],
    ["silent remote owner", { remote: request("none"), hostPaneVisible: true }, 1000, true],
    ["gesture", { hostPaneVisible: true, gestureHeld: true }, 1002, true],
    ["gesture over a stronger child", { hostPaneVisible: true, gestureHeld: true, local: request("any") }, 1003, true],
    ["gesture with no capture to raise", { gestureHeld: true }, undefined, false],
    ["legacy focus release", { awaitingLegacyRelease: true }, 1000, true],
    ["legacy focus release over press-only", { awaitingLegacyRelease: true, local: request("x10") }, 1000, true],
    ["legacy focus release already covered", { awaitingLegacyRelease: true, local: request("drag") }, 1002, true],
  ];
  for (const [name, needs, tracking, sgrEncoding] of cases) {
    assert.deepEqual(chooseMouseCapture({ ...none, ...needs }), { tracking, sgr: sgrEncoding }, name);
  }
});

test("mouse capture: a refused write at any transition leaves exactly what is really enabled", () => {
  // From press-only reporting to hover without cell encoding: three writes.
  const sequence = [PRESS_ONLY_OFF, "\x1b[?1003h", SGR_OFF];
  const remaining = [
    [PRESS_ONLY_OFF, SGR_OFF],
    [SGR_OFF],
    ["\x1b[?1003l", SGR_OFF],
  ];
  for (let failing = 0; failing < sequence.length; failing += 1) {
    const writes: string[] = [];
    let refused: string | undefined;
    const capture = createMouseCapture({
      write: (next) => {
        if (next === refused) return false;
        writes.push(next);
        return true;
      },
      onReleasesLost: () => { throw new Error("releases stay reported"); },
    });
    capture.apply({ tracking: 1000, sgr: true });
    refused = sequence[failing];
    writes.length = 0;
    capture.apply({ tracking: 1003, sgr: false });
    assert.deepEqual(writes, sequence.slice(0, failing), `stops at write ${failing + 1}`);
    refused = undefined;
    writes.length = 0;
    assert.equal(capture.release("stop-on-failure"), true);
    assert.deepEqual(writes, remaining[failing], `after refused write ${failing + 1}`);
    writes.length = 0;
    assert.equal(capture.release("attempt-all"), true);
    assert.deepEqual(writes, [], "nothing is disabled twice");
  }
});

test("mouse capture: a handoff stops at the first failure, shutdown attempts both modes", () => {
  for (const [policy, attempted] of [
    ["stop-on-failure", [DRAG_OFF]],
    ["attempt-all", [DRAG_OFF, SGR_OFF]],
  ] as const) {
    const attempts: string[] = [];
    let refused = "";
    const capture = createMouseCapture({
      write: (next) => { attempts.push(next); return next !== refused; },
      onReleasesLost: () => {},
    });
    capture.apply({ tracking: 1002, sgr: true });
    attempts.length = 0;
    refused = DRAG_OFF;
    assert.equal(capture.release(policy), false);
    assert.deepEqual(attempts, attempted, policy);
  }
});

test("mouse capture: losing release reports is announced before the old mode is disabled", () => {
  const events: string[] = [];
  const capture = createMouseCapture({
    write: (next) => { events.push(next); return true; },
    onReleasesLost: () => { events.push("releases lost"); },
  });
  capture.apply({ tracking: 1000, sgr: false });
  assert.equal(capture.pressOnly(), false);
  capture.apply({ tracking: 9, sgr: false });
  assert.equal(capture.pressOnly(), true);
  capture.apply({ tracking: 9, sgr: false });
  assert.deepEqual(events, [PRESS_ONLY, "releases lost", PRESS_ONLY_OFF, "\x1b[?9h"]);
});

// --- Button ownership. ---

function packet(data: string) {
  const mouse = parseMouseInput(data);
  assert.ok(mouse);
  return readMousePacket(data, mouse);
}

test("mouse buttons: an anonymous release ends only what it can account for", () => {
  const release = x10(3, MAIN);
  const cases: [string, (buttons: ReturnType<typeof createMouseButtons>) => void, string, boolean][] = [
    ["host press", (buttons) => buttons.hold(0, "host"), release, false],
    ["named focus press", (buttons) => buttons.hold(0, "main-focus"), release, true],
    ["legacy focus press", (buttons) => buttons.hold(0, "main-focus-legacy"), release, false],
    ["legacy focus press, SGR release", (buttons) => buttons.hold(0, "main-focus-legacy"), sgr(3, MAIN, true), true],
    ["retired card press", (buttons) => { buttons.hold(0, "session"); buttons.retireGesture("session"); }, release, false],
    ["retired Review press", (buttons) => { buttons.hold(0, "review-list"); buttons.retireGesture("review-list"); }, release, false],
    ["retired Review press, other button down", (buttons) => {
      buttons.observe(packet(x10(1, MAIN)), false);
      buttons.observe(packet(x10(2, MAIN)), false);
      buttons.hold(0, "review-list");
      buttons.retireGesture("review-list");
    }, release, true],
  ];
  for (const [name, hold, data, kept] of cases) {
    const buttons = createMouseButtons();
    hold(buttons);
    const anonymous = packet(data);
    buttons.observe(anonymous, false);
    assert.equal(buttons.release(anonymous).consumed, true, name);
    assert.equal(buttons.owns(0), kept, name);
  }
  const wheel = packet(sgr(64, MAIN, true));
  const buttons = createMouseButtons();
  buttons.hold(0, "host");
  assert.equal(buttons.release(wheel).consumed, false, "a wheel report is never a button release");
  assert.equal(buttons.owns(0), true);
});

test("mouse buttons: press-only capture lists no press, and a repeated press accounts for a lost release", () => {
  const press = packet(x10(0, MAIN));
  const other = packet(x10(2, MAIN));
  const release = packet(x10(3, MAIN));
  const pressOnly = createMouseButtons();
  pressOnly.observe(press, true);
  assert.equal(pressOnly.observe(release, true), undefined);

  const buttons = createMouseButtons();
  buttons.observe(press, false);
  buttons.observe(other, false);
  assert.equal(buttons.observe(release, false), undefined, "two buttons were down");
  buttons.observe(press, false);
  assert.equal(buttons.observe(release, false), undefined, "both are still unaccounted for");
  buttons.observe(release, false);
  buttons.observe(other, false);
  assert.equal(buttons.observe(release, false), 2, "the accounting started over");
});

test("mouse buttons: a side button never aliases the button it shares low bits with", () => {
  const buttons = createMouseButtons();
  const side = packet(sgr(128, MAIN));
  assert.deepEqual({ button: side.button, press: side.press, leftPress: side.leftPress }, { button: 128, press: true, leftPress: false });
  buttons.hold(0, "host");
  assert.equal(buttons.release(packet(sgr(128, MAIN, true))).consumed, false);
  assert.equal(buttons.release(packet(sgr(0, MAIN, true))).consumed, true);
  assert.equal(packet(sgr(4, CARD)).leftPress, false, "a modified press activates nothing");
});

// --- Feature-frame receipts: what a confirming action may still name. ---

const WIDE_SCREEN = { cols: 100, rows: 21 };
const NARROW_SCREEN = { cols: 60, rows: 21 };
const CLOSE_TARGET = { hostId: "host", hostRunId: "run", rowId: "row" };
const ENTRY = { pickerId: 7, revision: 2, hostId: "host", hostRunId: "run", catalogId: "cat", resultId: "res", entryId: "e1" };

/** What the scripted Sidebar draws. A field is one complete drawn candidate. */
interface FeatureScript {
  consent?: ReturnType<FeatureFrameSidebar["capturePeerConsentPresentation"]>;
  repair?: ReturnType<FeatureFrameSidebar["capturePeerRepairPresentation"]>;
  optIn?: ReturnType<FeatureFrameSidebar["capturePeerOptInPresentation"]>;
  close?: ReturnType<FeatureFrameSidebar["captureRemoteCloseConfirmationPresentation"]>;
  create?: ReturnType<FeatureFrameSidebar["captureCreateFormPresentation"]>;
  edit?: ReturnType<FeatureFrameSidebar["captureEditFormPresentation"]>;
  review?: ReturnType<FeatureFrameSidebar["captureReviewSettingsPresentation"]>;
  picker?: ReturnType<FeatureFrameSidebar["captureSavedPickerPresentation"]>;
  /** The token of a drawn Saved-delete warning. */
  warning?: number;
}

interface OfferedFeatures {
  /** How many candidates demanded an actual write. */
  readonly writes: number;
  settle(disposition: SessionHostFrameDisposition): void;
}

/** One Main around the real owner: it composes in Main's order and reads facts live. */
class FeatureHost {
  readonly calls: string[] = [];
  phase: FeatureFrameFacts["phase"] = "active";
  terminalStarted = true;
  screen = WIDE_SCREEN;
  visible = true;
  focus: FeatureFrameSidebar["focus"] = "sidebar";
  prepared: RemoteDeleteTarget | undefined;
  /** The picker behind a Saved-delete warning is a remote one. */
  remotePicker = false;
  /** What every render draws. */
  script: FeatureScript = {};
  /** What the last render drew and nothing has invalidated since. */
  private drawn: FeatureScript = {};
  onSettle: (feature: string) => void = () => {};
  private writes = 0;
  readonly features: FeatureFrameOwner;
  private readonly sidebar: FeatureFrameSidebar;

  constructor() {
    const host = this;
    const settle = (feature: string, token: number, current: number | undefined): boolean => {
      if (token !== current) return false;
      host.calls.push(`settle ${feature} ${token}`);
      host.onSettle(feature);
      return true;
    };
    const forget = (feature: keyof FeatureScript) => (): void => {
      host.calls.push(`forget ${feature}`);
      delete host.drawn[feature];
    };
    this.sidebar = {
      get focus() { return host.focus; },
      get visible() { return host.visible; },
      get peerConsentConfirmationActive() { return host.script.consent !== undefined; },
      capturePeerConsentPresentation: () => host.drawn.consent,
      isPeerConsentRenderCurrent: (token) => host.drawn.consent?.renderToken === token,
      settlePeerConsentRender: (token) => settle("consent", token, host.drawn.consent?.renderToken),
      invalidatePeerConsentDisplay: forget("consent"),
      get peerRepairConfirmationActive() { return host.script.repair !== undefined; },
      capturePeerRepairPresentation: () => host.drawn.repair,
      isPeerRepairRenderCurrent: (token) => host.drawn.repair?.renderToken === token,
      settlePeerRepairRender: (token) => settle("repair", token, host.drawn.repair?.renderToken),
      invalidatePeerRepairDisplay: forget("repair"),
      capturePeerOptInPresentation: () => host.drawn.optIn,
      isPeerOptInRenderCurrent: (token) => host.drawn.optIn?.renderToken === token,
      settlePeerOptInRender: (token) => settle("optIn", token, host.drawn.optIn?.renderToken),
      invalidatePeerOptInDisplay: forget("optIn"),
      get remoteCloseConfirmationActive() { return host.script.close !== undefined; },
      captureRemoteCloseConfirmationPresentation: () => host.drawn.close,
      isRemoteCloseConfirmationRenderCurrent: (generation, token) =>
        host.drawn.close?.generation === generation && host.drawn.close.renderToken === token,
      settleRemoteCloseConfirmationRender: (_generation, token) =>
        settle("close", token, host.drawn.close?.renderToken),
      invalidateRemoteCloseConfirmationDisplay: forget("close"),
      captureCreateFormPresentation: () => host.drawn.create,
      isCreateFormRenderCurrent: (token) => host.drawn.create?.renderToken === token,
      settleCreateFormRender: (token) => settle("create", token, host.drawn.create?.renderToken),
      invalidateCreateFormPresentation: forget("create"),
      captureEditFormPresentation: () => host.drawn.edit,
      isEditFormRenderCurrent: (token) => host.drawn.edit?.renderToken === token,
      settleEditFormRender: (token) => settle("edit", token, host.drawn.edit?.renderToken),
      invalidateEditFormPresentation: forget("edit"),
      captureReviewSettingsPresentation: () => host.drawn.review,
      isReviewSettingsRenderCurrent: (token) => host.drawn.review?.renderToken === token,
      settleReviewSettingsRender: (token) => settle("review", token, host.drawn.review?.renderToken),
      invalidateReviewSettingsPresentation: forget("review"),
      captureSavedPickerPresentation: () => host.drawn.picker,
      isSavedPickerRenderCurrent: (token) => host.drawn.picker?.renderToken === token,
      settleSavedPickerRender: (token) => settle("picker", token, host.drawn.picker?.renderToken),
      savedRemoteContext: () => !host.remotePicker ? undefined : {
        ...ENTRY, query: "", total: 1, issueCount: 0, selectedIndex: 0, windows: [], pendingReads: [],
      },
      get savedDeleteConfirmationActive() { return host.script.warning !== undefined; },
      get savedDeleteConfirmationRenderTokenNumber() { return host.drawn.warning; },
      isSavedDeleteConfirmationRenderCurrent: (token) => host.drawn.warning === token,
      settleSavedDeleteConfirmationRender: (token) => settle("warning", token, host.drawn.warning),
      invalidateSavedDeleteConfirmationDisplay: forget("warning"),
    };
    this.features = createFeatureFrameOwner({
      facts: () => ({ phase: host.phase, terminalStarted: host.terminalStarted, sidebar: host.sidebar }),
      screen: () => host.screen,
      layoutAt: (cols, rows) => host.layoutAt(cols, rows),
      preparedDelete: () => host.prepared,
      requireWrite: () => { host.writes += 1; },
    });
  }

  layoutAt(cols: number, rows: number): HostLayout {
    return computeHostLayout(cols, rows, {
      sidebarVisible: this.visible,
      focus: this.focus,
      savedDeleteConfirmation: this.script.warning !== undefined,
    });
  }

  /** The size of the form slot at the current screen, which every form fills. */
  pane(): { readonly cols: number; readonly rows: number } {
    const layout = this.layoutAt(this.screen.cols, this.screen.rows);
    const slot = layout.form ?? layout.sidebar;
    assert.ok(slot);
    return { cols: slot.cols, rows: slot.rows };
  }

  /** One composition, in Main's order, up to the point where it submits. */
  compose(): OfferedFeatures {
    const layout = this.layoutAt(this.screen.cols, this.screen.rows);
    this.features.revokeSavedDelete();
    this.features.layoutChanged(layout);
    this.drawn = { ...this.script };
    const captured = this.features.capture(this.sidebar, layout);
    const before = this.writes;
    const offered = captured.offer();
    this.calls.length = 0;
    return { writes: this.writes - before, settle: (disposition) => offered.settle(disposition) };
  }

  /** Composes one frame and has the writer report it written. */
  show(): void {
    this.compose().settle("written");
  }

  takeCalls(): string[] { return this.calls.splice(0); }
}

function newForm(host: FeatureHost, renderToken: number): NonNullable<FeatureScript["create"]> {
  return {
    formGeneration: 3, renderToken, hostKind: "remote", hostId: "host", hostRunId: "run",
    workspace: "/work", providerKey: "native:codex", ...host.pane(),
  };
}

const CREATE_CLAIM = {
  hostKind: "remote", hostId: "host", hostRunId: "run", formGeneration: 3, renderToken: 1,
  workspace: "/work", providerKey: "native:codex", createWorkspace: undefined,
} as const satisfies CreateFormClaim;

const PI_EDIT = {
  kind: "pi", formGeneration: 4, renderToken: 1, hostId: "host", hostRunId: "run", rowId: "row",
  nativeSessionId: "native", nativeSessionEpoch: 5, name: "new name",
} as const satisfies EditFormClaim;

const CODEX_EDIT = {
  kind: "codex", formGeneration: 4, renderToken: 1, hostId: "host", hostRunId: "run", rowId: "row",
  backend: "codex", nativeNameSelection: "selected", name: "new name",
} as const satisfies EditFormClaim;

const PICKER_CLAIM: SavedPickerClaim = { ...ENTRY, renderToken: 1, needsDelete: false };

function pickerFrame(host: FeatureHost, renderToken: number): NonNullable<FeatureScript["picker"]> {
  const { entryId, ...source } = ENTRY;
  return {
    ...source, renderToken, viewEpoch: 1, total: 1, selectedIndex: 0, selectedEntryId: entryId,
    deleteExposed: true, drawn: [{ paneRow: 3, index: 0, entryId }], ...host.pane(),
  };
}

interface ReceiptCase {
  readonly feature: Exclude<keyof FeatureScript, "warning">;
  /** Puts one drawn candidate with that token on screen. */
  readonly open: (host: FeatureHost, token: number) => void;
  /** An action naming that token; absent where the Sidebar spends the receipt itself. */
  readonly act?: (host: FeatureHost, token: number) => boolean;
  /** An editor handoff retires it. Network dialogs only stop with the terminal. */
  readonly geometryBound: boolean;
}

const RECEIPTS: readonly ReceiptCase[] = [
  {
    feature: "consent", geometryBound: false,
    open: (host, renderToken) => {
      host.focus = "confirm";
      host.script = { consent: { consentId: "c1", decision: "approve", renderToken } };
    },
    act: (host, renderToken) =>
      host.features.provePeerConsent({ consentId: "c1", decision: "approve", renderToken }) !== undefined,
  },
  {
    feature: "repair", geometryBound: false,
    open: (host, renderToken) => { host.focus = "confirm"; host.script = { repair: { generation: 9, renderToken } }; },
    act: (host, renderToken) => host.features.consumePeerRepair({ generation: 9, renderToken }) !== undefined,
  },
  {
    feature: "optIn", geometryBound: false,
    open: (host, renderToken) => { host.focus = "form"; host.script = { optIn: { renderToken } }; },
  },
  {
    feature: "close", geometryBound: false,
    open: (host, renderToken) => {
      host.focus = "confirm";
      host.script = { close: { generation: 6, renderToken, target: CLOSE_TARGET, title: "Row" } };
    },
    act: (host, renderToken) =>
      typeof host.features.consumeRemoteClose({ ...CLOSE_TARGET, generation: 6, renderToken }) === "object",
  },
  {
    feature: "create", geometryBound: true,
    open: (host, token) => { host.focus = "form"; host.script = { create: newForm(host, token) }; },
    act: (host, renderToken) => host.features.consumeCreateForm({ ...CREATE_CLAIM, renderToken }) !== undefined,
  },
  {
    feature: "edit", geometryBound: true,
    open: (host, renderToken) => {
      host.focus = "form";
      host.script = { edit: { ...PI_EDIT, renderToken, ...host.pane() } };
    },
    act: (host, renderToken) =>
      typeof host.features.consumeEditForm({ ...PI_EDIT, renderToken }, () => true) === "object",
  },
  {
    feature: "review", geometryBound: true,
    open: (host, renderToken) => { host.focus = "form"; host.script = { review: { renderToken, ...host.pane() } }; },
  },
  {
    feature: "picker", geometryBound: true,
    open: (host, token) => { host.focus = "form"; host.script = { picker: pickerFrame(host, token) }; },
    act: (host, renderToken) =>
      host.features.consumeSavedPicker({ ...PICKER_CLAIM, renderToken }, () => true) !== undefined,
  },
];

for (const entry of RECEIPTS) {
  const { feature, open, act } = entry;
  const settled = (token: number): string[] => [`settle ${feature} ${token}`];

  test(`feature frames: a ${feature} receipt needs an actual write and survives an identical repaint`, () => {
    const host = new FeatureHost();
    open(host, 1);
    const first = host.compose();
    assert.equal(first.writes, 1, "a new candidate forces the writer's boundary");
    first.settle("unchanged");
    assert.deepEqual(host.takeCalls(), [], "identical bytes prove nothing about a new candidate");
    first.settle("written");
    assert.deepEqual(host.takeCalls(), settled(1));

    const repaint = host.compose();
    assert.equal(repaint.writes, 0);
    repaint.settle("unchanged");
    assert.deepEqual(host.takeCalls(), settled(1), "the earned receipt still stands");
    if (act) assert.equal(act(host, 1), true);
  });

  test(`feature frames: an unwritten ${feature} candidate authorizes nothing`, () => {
    const host = new FeatureHost();
    open(host, 1);
    host.compose();
    if (act) assert.equal(act(host, 1), false, "held in the writer");
    open(host, 1);
    host.compose().settle("unchanged");
    assert.equal(host.calls.includes(`settle ${feature} 1`), false);
    if (act) assert.equal(act(host, 1), false, "never written");
  });

  test(`feature frames: an older write settles neither ${feature} candidate`, () => {
    const host = new FeatureHost();
    open(host, 1);
    const older = host.compose();
    open(host, 2);
    const newer = host.compose();
    assert.equal(newer.writes, 1, "a new token is a new candidate even with identical bytes");
    older.settle("written");
    assert.deepEqual(host.takeCalls(), []);
    newer.settle("written");
    assert.deepEqual(host.takeCalls(), settled(2));
  });

  test(`feature frames: a reflow back to the same size retires a ${feature} receipt for good`, () => {
    const host = new FeatureHost();
    open(host, 1);
    const old = host.compose();
    old.settle("written");
    host.screen = NARROW_SCREEN;
    host.features.reflow();
    host.screen = WIDE_SCREEN;
    host.features.reflow();
    host.takeCalls();
    old.settle("written");
    assert.deepEqual(host.takeCalls(), [], "a late callback cannot revive it");
    if (act) assert.equal(act(host, 1), false);

    open(host, 1);
    const redrawn = host.compose();
    assert.equal(redrawn.writes, 1, "the identical drawing has to be written again");
    old.settle("written");
    assert.deepEqual(host.takeCalls(), [], "the earlier frame's write is not this frame's");
    redrawn.settle("unchanged");
    assert.deepEqual(host.takeCalls(), []);
    redrawn.settle("written");
    assert.deepEqual(host.takeCalls(), settled(1));
    if (act) assert.equal(act(host, 1), true);
  });

  test(`feature frames: a ${feature} receipt is bound to the screen it was written on`, () => {
    const host = new FeatureHost();
    open(host, 1);
    const offered = host.compose();
    // The terminal already reports its new size, but no resize event ran yet.
    host.screen = NARROW_SCREEN;
    offered.settle("written");
    assert.deepEqual(host.takeCalls(), []);
    host.screen = WIDE_SCREEN;
    offered.settle("written");
    assert.deepEqual(host.takeCalls(), settled(1));
    host.screen = NARROW_SCREEN;
    if (act) assert.equal(act(host, 1), false);
  });

  test(`feature frames: an editor handoff ${entry.geometryBound ? "retires" : "keeps"} a ${feature} receipt`, () => {
    const host = new FeatureHost();
    open(host, 1);
    const old = host.compose();
    old.settle("written");
    host.phase = "suspended";
    host.features.suspend();
    host.phase = "active";
    host.takeCalls();
    old.settle("written");
    assert.deepEqual(host.takeCalls(), entry.geometryBound ? [] : settled(1));
    assert.equal(host.compose().writes, entry.geometryBound ? 1 : 0);
  });

  test(`feature frames: teardown ends a ${feature} receipt and its late callback`, () => {
    const host = new FeatureHost();
    open(host, 1);
    const offered = host.compose();
    offered.settle("written");
    host.phase = "stopped";
    host.features.dispose();
    host.takeCalls();
    offered.settle("written");
    if (act) assert.equal(act(host, 1), false);
    assert.equal(host.calls.some((call) => call.startsWith("settle")), false);
  });
}

for (const entry of RECEIPTS.filter(({ feature, act }) => act !== undefined && feature !== "consent")) {
  test(`feature frames: a ${entry.feature} receipt is spent once`, () => {
    const host = new FeatureHost();
    entry.open(host, 1);
    host.show();
    assert.equal(entry.act?.(host, 1), true);
    assert.equal(entry.act?.(host, 1), false, "a duplicate finds no receipt");
    entry.open(host, 1);
    const pending = host.compose();
    assert.equal(pending.writes, 1, "the pending repaint is a new candidate");
    assert.equal(entry.act?.(host, 1), false);
  });
}

test("feature frames: a pairing proof stays valid while drawn, and a stale one is revoked", () => {
  const host = new FeatureHost();
  RECEIPTS[0].open(host, 1);
  host.show();
  const claim = { consentId: "c1", decision: "approve", renderToken: 1 } as const;
  host.takeCalls();
  for (const wrong of [{ consentId: "c2" }, { decision: "deny" as const }, { renderToken: 2 }]) {
    assert.equal(host.features.provePeerConsent({ ...claim, ...wrong }), undefined);
  }
  assert.deepEqual(host.takeCalls(), [], "a wrong claim leaves the dialog alone");
  const proof = host.features.provePeerConsent(claim);
  assert.deepEqual(proof, { ...claim, ...WIDE_SCREEN });
  assert.ok(Object.isFrozen(proof));
  assert.ok(host.features.provePeerConsent(claim), "the coordinator, not the frame, is one-shot");
  host.visible = false;
  assert.equal(host.features.provePeerConsent(claim), undefined);
  assert.deepEqual(host.takeCalls(), ["forget consent"]);
});

test("feature frames: new pairing and repair state drops only a dialog it no longer matches", () => {
  for (const { feature, open } of RECEIPTS.slice(0, 2)) {
    const host = new FeatureHost();
    open(host, 1);
    host.show();
    host.takeCalls();
    host.features.peerStateChanged();
    assert.deepEqual(host.takeCalls(), [], feature);
    host.script = {};
    host.features.peerStateChanged();
    assert.deepEqual(host.takeCalls(), [`forget ${feature}`]);
    host.features.peerStateChanged();
    assert.deepEqual(host.takeCalls(), [], "there is nothing left to drop");
  }
});

test("feature frames: spending a repair receipt also ends the Sidebar's half", () => {
  const host = new FeatureHost();
  RECEIPTS[1].open(host, 1);
  host.show();
  host.takeCalls();
  assert.equal(host.features.consumePeerRepair({ generation: 8, renderToken: 1 }), undefined);
  assert.deepEqual(host.takeCalls(), []);
  assert.ok(host.features.consumePeerRepair({ generation: 9, renderToken: 1 }));
  assert.deepEqual(host.takeCalls(), ["forget repair"]);
});

test("feature frames: a remote close claim is exact, and a wrong one revokes the dialog", () => {
  const claim = { ...CLOSE_TARGET, generation: 6, renderToken: 1 };
  for (const wrong of [{ hostId: "x" }, { hostRunId: "x" }, { rowId: "x" }, { generation: 7 }, { renderToken: 2 }]) {
    const host = new FeatureHost();
    assert.equal(host.features.consumeRemoteClose(claim), "none");
    RECEIPTS[3].open(host, 1);
    host.show();
    host.takeCalls();
    assert.equal(host.features.consumeRemoteClose({ ...claim, ...wrong }), "stale");
    assert.deepEqual(host.takeCalls(), ["forget close"]);
    assert.equal(host.features.consumeRemoteClose(claim), "none");
  }
  const host = new FeatureHost();
  RECEIPTS[3].open(host, 1);
  host.show();
  host.takeCalls();
  const proof = host.features.consumeRemoteClose(claim);
  assert.deepEqual(proof, { target: CLOSE_TARGET, title: "Row", generation: 6, renderToken: 1, ...WIDE_SCREEN });
  assert.ok(Object.isFrozen(proof));
  assert.deepEqual(host.takeCalls(), [], "a consumed dialog is left to Main");
});

test("feature frames: a remote close dialog is dropped when its target is gone, written or not", () => {
  const host = new FeatureHost();
  assert.equal(host.features.revokeRemoteCloseIf(() => true), false);
  RECEIPTS[3].open(host, 1);
  const offered = host.compose();
  assert.equal(host.features.revokeRemoteCloseIf((target) => target.rowId !== "row"), false);
  assert.equal(host.features.revokeRemoteCloseIf((target) => target.rowId === "row"), true);
  assert.deepEqual(host.takeCalls(), ["forget close"]);
  offered.settle("written");
  assert.deepEqual(host.takeCalls(), []);
});

test("feature frames: a New claim must match everything the form drew", () => {
  const clone = (url: string, branch?: string) => ({ clone: { url, ...(branch === undefined ? {} : { branch }) } });
  const host = new FeatureHost();
  host.focus = "form";
  host.script = { create: { ...newForm(host, 1), createWorkspace: clone("https://h/r", "b") } };
  host.show();
  const claim: CreateFormClaim = { ...CREATE_CLAIM, createWorkspace: clone("https://h/r", "b") };
  const wrongs: readonly CreateFormClaim[] = [
    { ...claim, hostId: "x" }, { ...claim, hostRunId: "x" }, { ...claim, formGeneration: 2 },
    { ...claim, renderToken: 2 }, { ...claim, renderToken: undefined }, { ...claim, workspace: "/other" },
    { ...claim, providerKey: "native:claude" }, { ...claim, providerKey: "pi" },
    { ...claim, createWorkspace: undefined }, { ...claim, createWorkspace: true },
    { ...claim, createWorkspace: clone("https://h/r") }, { ...claim, createWorkspace: clone("https://h/x", "b") },
    { ...claim, hostKind: "local" },
  ];
  for (const wrong of wrongs) assert.equal(host.features.consumeCreateForm(wrong), undefined, JSON.stringify(wrong));
  const proof = host.features.consumeCreateForm(claim);
  assert.ok(proof, "a refused claim leaves the receipt for the right one");
  assert.deepEqual(proof.geometry, {
    terminalCols: 100, terminalRows: 21, paneCols: host.pane().cols, paneRows: host.pane().rows, epoch: 0,
  });
  assert.ok(Object.isFrozen(proof) && Object.isFrozen(proof.geometry));
});

test("feature frames: a form without a Provider line proves only a Pi create", () => {
  const host = new FeatureHost();
  host.focus = "form";
  host.script = {
    create: { ...newForm(host, 1), hostKind: "local", hostId: "local", hostRunId: null, providerKey: undefined, createWorkspace: false },
  };
  host.show();
  const claim: CreateFormClaim = {
    hostKind: "local", formGeneration: 3, renderToken: 1, workspace: "/work", providerKey: "pi", createWorkspace: undefined,
  };
  assert.equal(host.features.consumeCreateForm({ ...claim, providerKey: "native:" }), undefined);
  assert.ok(host.features.consumeCreateForm(claim), "unchecked and absent are the same intent");
});

for (const edit of [PI_EDIT, CODEX_EDIT]) {
  test(`feature frames: a ${edit.kind} Edit claim is exact and never repeats`, () => {
    const host = new FeatureHost();
    const open = (renderToken: number): void => {
      host.focus = "form";
      host.script = { edit: { ...edit, renderToken, ...host.pane() } };
      host.show();
    };
    open(1);
    const wrongs: EditFormClaim[] = [
      edit.kind === "pi" ? CODEX_EDIT : PI_EDIT,
      { ...edit, name: "x" }, { ...edit, hostId: "x" }, { ...edit, hostRunId: "x" }, { ...edit, rowId: "x" },
      { ...edit, formGeneration: 1 }, { ...edit, renderToken: 2 },
      ...(edit.kind === "pi"
        ? [{ ...edit, nativeSessionId: "x" }, { ...edit, nativeSessionEpoch: 1 }]
        : [{ ...edit, nativeNameSelection: "x" }]),
    ];
    for (const wrong of wrongs) {
      assert.equal(host.features.consumeEditForm(wrong, () => true), "unproved", JSON.stringify(wrong));
    }
    const proof = host.features.consumeEditForm(edit, () => true);
    assert.ok(typeof proof === "object");
    assert.equal(host.features.consumeEditForm(edit, () => true), "repeated");
    open(1);
    assert.equal(host.features.consumeEditForm(edit, () => true), "repeated", "even after another write of it");
    assert.equal(host.features.editFormIsCurrent(proof), true, "the pending repaint is still that form");
    open(2);
    assert.equal(host.features.editFormIsCurrent(proof), false);
    assert.ok(typeof host.features.consumeEditForm({ ...edit, renderToken: 2 }, () => true) === "object");
  });
}

test("feature frames: a Saved entry claim names one drawn row of one exact picker", () => {
  const host = new FeatureHost();
  host.focus = "form";
  host.script = { picker: { ...pickerFrame(host, 1), deleteExposed: false } };
  host.show();
  const wrongs: readonly Partial<SavedPickerClaim>[] = [
    { pickerId: 8 }, { revision: 3 }, { hostId: "x" }, { hostRunId: "x" }, { catalogId: "x" }, { resultId: "x" },
    { entryId: "e2" }, { renderToken: 2 }, { needsDelete: true },
  ];
  for (const wrong of wrongs) {
    assert.equal(host.features.consumeSavedPicker({ ...PICKER_CLAIM, ...wrong }, () => true), undefined, JSON.stringify(wrong));
  }
  const proof = host.features.consumeSavedPicker(PICKER_CLAIM, () => true);
  assert.ok(proof);
  assert.deepEqual(proof.geometry, {
    terminalCols: 100, terminalRows: 21, pane: host.layoutAt(100, 21).form, epoch: 0,
  });
  assert.ok(Object.isFrozen(proof) && Object.isFrozen(proof.geometry.pane));
});

test("feature frames: the domain's own check runs last, and a refusal spends nothing", () => {
  const edit = new FeatureHost();
  RECEIPTS[5].open(edit, 1);
  const picker = new FeatureHost();
  RECEIPTS[7].open(picker, 1);
  const attempts: readonly (readonly [FeatureHost, (admit: () => boolean) => boolean])[] = [
    [edit, (admit) => typeof edit.features.consumeEditForm(PI_EDIT, admit) === "object"],
    [picker, (admit) => picker.features.consumeSavedPicker(PICKER_CLAIM, admit) !== undefined],
  ];
  for (const [host, attempt] of attempts) {
    let asked = 0;
    const answer = (allowed: boolean) => () => { asked += 1; return allowed; };
    const offered = host.compose();
    assert.equal(attempt(answer(true)), false);
    assert.equal(asked, 0, "an unwritten frame never reaches the domain");
    offered.settle("written");
    assert.equal(attempt(answer(false)), false);
    assert.equal(asked, 1);
    assert.equal(attempt(answer(true)), true, "the receipt outlived the refusal");
  }
});

test("feature frames: a consumed form's geometry survives redraws but no reflow, handoff, or moved pane", () => {
  const consumed = () => {
    const host = new FeatureHost();
    RECEIPTS[4].open(host, 1);
    host.show();
    const proof = host.features.consumeCreateForm(CREATE_CLAIM);
    assert.ok(proof);
    return { host, geometry: proof.geometry };
  };
  const redrawn = consumed();
  redrawn.host.show();
  assert.equal(redrawn.host.features.formGeometryIsCurrent(redrawn.geometry), true);
  redrawn.host.focus = "main";
  assert.equal(redrawn.host.features.formGeometryIsCurrent(redrawn.geometry), false, "the form is not drawn at all");
  redrawn.host.focus = "form";
  redrawn.host.screen = NARROW_SCREEN;
  assert.equal(redrawn.host.features.formGeometryIsCurrent(redrawn.geometry), false);
  redrawn.host.screen = WIDE_SCREEN;
  assert.equal(redrawn.host.features.formGeometryIsCurrent(redrawn.geometry), true);

  for (const event of ["reflow", "suspend"] as const) {
    const { host, geometry } = consumed();
    host.features[event]();
    assert.equal(host.features.formGeometryIsCurrent(geometry), false, event);
  }
});

test("feature frames: a cover, a visibility change, or a dismissal retires Saved geometry for good", () => {
  const events: readonly (readonly [string, (host: FeatureHost) => void])[] = [
    ["cover", (host) => {
      host.focus = "main";
      host.features.layoutChanged(host.layoutAt(100, 21));
      host.focus = "form";
      host.features.layoutChanged(host.layoutAt(100, 21));
    }],
    ["visibility", (host) => host.features.visibilityChanged()],
    ["reflow", (host) => host.features.reflow()],
    ["handoff", (host) => host.features.suspend()],
  ];
  for (const [name, event] of events) {
    const held = new FeatureHost();
    RECEIPTS[7].open(held, 1);
    held.show();
    event(held);
    assert.equal(held.features.consumeSavedPicker(PICKER_CLAIM, () => true), undefined, name);
    assert.equal(held.compose().writes, 1, name);

    const admitted = new FeatureHost();
    RECEIPTS[7].open(admitted, 1);
    admitted.show();
    const proof = admitted.features.consumeSavedPicker(PICKER_CLAIM, () => true);
    assert.ok(proof);
    admitted.show();
    assert.equal(admitted.features.savedGeometryIsCurrent(proof.geometry), true, "an identical repaint moves nothing");
    event(admitted);
    assert.equal(admitted.features.savedGeometryIsCurrent(proof.geometry), false, name);
  }

  const host = new FeatureHost();
  RECEIPTS[7].open(host, 1);
  host.show();
  host.features.savedPickerDismissed(6);
  assert.equal(host.compose().writes, 0, "another picker's dismissal is not about this one");
  host.features.savedPickerDismissed(7);
  assert.equal(host.features.consumeSavedPicker(PICKER_CLAIM, () => true), undefined);
});

test("feature frames: a picker drawn for another pane size is no candidate", () => {
  const host = new FeatureHost();
  host.focus = "form";
  host.script = { picker: { ...pickerFrame(host, 1), cols: 10 } };
  const offered = host.compose();
  assert.equal(offered.writes, 0);
  offered.settle("written");
  assert.deepEqual(host.takeCalls(), []);
});

/** A host whose Saved-delete warning is open, for a Local picker or a remote one. */
function warning(remote: boolean): FeatureHost {
  const host = new FeatureHost();
  host.focus = "confirm";
  host.script = { warning: 1 };
  host.remotePicker = remote;
  if (remote) host.prepared = { ...ENTRY };
  return host;
}

test("feature frames: a Local Saved-delete warning settles on either answer and stays valid while drawn", () => {
  for (const disposition of ["written", "unchanged"] as const) {
    const host = warning(false);
    const offered = host.compose();
    assert.equal(offered.writes, 0);
    assert.equal(host.features.provesLocalSavedDelete(), false);
    offered.settle(disposition);
    assert.deepEqual(host.takeCalls(), ["settle warning 1"]);
    assert.equal(host.features.provesLocalSavedDelete(), true);
    assert.equal(host.features.provesLocalSavedDelete(), true);
    host.focus = "sidebar";
    assert.equal(host.features.provesLocalSavedDelete(), false);
    assert.deepEqual(host.takeCalls(), ["forget warning"], "a covered warning is revoked");
  }
});

test("feature frames: every composition is a new Saved-delete candidate", () => {
  const host = warning(false);
  const older = host.compose();
  older.settle("written");
  const newer = host.compose();
  assert.equal(host.features.provesLocalSavedDelete(), false);
  older.settle("written");
  assert.deepEqual(host.takeCalls(), []);
  host.focus = "sidebar";
  newer.settle("written");
  assert.deepEqual(host.takeCalls(), ["forget warning"], "a warning that left the screen cannot settle");
});

test("feature frames: a remote Saved-delete warning needs its own write, then repaints freely", () => {
  const host = warning(true);
  const claim = () => ({ renderToken: 1, target: host.prepared! });
  const first = host.compose();
  assert.equal(first.writes, 1);
  first.settle("unchanged");
  assert.deepEqual(host.takeCalls(), []);
  assert.equal(host.features.consumeRemoteDelete(claim(), () => true), undefined);
  host.show();
  assert.equal(host.features.provesLocalSavedDelete(), false, "a remote warning never deletes a Local file");
  const repaint = host.compose();
  assert.equal(repaint.writes, 0);
  repaint.settle("unchanged");
  assert.deepEqual(host.takeCalls(), ["settle warning 1"]);

  const prepared = host.prepared;
  host.prepared = undefined;
  assert.equal(host.features.consumeRemoteDelete({ renderToken: 1, target: prepared! }, () => true), undefined, "withdrawn");
  host.prepared = { ...ENTRY };
  assert.equal(host.features.consumeRemoteDelete(claim(), () => true), undefined, "the same entry, prepared again");
  const again = host.compose();
  assert.equal(again.writes, 1, "a new preparation needs its own write");
  again.settle("unchanged");
  assert.deepEqual(host.takeCalls(), []);
  again.settle("written");
  assert.equal(host.features.consumeRemoteDelete({ renderToken: 1, target: prepared! }, () => true), undefined);
  assert.equal(host.features.consumeRemoteDelete({ ...claim(), renderToken: 2 }, () => true), undefined);
  assert.equal(host.features.consumeRemoteDelete(claim(), () => false), undefined);
  const proof = host.features.consumeRemoteDelete(claim(), () => true);
  assert.equal(proof?.target, host.prepared);
  assert.ok(proof && Object.isFrozen(proof));
  assert.equal(host.features.savedGeometryIsCurrent(proof.geometry), true);
  assert.equal(host.features.consumeRemoteDelete(claim(), () => true), undefined, "spent once");
});

test("feature frames: a remote Saved-delete warning without its prepared target never settles", () => {
  for (const prepared of [undefined, { ...ENTRY, resultId: "other" }]) {
    const host = warning(true);
    host.prepared = prepared;
    const offered = host.compose();
    assert.equal(offered.writes, 0);
    offered.settle("written");
    assert.deepEqual(host.takeCalls(), []);
    assert.equal(host.features.provesLocalSavedDelete(), false);
  }
});

test("feature frames: a reflow or visibility change retires a written remote Saved-delete warning", () => {
  for (const event of ["reflow", "visibilityChanged"] as const) {
    const host = warning(true);
    const old = host.compose();
    old.settle("written");
    host.features[event]();
    host.takeCalls();
    old.settle("written");
    assert.deepEqual(host.takeCalls(), []);
    const redrawn = host.compose();
    assert.equal(redrawn.writes, 1, event);
    redrawn.settle("unchanged");
    assert.deepEqual(host.takeCalls(), []);
    redrawn.settle("written");
    assert.deepEqual(host.takeCalls(), ["settle warning 1"]);
  }
});

test("feature frames: one written frame settles its features in a fixed order", () => {
  const host = new FeatureHost();
  const script: FeatureScript = {};
  for (const { open } of RECEIPTS) {
    open(host, 1);
    Object.assign(script, host.script);
  }
  host.script = { ...script, warning: 1 };
  host.focus = "confirm";
  const dialogs = host.compose();
  // The dialogs, the forms, the picker, and no write for the Local warning.
  assert.equal(dialogs.writes, 8);
  dialogs.settle("written");
  assert.deepEqual(host.takeCalls(), [
    "settle consent 1", "settle repair 1", "settle optIn 1", "settle close 1", "settle warning 1",
  ]);
  host.focus = "form";
  host.script = script;
  host.show();
  assert.deepEqual(host.takeCalls(), [
    "settle consent 1", "settle repair 1", "settle optIn 1",
    "settle create 1", "settle edit 1", "settle review 1", "settle picker 1",
  ]);
});

test("feature frames: a Sidebar change inside one settlement is seen by the next one", () => {
  const host = new FeatureHost();
  RECEIPTS[3].open(host, 1);
  host.script = { ...host.script, consent: { consentId: "c1", decision: "approve", renderToken: 1 } };
  const offered = host.compose();
  host.onSettle = () => host.features.sidebarInvalidated();
  offered.settle("written");
  assert.deepEqual(host.takeCalls(), ["settle consent 1", "forget warning", "forget close"]);
  assert.equal(host.features.consumeRemoteClose({ ...CLOSE_TARGET, generation: 6, renderToken: 1 }), "none");
});
