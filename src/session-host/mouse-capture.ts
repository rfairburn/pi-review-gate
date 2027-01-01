/**
 * The mouse-reporting modes this host enabled on the OUTER terminal.
 *
 * `chooseMouseCapture` decides what the terminal should report; `MouseCapture`
 * owns what it was actually told. A mode counts as changed only after its write
 * succeeded, so a later release disables exactly the modes this host enabled and
 * never guesses at pre-existing ones. Capture only: nothing here forwards or
 * authorizes a packet.
 */
import type { TerminalMouseReportingRequest } from "./terminal-surface";

type TrackingMode = 9 | 1000 | 1002 | 1003;

export interface MouseCaptureModes {
  /** DEC private tracking mode, or undefined for no mouse reports at all. */
  readonly tracking: TrackingMode | undefined;
  /** Cell-coordinate SGR encoding (1006). */
  readonly sgr: boolean;
}

/**
 * Outer tracking mode for one child's request. `none` asks for no capture, and
 * `sgr-pixels` is never requested because positional input is expressed in cells.
 */
function requestedTracking(request: TerminalMouseReportingRequest | undefined): TrackingMode | undefined {
  if (request === undefined || request.mouseEncoding === "sgr-pixels") return undefined;
  switch (request.mouseTracking) {
    case "x10": return 9;
    case "vt200": return 1000;
    case "drag": return 1002;
    case "any": return 1003;
    default: return undefined;
  }
}

/** Mode 9 and disabled tracking cannot report releases. */
function reportsReleases(tracking: TrackingMode | undefined): boolean {
  return tracking !== undefined && tracking !== 9;
}

/** True when a press over the host would never get its matching release reported. */
export function losesHostReleases(hostPaneVisible: boolean, local: TerminalMouseReportingRequest | undefined): boolean {
  return !hostPaneVisible && !reportsReleases(requestedTracking(local));
}

export function chooseMouseCapture(needs: {
  /** The focused local child's own request. */
  readonly local: TerminalMouseReportingRequest | undefined;
  /** The focused remote owner's request, only while its input is enabled. */
  readonly remote: TerminalMouseReportingRequest | undefined;
  readonly hostPaneVisible: boolean;
  readonly gestureHeld: boolean;
  readonly awaitingLegacyRelease: boolean;
}): MouseCaptureModes {
  let tracking = requestedTracking(needs.local);
  let sgr = tracking !== undefined;
  // The host needs cell-coordinate button reports for every visible pane,
  // including a wide sidebar beside Main and an empty session roster. Use the
  // least permissive mode that still reports presses and releases, and keep a
  // child's stronger drag/any mode when Main owns the native viewport.
  if (needs.hostPaneVisible) {
    if (!reportsReleases(tracking)) tracking = 1000;
    sgr = true;
  }
  // A selected remote owner captures the pointer for ITS own reporting mode: a
  // drag/any gesture, and every gesture in a narrow or hidden-sidebar Main pane,
  // has to reach the written-source gate instead of being limited to the host's
  // press-only capture.
  const remote = requestedTracking(needs.remote);
  if (remote !== undefined) {
    tracking = remote;
    sgr = true;
  }
  // A held gesture exists only through MOTION. For its lifetime alone, capture is
  // raised to drag reporting after the native choices above, so a stronger child
  // request is never downgraded and any-event (1003) hover is never requested.
  if (needs.gestureHeld && tracking !== undefined) {
    if (tracking < 1002) tracking = 1002;
    sgr = true;
  }
  // While a legacy focus press still waits for its release, keep reporting
  // releases so its fence can end; the ordinary mode then returns.
  if (needs.awaitingLegacyRelease && !reportsReleases(tracking)) {
    tracking = 1000;
    sgr = true;
  }
  return { tracking, sgr };
}

export interface MouseCapture {
  /** True while the terminal reports presses without ever reporting a release. */
  pressOnly(): boolean;
  /**
   * Moves the terminal to `next`: old tracking off, new tracking on, then the
   * encoding. Stops at the first refused write, keeping what is really enabled.
   */
  apply(next: MouseCaptureModes): void;
  /**
   * Disables only what this host enabled. A handoff stops at the first failure;
   * shutdown attempts both. True when nothing of this host's capture remains.
   */
  release(policy: "stop-on-failure" | "attempt-all"): boolean;
}

export function createMouseCapture(ports: {
  /** One owned terminal write; false when the terminal refused it. */
  write(sequence: string): boolean;
  /** The terminal is about to stop reporting releases. */
  onReleasesLost(): void;
}): MouseCapture {
  let tracking: TrackingMode | undefined;
  let sgr = false;

  function disableTracking(): boolean {
    if (tracking === undefined) return true;
    if (!ports.write(`\x1b[?${tracking}l`)) return false;
    tracking = undefined;
    return true;
  }

  function setSgr(next: boolean): boolean {
    if (sgr === next) return true;
    if (!ports.write(next ? "\x1b[?1006h" : "\x1b[?1006l")) return false;
    sgr = next;
    return true;
  }

  return {
    pressOnly: () => tracking === 9,
    apply(next) {
      if (tracking !== next.tracking) {
        // A button reported down before this point can go up unreported.
        if (!reportsReleases(next.tracking)) ports.onReleasesLost();
        if (!disableTracking()) return;
        if (next.tracking !== undefined) {
          if (!ports.write(`\x1b[?${next.tracking}h`)) return;
          tracking = next.tracking;
        }
      }
      setSgr(next.sgr);
    },
    release(policy) {
      const trackingReleased = disableTracking();
      if (!trackingReleased && policy === "stop-on-failure") return false;
      return setSgr(false) && trackingReleased;
    },
  };
}
