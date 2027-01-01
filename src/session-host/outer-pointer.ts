/**
 * The one owner of this host's outer-terminal pointer.
 *
 * It holds the written and pending frame evidence, the pressed buttons, the
 * reporting modes this host enabled, and the edge-hold timer, and it alone
 * decides what a mouse report does to them. Main offers frames, announces
 * lifecycle changes, and applies the returned outcome; it cannot move any of
 * this state itself.
 *
 * `facts()` is read live at each decision, never carried across a Sidebar call or
 * a terminal write, because both can synchronously re-enter Main and this owner.
 */
import type { HostLayout, HostPaneRect } from "./compositor";
import type { SessionHostFrameDisposition } from "./frame-writer";
import type { ParsedMouseInput } from "./input";
import { createMouseButtons, readMousePacket, type MousePacket, type PointerGesture } from "./mouse-buttons";
import { chooseMouseCapture, createMouseCapture, losesHostReleases } from "./mouse-capture";
import {
  formSlotRect,
  sameMainFocusClickTarget,
  sameMouseAuthorization,
  sameNativePaneGeometry,
  samePaneGeometry,
  sameWrittenBoundary,
  type MouseFramePresentation,
} from "./mouse-presentation";
import type { SidebarController, SidebarMousePresentation, SidebarScrollDirection } from "./sidebar";
import type { TerminalMouseReportingRequest } from "./terminal-surface";

/**
 * Delay of one stationary edge-hold step of a session-card drag (#477). Every
 * step is bound to the presentation the frame writer actually wrote, the Sidebar
 * performs the scroll, and a step that cannot scroll stops rather than spinning.
 */
const SESSION_EDGE_STEP_MS = 120;

/** The live Sidebar facts and retirements the pointer needs; never its roster. */
export type PointerSidebar = Pick<SidebarController,
  | "focus"
  | "selectedId"
  | "visible"
  | "sessionPointerActive"
  | "scrollbarDragActive"
  | "reviewPointerActive"
  | "cancelSessionPointer"
  | "cancelScrollbarDrag"
  | "cancelReviewPointer"
  | "focusMainFromNativeClick"
>;

export interface PointerFacts {
  /** "suspended" while an external editor has the terminal; "stopped" from shutdown on. */
  readonly phase: "active" | "suspended" | "stopped";
  readonly terminalStarted: boolean;
  readonly layout: HostLayout | undefined;
  readonly sidebar: PointerSidebar | undefined;
}

export interface PointerPorts {
  facts(): PointerFacts;
  /** What the focused Main content currently asks the outer terminal to report. */
  requestedCapture(): {
    readonly local: TerminalMouseReportingRequest | undefined;
    readonly remote: TerminalMouseReportingRequest | undefined;
  };
  /** The source this written frame drew is still Main's current, live content. */
  sourceIsCurrent(shown: MouseFramePresentation): boolean;
  /** One owned terminal write; false when the terminal refused it. */
  write(sequence: string): boolean;
  /** An edge-hold step scrolled the list outside any routed input. */
  requestRedraw(): void;
}

/** What Main still has to do for one routed report, in this field order. */
export interface PointerOutcome {
  /** The report was a deliberate action, which supersedes automatic activation. */
  readonly deliberate: boolean;
  /** "layout" reconciles the layout before redrawing. */
  readonly refresh: "none" | "redraw" | "layout";
  /** Nothing host-owned took the report; it may go on to the Main content. */
  readonly forwardToMain: boolean;
}

export interface OfferedFrame {
  /** Identical bytes would not do: this frame needs an actual write to authorize anything. */
  readonly requiresWrite: boolean;
  /** The writer's answer for exactly this frame. */
  settle(disposition: SessionHostFrameDisposition): void;
}

