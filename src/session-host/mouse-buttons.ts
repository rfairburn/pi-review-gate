/**
 * Which pressed mouse buttons this host owns, and until when.
 *
 * A button has exactly one owner, so a release ends exactly one entry and no
 * two holders ever have to be kept in step. The store also accounts for legacy
 * X10 releases, which never name the button that went up. It decides ownership
 * only: it routes nothing and knows nothing about layouts, frames, or modes.
 */
import type { ParsedMouseInput } from "./input";

/**
 * A press the host holds for its whole gesture, wherever the pointer travels:
 * - "session": a session-card press or drag (#477). The pending press, the
 *   transient target, the preview, and the list window stay in the Sidebar, so
 *   this is never a second copy of the order.
 * - "scrollbar": a thumb drag of the roster's drawn scrollbar lane (#613). It
 *   moves only the roster's own list window and activates nothing.
 * - "review-list": a Review-settings list row press (#723). Only the Sidebar's
 *   completed click can activate anything.
 */
export type PointerGesture = "session" | "scrollbar" | "review-list";

/**
 * - "host": a press over a host pane. It stays host-owned through motion and
 *   release even if the pointer crosses into Main. It is ordinary bookkeeping,
 *   which the mouse-mode rules may discard.
 * - "main-focus": the roster's focus-only click on Main content. The focus change
 *   can raise outer reporting to the content owner's own drag/any mode, so the
 *   mode rules never discard it: it fences that button's motion and release.
 *   "main-focus-legacy" is the same fence for a press received in X10 encoding;
 *   it also ends once the anonymous releases account for every button down.
 * - a live gesture, or the "retired-" fence of one the host abandoned. The
 *   physical release of an abandoned press must never reach a child without its
 *   press, so that fence outlives the gesture until the matching release, a
 *   replacement press, or teardown.
 */
type ButtonOwner = "host" | "main-focus" | "main-focus-legacy" | PointerGesture | `retired-${PointerGesture}`;

/** One parsed report with the button facts every ownership decision needs. */
export interface MousePacket {
  readonly mouse: ParsedMouseInput;
  /** X10 encoding, whose releases never name their button. */
  readonly legacy: boolean;
  /** The named button; undefined for a wheel report and for an anonymous release. */
  readonly button: number | undefined;
  readonly press: boolean;
  /** An unmodified left press, the only press that starts or activates anything. */
  readonly leftPress: boolean;
  /** A real button release that names no button. A wheel report never is one. */
  readonly anonymousRelease: boolean;
}

function buttonId(mouse: ParsedMouseInput, legacy: boolean): number | undefined {
  if (mouse.wheel) return undefined;
  // Keep the extended-button bit (SGR buttons 8-11) so a side button never
  // aliases the left/middle/right button it shares low bits with; strip only the
  // modifier and motion flags. Button code 3 is the unidentified release; only a
  // legacy packet uses low bits 3 alone (an extended legacy release) for it.
  const id = mouse.button & 0x83;
  return id === 3 || (legacy && (id & 3) === 3) ? undefined : id;
}

export function readMousePacket(data: string, mouse: ParsedMouseInput): MousePacket {
  const legacy = data.startsWith("\x1b[M");
  const button = buttonId(mouse, legacy);
  const press = !mouse.release && !mouse.motion && !mouse.wheel && buttonId(mouse, false) !== undefined;
  return {
    mouse,
    legacy,
    button,
    press,
    leftPress: press && mouse.button === 0,
    anonymousRelease: button === undefined && mouse.release && !mouse.wheel,
  };
}

/** What one release ended. */
export interface ButtonRelease {
  /** The host owned the press, so the release must not travel any further. */
  readonly consumed: boolean;
  /** The release ended a legacy focus fence, which may have been holding capture up. */
  readonly legacyFocusEnded: boolean;
}

export interface MouseButtons {
  /**
   * Accounts for one report before anything is routed. Returns the only button
   * an anonymous release can belong to, when exactly one was reported down.
   * A press-only capture never reports a release, so its presses are not listed.
   */
  observe(packet: MousePacket, pressOnly: boolean): number | undefined;
  /** Drops every reported button: the capture is about to stop reporting releases. */
  forgetReported(): void;
  hold(button: number, owner: "host" | "main-focus" | "main-focus-legacy" | PointerGesture): void;
  owns(button: number): boolean;
  /** The button of a live gesture; undefined once it ended or was abandoned. */
  gestureButton(gesture: PointerGesture): number | undefined;
  hasLiveGesture(): boolean;
  /** Abandons a live gesture but keeps fencing its button. False when none was live. */
  retireGesture(gesture: PointerGesture): boolean;
  /** Ends a live gesture with its own release. False when none was live. */
  endGesture(gesture: PointerGesture): boolean;
  /**
   * A replacement press of a button whose gesture was abandoned, or whose focus
   * click never reported its release, ends that stale fence. True when that
   * ended a legacy focus fence, which may have been holding capture up.
   */
  replaceStaleFence(button: number): boolean;
  /** Ends whatever this button is held for. */
  drop(button: number): void;
  release(packet: MousePacket): ButtonRelease;
  /** True while any focus-only press still waits for its release. */
  awaitsFocusRelease(): boolean;
  /** True while a legacy-encoded focus-only press still waits for its release. */
  awaitsLegacyFocusRelease(): boolean;
  /** Drops ordinary host-pane presses only; gestures and fences stay. */
  dropHostPresses(): void;
  clear(): void;
}