export interface OuterPointer {
  route(data: string, mouse: ParsedMouseInput): PointerOutcome;
  /** Makes this composition the latest candidate, bound to the current geometry. */
  offer(frame: MouseFramePresentation): OfferedFrame;
  /** The last frame that actually reached the screen, and the latest candidate. */
  evidence(): {
    readonly written: MouseFramePresentation | undefined;
    readonly latest: MouseFramePresentation | undefined;
  };
  /**
   * The layout is about to become `next`; call it while the old one is current.
   * A composition only ever moves the form slot, so it checks Review alone.
   */
  layoutChanging(next: HostLayout, cause: "compose" | "reconcile"): void;
  /** The Sidebar changed on its own, possibly retiring a held Review press. */
  sidebarInvalidated(): void;
  /** Re-reads what the terminal should report and writes only the difference. */
  syncCapture(): void;
  /** The drawn maps stopped being true: drops all evidence and every live gesture. */
  revoke(): void;
  /** The terminal reflowed, even if it returns to the same size. */
  reflow(): void;
  /** The terminal is being handed to another program. */
  suspend(): void;
  /** Drops the evidence alone, once the handed-over screen stops being ours. */
  forgetFrames(): void;
  /** Disables the modes this host enabled. True when none of them remains. */
  releaseCapture(policy: "stop-on-failure" | "attempt-all"): boolean;
  /**
   * Teardown: ends every held button and the edge timer without notifying the
   * Sidebar. The modes stay until `releaseCapture`, when the terminal is stopped.
   */
  dispose(): void;
}

const CONSUMED: PointerOutcome = Object.freeze({ deliberate: false, refresh: "none", forwardToMain: false });
const REDRAW: PointerOutcome = Object.freeze({ deliberate: false, refresh: "redraw", forwardToMain: false });
const FORWARD: PointerOutcome = Object.freeze({ deliberate: false, refresh: "none", forwardToMain: true });

function relayout(deliberate: boolean): PointerOutcome {
  return { deliberate, refresh: "layout", forwardToMain: false };
}

/** Pane-relative coordinates plus the pane size, as every drawn map expects them. */
type PaneCoordinates = readonly [column: number, row: number, cols: number, rows: number];

function within(pane: HostPaneRect, mouse: ParsedMouseInput): PaneCoordinates {
  return [mouse.x - pane.column, mouse.y - pane.row, pane.cols, pane.rows];
}

function contains(pane: HostPaneRect | undefined, mouse: ParsedMouseInput): pane is HostPaneRect {
  return pane !== undefined
    && mouse.x >= pane.column && mouse.x < pane.column + pane.cols
    && mouse.y >= pane.row && mouse.y < pane.row + pane.rows;
}

/**
 * Wheel notch direction of one report: -1 up, +1 down, undefined for a
 * horizontal notch. SGR and X10 encode the notch in the two low button bits
 * (0 up, 1 down, 2 right, 3 left); motion and modifier bits sit above them.
 */
function wheelNotch(mouse: ParsedMouseInput): SidebarScrollDirection | undefined {
  const notch = mouse.button & 3;
  return notch === 0 ? -1 : notch === 1 ? 1 : undefined;
}

/** How one kind of held gesture is carried out against the Sidebar. */
interface GestureRules {
  /** The drawn pane its coordinates are relative to. */
  pane(layout: HostLayout): HostPaneRect | undefined;
  /** False once the Sidebar retired the gesture by its own rules. */
  isLive(sidebar: PointerSidebar): boolean;
  /** Drops the Sidebar's half with no action of any kind. */
  cancel(sidebar: PointerSidebar): void;
  /** One motion packet; false when the Sidebar holds no such gesture any more. */
  move(shown: SidebarMousePresentation, at: PaneCoordinates): boolean;
  /** The gesture's own release, exactly once. */
  finish(shown: SidebarMousePresentation, at: PaneCoordinates): void;
}

const GESTURES: Readonly<Record<PointerGesture, GestureRules>> = {
  session: {
    pane: (layout) => layout.sidebar,
    isLive: (sidebar) => sidebar.sessionPointerActive,
    cancel: (sidebar) => sidebar.cancelSessionPointer(),
    move: (shown, at) => shown.updateSessionPointerAt(...at),
    finish: (shown, at) => { shown.finishSessionPointerAt(...at); },
  },
  scrollbar: {
    pane: (layout) => layout.sidebar,
    isLive: (sidebar) => sidebar.scrollbarDragActive,
    cancel: (sidebar) => sidebar.cancelScrollbarDrag(),
    move: (shown, at) => shown.moveScrollbarAt(...at),
    // The release moves nothing, so no coordinate of it is interpreted.
    finish: (shown) => { shown.endScrollbarAt(); },
  },
  "review-list": {
    pane: formSlotRect,
    isLive: (sidebar) => sidebar.reviewPointerActive,
    cancel: (sidebar) => sidebar.cancelReviewPointer(),
    move: (shown, at) => shown.updateReviewPointerAt(...at),
    finish: (shown, at) => { shown.finishReviewPointerAt(...at); },
  },
};

const ALL_GESTURES: readonly PointerGesture[] = ["session", "scrollbar", "review-list"];

/** Notes what the operator can see selected, and later tells whether it moved. */
function watchSelection(sidebar: PointerSidebar | undefined): () => boolean {
  const focus = sidebar?.focus;
  const selectedId = sidebar?.selectedId;
  const visible = sidebar?.visible;
  return () => sidebar !== undefined
    && (sidebar.focus !== focus || sidebar.selectedId !== selectedId || sidebar.visible !== visible);
}

export function createOuterPointer(ports: PointerPorts): OuterPointer {
  const buttons = createMouseButtons();
  const capture = createMouseCapture({
    write: (sequence) => ports.write(sequence),
    onReleasesLost: () => buttons.forgetReported(),
  });
  let written: MouseFramePresentation | undefined;
  let latest: MouseFramePresentation | undefined;
  // Any outer reflow, including one that returns to the previous size before
  // anything is repainted, revokes roster authority until a frame OFFERED after
  // it is actually written. Comparing presentations cannot prove that, because a
  // roundtrip composes a candidate whose panes match the last written frame.
  let geometryGeneration = 0;
  let writtenGeneration = 0;
  let edgeTimer: ReturnType<typeof setTimeout> | undefined;

  // --- Authority of the written maps. ---

  /**
   * True only while the WRITTEN roster may take pointer input. A newer unwritten
   * candidate is deliberately not part of this: a held, refused, or superseded
   * frame must not retarget a drop the operator can still see on screen.
   */
  function rosterIsCurrent(shown: MouseFramePresentation | undefined): boolean {
    return shown !== undefined
      && writtenGeneration === geometryGeneration
      && shown.layout.sidebar !== undefined
      && samePaneGeometry(shown.layout.sidebar, ports.facts().layout?.sidebar);
  }

  /**
   * True while the written form slot still sits where the current layout puts it
   * (#723). The press's own highlight redraws the SAME rectangle with a different
   * row marked, which is exactly the change this allows.
   */
  function formSlotIsCurrent(shown: MouseFramePresentation | undefined): boolean {
    const { layout } = ports.facts();
    return shown !== undefined && layout !== undefined
      && samePaneGeometry(formSlotRect(shown.layout), formSlotRect(layout));
  }

  /** The written frame and drawn pane a held gesture may still act on. */
  function gestureTarget(gesture: PointerGesture): { shown: MouseFramePresentation; pane: HostPaneRect } | undefined {
    const shown = written;
    const pane = shown === undefined ? undefined : GESTURES[gesture].pane(shown.layout);
    if (shown === undefined || pane === undefined) return undefined;
    const current = gesture === "review-list" ? formSlotIsCurrent(shown) : rosterIsCurrent(shown);
    return current ? { shown, pane } : undefined;
  }

  // --- Reporting modes. ---

  function syncCapture(): void {
    const { phase, terminalStarted, layout, sidebar } = ports.facts();
    // A handoff still syncs: it withdraws a cancelled gesture's drag reporting.
    if (phase === "stopped" || !terminalStarted || sidebar === undefined) return;
    const { local, remote } = ports.requestedCapture();
    const hostPaneVisible = layout?.sidebar !== undefined || layout?.form !== undefined;
    // A retained host press can no longer receive its release; discard it. The
    // fences of abandoned gestures and focus clicks outlive this rule.
    if (losesHostReleases(hostPaneVisible, local)) buttons.dropHostPresses();
    capture.apply(chooseMouseCapture({
      local,
      remote,
      hostPaneVisible,
      gestureHeld: buttons.hasLiveGesture(),
      awaitingLegacyRelease: buttons.awaitsLegacyFocusRelease(),
    }));
  }

  // --- The edge-hold timer of a session-card drag. ---

  function clearEdgeTimer(): void {
    if (edgeTimer === undefined) return;
    clearTimeout(edgeTimer);
    edgeTimer = undefined;
  }

  /**
   * Armed only by routed motion and by a frame the writer actually wrote, so a
   * held, refused, or superseded frame never advances the list window, and a step
   * that cannot scroll leaves no timer behind.
   */
  function armEdgeTimer(): void {
    if (buttons.gestureButton("session") === undefined || edgeTimer !== undefined) return;
    const { phase, terminalStarted } = ports.facts();
    if (phase !== "active" || !terminalStarted) return;
    const timer = setTimeout(() => {
      if (edgeTimer !== timer) return;
      edgeTimer = undefined;
      stepEdge();
    }, SESSION_EDGE_STEP_MS);
    edgeTimer = timer;
    // A pending hold never keeps the process alive on its own.
    timer.unref?.();
  }

  function stepEdge(): void {
    const { phase, sidebar } = ports.facts();
    if (buttons.gestureButton("session") === undefined || phase !== "active") return;
    const shown = written;
    if (shown === undefined || sidebar === undefined || !sidebar.sessionPointerActive) return;
    if (!rosterIsCurrent(shown)) {
      cancelGesture("session");
      return;
    }
    // The next step waits for the scrolled frame to become the written one.
    if (shown.sidebar.tickSessionPointerEdge()) ports.requestRedraw();
  }

  // --- Gesture transitions. ---

  /**
   * The Sidebar's half is already over. The press was host-owned, so its button
   * stays fenced, and capture returns to what the ordinary rules ask for.
   */
  function retireGesture(gesture: PointerGesture): void {
    if (gesture === "session") clearEdgeTimer();
    if (buttons.retireGesture(gesture)) syncCapture();
  }

  /**
   * Abandons a live gesture on both sides: nothing is committed, activated, or
   * emitted. The fence is set BEFORE the Sidebar call, which can synchronously
   * re-enter this owner through the Sidebar's own invalidation.
   */
  function cancelGesture(gesture: PointerGesture): void {
    if (gesture === "session") clearEdgeTimer();
    if (!buttons.retireGesture(gesture)) return;
    const { sidebar } = ports.facts();
    if (sidebar !== undefined) GESTURES[gesture].cancel(sidebar);
    syncCapture();
  }

  function cancelGestures(): void {
    for (const gesture of ALL_GESTURES) cancelGesture(gesture);
  }

  /** Follows a gesture the Sidebar retired by its own membership or screen rules. */
  function reconcileGesture(gesture: PointerGesture): void {
    if (buttons.gestureButton(gesture) === undefined) return;
    const { sidebar } = ports.facts();
    if (sidebar !== undefined && GESTURES[gesture].isLive(sidebar)) return;
    retireGesture(gesture);
  }

  /**
   * Unrelated input arrived during a held Review press (#723), so no later
   * release may activate the row it highlighted. Here the Sidebar goes first.
   */
  function interruptReviewPress(): void {
    const { sidebar } = ports.facts();
    if (sidebar !== undefined) GESTURES["review-list"].cancel(sidebar);
    reconcileGesture("review-list");
  }

  /**
   * One motion packet of a held gesture. It goes to the frame this host actually
   * WROTE, in that frame's own pane geometry, and the pointer may be anywhere.
   */
  function moveGesture(gesture: PointerGesture, mouse: ParsedMouseInput): PointerOutcome {
    if (gesture === "session") clearEdgeTimer();
    const target = gestureTarget(gesture);
    if (target === undefined) {
      // A reflow, a hide, or an invalidation revoked the map mid-gesture.
      cancelGesture(gesture);
      return CONSUMED;
    }
    if (!GESTURES[gesture].move(target.shown.sidebar, within(target.pane, mouse))) {
      // Never fall back to activation for input a gesture already owned.
      retireGesture(gesture);
      return CONSUMED;
    }
    if (gesture === "session") armEdgeTimer();
    return gesture === "scrollbar" ? REDRAW : CONSUMED;
  }

  /**
   * The release of a held gesture, exactly once and against the written frame's
   * own maps. Ownership ends before the Sidebar acts, so no fence can outlive the
   * release it was waiting for. Only the Sidebar decides whether it did anything.
   */
  function releaseGesture(gesture: PointerGesture, mouse: ParsedMouseInput): PointerOutcome {
    if (gesture === "session") clearEdgeTimer();
    buttons.endGesture(gesture);
    const target = gestureTarget(gesture);
    const { sidebar } = ports.facts();
    const selectionMoved = watchSelection(sidebar);
    if (target !== undefined) GESTURES[gesture].finish(target.shown.sidebar, within(target.pane, mouse));
    else if (sidebar !== undefined) GESTURES[gesture].cancel(sidebar);
    // A finished card release or Review click may have changed anything; Main's
    // layout pass syncs capture after it.
    if (gesture === "review-list") return relayout(false);
    if (gesture === "session" && target !== undefined) return relayout(selectionMoved());
    syncCapture();
    return REDRAW;
  }

  /**
   * Gives a held gesture first claim on a report. Its button's motion and release
   * stay with it wherever the pointer travelled, so no fragment reaches a session
   * and no release re-activates a row. Undefined leaves the report to other routes.
   */
  function routeHeldGesture(packet: MousePacket, soleReleasedButton: number | undefined): PointerOutcome | undefined {
    const { mouse, button } = packet;
    for (const gesture of ["session", "scrollbar"] as const) {
      const held = buttons.gestureButton(gesture);
      // A wheel report names no button, so it never ends the gesture: it keeps its
      // own route while the pressed button stays held.
      if (held === undefined || (button !== held && !packet.anonymousRelease)) continue;
      if (mouse.release) return releaseGesture(gesture, mouse);
      return mouse.motion ? moveGesture(gesture, mouse) : CONSUMED;
    }

    const held = buttons.gestureButton("review-list");
    if (held === undefined) return undefined;
    if (packet.press && button === held) {
      // The held press cannot be the one this packet starts. Retire it and free
      // its button; the new press then needs its own authorization below.
      interruptReviewPress();
      buttons.drop(held);
      return undefined;
    }
    if (packet.anonymousRelease) {
      // This completes the press ONLY when its button was the sole one reported
      // down. Otherwise it may be another button's release: retire the press and
      // keep its fence, so neither this packet nor the real release activates.
      if (soleReleasedButton === held) return releaseGesture("review-list", mouse);
      interruptReviewPress();
      return CONSUMED;
    }
    if (button === held) {
      if (mouse.release) return releaseGesture("review-list", mouse);
      return mouse.motion ? moveGesture("review-list", mouse) : CONSUMED;
    }
    // Any other button, or a wheel report, is unrelated input: the press can no
    // longer complete, its button stays fenced, and this packet keeps its route.
    if (button !== undefined || mouse.wheel) interruptReviewPress();
    return undefined;
  }

  // --- Ordinary routes. ---

  /** A wheel report over a host pane never reaches the child, whatever it scrolls. */
  function routeHostWheel(
    mouse: ParsedMouseInput,
    shown: MouseFramePresentation | undefined,
    slot: HostPaneRect | undefined,
    rosterPane: HostPaneRect | undefined,
  ): PointerOutcome {
    const direction = wheelNotch(mouse);
    if (direction === undefined || shown === undefined) return CONSUMED;
    // Over a drawn Review-settings list, or the New form's open Host list, the
    // report steps that highlight one row and activates nothing (#723).
    if (slot !== undefined && writtenGeneration === geometryGeneration && formSlotIsCurrent(shown)) {
      const at = within(slot, mouse);
      if (shown.sidebar.scrollReviewSettingsAt(...at, direction)
        || shown.sidebar.scrollFormHostPickerAt?.(...at, direction) === true) return REDRAW;
    }
    // Over the left roster it scrolls that pane's own viewport (#439), even while
    // a drag preview is on screen. Anywhere else it is a consumed no-op.
    return rosterPane !== undefined && shown.sidebar.scrollRosterAt(...within(rosterPane, mouse), direction)
      ? REDRAW
      : CONSUMED;
  }

  /**
   * A left press on the roster the written frame drew. The scrollbar lane is
   * checked before any card (#613): a thumb press is held, a bare-track press
   * jumps the same window, and a card press is held for a click or drag (#477).
   * Undefined keeps the ordinary press-time activation.
   */
  function pressRoster(
    shown: MouseFramePresentation,
    pane: HostPaneRect,
    button: number,
    mouse: ParsedMouseInput,
  ): PointerOutcome | undefined {
    const at = within(pane, mouse);
    if (shown.sidebar.beginScrollbarAt(...at)) {
      buttons.hold(button, "scrollbar");
      syncCapture();
      return REDRAW;
    }
    if (shown.sidebar.jumpScrollbarAt(...at)) return REDRAW;
    if (!shown.sidebar.beginSessionPointerAt(...at)) return undefined;
    buttons.hold(button, "session");
    syncCapture();
    // Deliberate like any other human action, even though nothing visibly moved.
    return { deliberate: true, refresh: "none", forwardToMain: false };
  }

  /** The ordinary press-time activation of whatever row the written frame drew here. */
  function activateRow(
    shown: MouseFramePresentation,
    inForm: boolean,
    formReplacedRoster: boolean,
    at: PaneCoordinates,
  ): PointerOutcome {
    // A confirmation owns the right-hand slot, so there only the written left
    // roster may act on a press.
    if (inForm && shown.focus === "confirm") return CONSUMED;
    const selectionMoved = watchSelection(ports.facts().sidebar);
    const activated = inForm || formReplacedRoster
      ? shown.sidebar.activateFormRowAt(...at)
      : shown.sidebar.activateRosterAt(...at);
    return activated ? relayout(selectionMoved()) : CONSUMED;
  }

  /**
   * The ONE roster focus-only click gate for Main content, local or remote. The
   * written frame and the latest candidate must agree on the drawn source,
   * rectangle, and pane geometry; the click must land on content that frame drew
   * (padding belongs to the host, #474); and that source must still be current.
   */
  function canFocusMain(mouse: ParsedMouseInput, shown: MouseFramePresentation): boolean {
    const { layout, sidebar } = ports.facts();
    if (sidebar === undefined || layout === undefined || latest === undefined
      || !sidebar.visible || sidebar.focus !== "sidebar"
      || !sameMainFocusClickTarget(shown, latest)
      || !sameNativePaneGeometry(shown.layout, layout)) return false;
    if (shown.nativeOwnerId !== undefined) {
      return contains(shown.nativeContent, mouse) && ports.sourceIsCurrent(shown);
    }
    // A remote frame must also post-date any reflow, even a same-size roundtrip.
    return contains(shown.remoteContent?.rect, mouse)
      && shown.contentSource?.startsWith("remote|") === true
      && writtenGeneration === geometryGeneration
      && ports.sourceIsCurrent(shown);
  }

  /**
   * Focuses Main and nothing else. The fence is set before the focus change, so
   * any capture sync that triggers already sees it, and the click is never
   * replayed even if the Sidebar refuses a raced state change.
   */
  function focusMain(packet: MousePacket, button: number): PointerOutcome {
    buttons.hold(button, packet.legacy ? "main-focus-legacy" : "main-focus");
    return ports.facts().sidebar?.focusMainFromNativeClick() === true ? relayout(true) : CONSUMED;
  }

  /** A visible host pane owns every report over it, including unhandled ones. */
  function routeHostPane(
    packet: MousePacket,
    shown: MouseFramePresentation | undefined,
    hitLayout: HostLayout,
    pane: HostPaneRect,
    inForm: boolean,
    hitMapPending: boolean,
  ): PointerOutcome {
    const { mouse, button } = packet;
    if (packet.press && button !== undefined) buttons.hold(button, "host");
    const slot = formSlotRect(hitLayout);
    if (mouse.wheel) return routeHostWheel(mouse, shown, slot, inForm ? undefined : pane);
    if (!packet.leftPress || button === undefined) return CONSUMED;
    // The roster's maps own this press only where the written frame drew it: not
    // the form slot, and not a narrow overlay whose form replaced it.
    const formReplacedRoster = hitLayout.sidebarOverlay && shown?.focus === "form";
    const onRoster = !inForm && !formReplacedRoster;
    // Revoked or reflowed roster maps authorize neither route, so the press is
    // consumed instead of falling through to activation.
    if (onRoster && !rosterIsCurrent(shown)) return CONSUMED;
    if (shown === undefined || hitMapPending) return CONSUMED;
    if (onRoster) {
      const held = pressRoster(shown, pane, button, mouse);
      if (held !== undefined) return held;
    }
    if (slot !== undefined && shown.sidebar.beginReviewPointerAt(...within(slot, mouse))) {
      // The native list only highlighted that row; drag reporting is what lets a
      // pointer leaving it retire the press instead of completing a click (#723).
      buttons.hold(button, "review-list");
      syncCapture();
      return REDRAW;
    }
    return activateRow(shown, inForm, formReplacedRoster, within(pane, mouse));
  }

  function route(data: string, mouse: ParsedMouseInput): PointerOutcome {
    const { phase, layout, sidebar } = ports.facts();
    if (phase !== "active" || sidebar === undefined || layout === undefined) return CONSUMED;
    // Keep this frame for the whole report: a newer coalesced render must never
    // retarget its coordinate.
    const shown = written;
    const hitLayout = shown?.layout ?? layout;
    const hitMapPending = shown === undefined || latest === undefined || !sameMouseAuthorization(shown, latest);
    const packet = readMousePacket(data, mouse);
    const { button } = packet;
    const soleReleasedButton = buttons.observe(packet, capture.pressOnly());
    if (packet.press && button !== undefined && buttons.replaceStaleFence(button)) syncCapture();

    const held = routeHeldGesture(packet, soleReleasedButton);
    if (held !== undefined) return held;
    // A legacy release could not tell an overlapping press from the focus press,
    // so the overlapping one stays host-owned too rather than forwarding a press
    // whose release could never be forwarded safely.
    if (packet.legacy && packet.press && button !== undefined && buttons.awaitsFocusRelease()) {
      buttons.hold(button, "main-focus-legacy");
      syncCapture();
      return CONSUMED;
    }
    if (mouse.release) {
      const release = buttons.release(packet);
      if (release.legacyFocusEnded) syncCapture();
      if (release.consumed) return CONSUMED;
    }
    if (mouse.motion && button !== undefined && buttons.owns(button)) return CONSUMED;

    const inForm = contains(hitLayout.form, mouse);
    const pane = inForm ? hitLayout.form : contains(hitLayout.sidebar, mouse) ? hitLayout.sidebar : undefined;
    if (pane !== undefined) return routeHostPane(packet, shown, hitLayout, pane, inForm, hitMapPending);
    if (packet.leftPress && button !== undefined && shown !== undefined && canFocusMain(mouse, shown)) {
      return focusMain(packet, button);
    }
    return FORWARD;
  }

  // --- Frame boundary and lifecycle. ---

  function offer(frame: MouseFramePresentation): OfferedFrame {
    const requiresWrite = (written !== undefined && !sameWrittenBoundary(written, frame))
      || (latest !== undefined && !sameWrittenBoundary(latest, frame));
    const offeredGeneration = geometryGeneration;
    latest = frame;
    return {
      requiresWrite,
      settle(disposition) {
        // Retain what ACTUALLY reached the screen, even when a newer candidate is
        // already queued: discarding the only real write would close the pointer
        // over a screen the operator sees. Readers compare it with the latest
        // candidate by value, so a stale write never authorizes anything.
        if (disposition === "written") {
          written = frame;
          writtenGeneration = offeredGeneration;
          // The only re-arm after a scroll.
          armEdgeTimer();
        }
        // The Sidebar may have retired a gesture while composing this frame. An
        // unchanged frame is the same boundary.
        for (const gesture of ALL_GESTURES) reconcileGesture(gesture);
      },
    };
  }

  function layoutChanging(next: HostLayout, cause: "compose" | "reconcile"): void {
    if (cause === "reconcile") {
      // Both roster gestures end when the roster stops being drawn.
      for (const gesture of ["session", "scrollbar"] as const) {
        if (buttons.gestureButton(gesture) !== undefined
          && (next.sidebar === undefined || ports.facts().sidebar?.visible !== true)) cancelGesture(gesture);
      }
    }
    // A Review press is bound to its form slot. A peer alert band can move that
    // slot and later put it back, so the transition itself has to retire the
    // press: comparing at release time could never see the reflow in between.
    if (buttons.gestureButton("review-list") === undefined) return;
    const { layout, sidebar } = ports.facts();
    const before = layout === undefined ? undefined : formSlotRect(layout);
    const after = formSlotRect(next);
    if (sidebar?.focus !== "form" || after === undefined || !samePaneGeometry(before, after)) {
      cancelGesture("review-list");
    }
  }

  function forgetFrames(): void {
    written = undefined;
    latest = undefined;
  }

  return {
    route,
    offer,
    evidence: () => ({ written, latest }),
    layoutChanging,
    sidebarInvalidated: () => reconcileGesture("review-list"),
    syncCapture,
    revoke() {
      forgetFrames();
      cancelGestures();
    },
    reflow() {
      cancelGestures();
      geometryGeneration += 1;
    },
    suspend() {
      cancelGestures();
      buttons.dropHostPresses();
    },
    forgetFrames,
    releaseCapture: (policy) => capture.release(policy),
    dispose() {
      buttons.clear();
      clearEdgeTimer();
    },
  };
}