export function createMouseButtons(): MouseButtons {
  // Only the bounded terminal button ids can ever be present, so the reads below
  // scan a bounded map instead of maintaining a second mirror per gesture.
  const owners = new Map<number, ButtonOwner>();
  // Every observed press is noted, owned or not, so a legacy fence ends only when
  // the anonymous releases account for all reported buttons. This resolves
  // anonymous releases; it never authorizes routing.
  const reportedDown = new Set<number>();
  let anonymousReleases = 0;

  function gestureButton(gesture: PointerGesture): number | undefined {
    for (const [button, owner] of owners) {
      if (owner === gesture) return button;
    }
    return undefined;
  }

  function awaitsLegacyFocusRelease(): boolean {
    return [...owners.values()].includes("main-focus-legacy");
  }

  function forgetReported(): void {
    reportedDown.clear();
    anonymousReleases = 0;
  }

  /** An anonymous release cannot end a fence some other button might account for. */
  function survivesAnonymousRelease(owner: ButtonOwner, legacy: boolean): boolean {
    // A named (SGR) focus press still needs its named release.
    if (owner === "main-focus") return true;
    return (owner === "retired-review-list" || owner === "main-focus-legacy")
      && (!legacy || reportedDown.size !== 0);
  }

  return {
    observe(packet, pressOnly) {
      const { mouse, button } = packet;
      // Snapshot before the accounting below can clear the set.
      const sole = packet.legacy && packet.anonymousRelease && reportedDown.size === 1
        ? reportedDown.values().next().value
        : undefined;
      if (packet.press && button !== undefined && !pressOnly) {
        // A new press of a still-listed button accounts for an earlier anonymous release.
        if (reportedDown.has(button) && anonymousReleases > 0) anonymousReleases -= 1;
        reportedDown.add(button);
      } else if (mouse.release && !mouse.wheel) {
        if (button !== undefined) reportedDown.delete(button);
        else if (packet.legacy) anonymousReleases += 1;
        if (anonymousReleases >= reportedDown.size) forgetReported();
      }
      return sole;
    },
    forgetReported,
    hold(button, owner) {
      owners.set(button, owner);
    },
    owns: (button) => owners.has(button),
    gestureButton,
    hasLiveGesture: () => gestureButton("session") !== undefined
      || gestureButton("scrollbar") !== undefined
      || gestureButton("review-list") !== undefined,
    retireGesture(gesture) {
      const button = gestureButton(gesture);
      if (button === undefined) return false;
      owners.set(button, `retired-${gesture}`);
      return true;
    },
    endGesture(gesture) {
      const button = gestureButton(gesture);
      return button !== undefined && owners.delete(button);
    },
    replaceStaleFence(button) {
      const owner = owners.get(button);
      switch (owner) {
        case "retired-session":
        case "retired-scrollbar":
        case "retired-review-list":
        case "main-focus":
        case "main-focus-legacy":
          owners.delete(button);
          return owner === "main-focus-legacy";
        default:
          return false;
      }
    },
    drop(button) {
      owners.delete(button);
    },
    release(packet) {
      const { button } = packet;
      if (button !== undefined) {
        const legacyFocusEnded = owners.get(button) === "main-focus-legacy";
        return { consumed: owners.delete(button), legacyFocusEnded };
      }
      // The host can own an anonymous release only if it owns a press.
      if (!packet.anonymousRelease || owners.size === 0) return { consumed: false, legacyFocusEnded: false };
      const awaited = awaitsLegacyFocusRelease();
      for (const [held, owner] of [...owners]) {
        if (!survivesAnonymousRelease(owner, packet.legacy)) owners.delete(held);
      }
      return { consumed: true, legacyFocusEnded: awaited && !awaitsLegacyFocusRelease() };
    },
    awaitsFocusRelease: () => [...owners.values()].some((owner) => owner === "main-focus" || owner === "main-focus-legacy"),
    awaitsLegacyFocusRelease,
    dropHostPresses() {
      for (const [button, owner] of [...owners]) {
        if (owner === "host") owners.delete(button);
      }
    },
    clear() {
      owners.clear();
      forgetReported();
    },
  };
}
