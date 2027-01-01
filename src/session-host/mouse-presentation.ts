/**
 * What one composed host frame showed the pointer, and when two of them mean the same.
 *
 * A `MouseFramePresentation` is an immutable value: Main builds one for every
 * composition, the frame writer decides whether it reached the screen, and
 * `outer-pointer.ts` decides which one may authorize input. This module only
 * describes and compares them. It holds no state and grants no authority.
 */
import type { HostLayout, HostPaneRect } from "./compositor";
import { sameNativeIoReceipt, type CanonicalSessionGeometry, type WrittenRemoteNativeInput } from "./remote-native-input";
import type {
  SidebarController,
  SidebarMousePresentation,
  SidebarRemoteCloseRow,
  SidebarRemoteEditRow,
  SidebarRemoteNativeEditRow,
} from "./sidebar";

export interface MouseFramePresentation {
  readonly layout: HostLayout;
  readonly focus: SidebarController["focus"];
  readonly sidebar: SidebarMousePresentation;
  /** Current active LOCAL owner only when its complete native frame matched this layout. */
  readonly nativeOwnerId: string | undefined;
  /**
   * The rectangle the owner's frame actually filled inside the native pane (#474).
   * A session smaller than this pane is drawn at the pane's top-left corner and
   * padded, so positional authority ends where this rectangle ends.
   */
  readonly nativeContent: HostPaneRect | undefined;
  /**
   * The uncovered rectangle the selected REMOTE viewport filled in this frame and
   * the exact subscription that viewport was drawn from, only when the compositor
   * actually drew that remote source in Main: never for a form-replaced or
   * overlay-covered pane, a status-only (no-surface) remote frame, or a local row.
   * It is the remote counterpart of `nativeContent` for the host-owned roster
   * focus-only click, and never input or copy authority. The publish sequence is
   * deliberately absent, so ordinary output never revokes it.
   */
  readonly remoteContent: RemoteDrawnContent | undefined;
  /** Canonical size/revision the drawn content came from, when the manager reported one. */
  readonly nativeGeometry: CanonicalSessionGeometry | undefined;
  /**
   * Generalized identity of the ONE source this frame actually drew: `local|<row>`
   * for a live local owner, or the exact remote kind/host/run/row/generation and
   * native conversation epoch for a selected remote viewport. Undefined when
   * nothing defensible was drawn. `nativeOwnerId` stays local-only for the
   * existing positional/clipboard validators; this key is what makes a source
   * replacement (a different host, row, run, selection, or conversation) a
   * semantic boundary even when the composed bytes are identical.
   */
  readonly contentKey: string | undefined;
  /**
   * The full drawn-source receipt descriptor: the content key plus the exact
   * subscription, publish sequence, canonical geometry revision, and the actual
   * uncovered rectangle. Only the copy carried by the presentation the writer
   * reported as `written` is a receipt; a queued, held, or superseded candidate
   * never becomes one.
   */
  readonly contentSource: string | undefined;
  /**
   * Geometry epoch of the remote-close highlight receipt. A resize advances the
   * live epoch, so a presentation written before it can never authorize a Close
   * after the terminal reflowed — even when the reflow returns to the same size
   * before anything is repainted, and even if an older in-flight write settles.
   */
  readonly remoteCloseEpoch: number;
  /**
   * Actual-written remote native IO receipt of THIS frame, only while the frame
   * drew the selected remote viewport uncovered inside Main. Absent for local
   * rows, covered panes, and for legacy display-only streams that publish no
   * host-written source. Never authority: the input and copy paths re-prove every
   * current fact on each protected attempt.
   */
  readonly nativeInput: WrittenRemoteNativeInput | undefined;
}

/**
 * What one frame drew of the selected remote viewport: its rectangle, the
 * subscription, and the owner's canonical geometry revision. An owner-side
 * reflow back to the same size is a new revision even when nothing on this
 * viewer moved.
 */
export interface RemoteDrawnContent {
  readonly rect: HostPaneRect;
  readonly subscriptionId: string;
  readonly geometryRevision: number;
}

function sameRemoteDrawnContent(a: RemoteDrawnContent | undefined, b: RemoteDrawnContent | undefined): boolean {
  return a === undefined
    ? b === undefined
    : b !== undefined && a.subscriptionId === b.subscriptionId
      && a.geometryRevision === b.geometryRevision
      && samePaneGeometry(a.rect, b.rect);
}

export function sameMouseAuthorization(a: MouseFramePresentation, b: MouseFramePresentation): boolean {
  // Focus and owner are part of native click authorization even when a
  // too-small fallback and a hidden native cursor make the composed bytes
  // identical. Keep their transitions behind the writer's written boundary.
  if (a.focus !== b.focus || a.nativeOwnerId !== b.nativeOwnerId) return false;
  const pane = (rect: HostPaneRect | undefined): readonly number[] | null => rect === undefined
    ? null
    : [rect.column, rect.row, rect.cols, rect.rows];
  if (a.layout.sidebarOverlay !== b.layout.sidebarOverlay
    || pane(a.layout.sidebar)?.join(",") !== pane(b.layout.sidebar)?.join(",")
    || pane(a.layout.form)?.join(",") !== pane(b.layout.form)?.join(",")) return false;
  // The drawn content rectangle and the canonical size it was drawn from are part
  // of positional authority (#474). A session that grew or shrank behind a queued
  // replacement frame crosses the writer's written boundary before newly exposed
  // padding, or a new size, authorizes anything at all.
  const rect = (value: HostPaneRect | undefined): string => value === undefined
    ? ""
    : `${value.column}:${value.row}:${value.cols}:${value.rows}`;
  const geometry = (value: CanonicalSessionGeometry | undefined): string => value === undefined
    ? ""
    : `${value.cols}x${value.rows}@${value.revision}`;
  if (rect(a.nativeContent) !== rect(b.nativeContent)
    || !sameRemoteDrawnContent(a.remoteContent, b.remoteContent)
    || geometry(a.nativeGeometry) !== geometry(b.nativeGeometry)) return false;
  // The drawn source itself is part of authorization: a different local row, a
  // different remote host/run/row/selection, or a new native conversation epoch
  // needs its own written frame before anything is authorized against it, even
  // when the composed bytes happen to match.
  if (a.contentKey !== b.contentKey) return false;
  if (a.layout.sidebar === undefined && a.layout.form === undefined) return true;
  return a.sidebar.authorizationKey === b.sidebar.authorizationKey;
}

/** Native tuple and owner labels are part of the written Edit intent. */
export function sameRemoteEditRow(a: SidebarRemoteEditRow | undefined, b: SidebarRemoteEditRow | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.hostId === b.hostId && a.hostRunId === b.hostRunId && a.rowId === b.rowId
    && a.nativeSessionId === b.nativeSessionId && a.nativeSessionEpoch === b.nativeSessionEpoch
    && a.row === b.row && a.height === b.height && a.cols === b.cols && a.rows === b.rows
    && a.focus === b.focus
    && a.title === b.title && a.hostLabel === b.hostLabel;
}

/** A selection-only change needs its own write, even when the card text is identical. */
export function sameRemoteNativeEditRow(
  a: SidebarRemoteNativeEditRow | undefined,
  b: SidebarRemoteNativeEditRow | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.hostId === b.hostId && a.hostRunId === b.hostRunId && a.rowId === b.rowId
    && a.backend === b.backend && a.nativeNameSelection === b.nativeNameSelection
    && a.row === b.row && a.height === b.height && a.cols === b.cols && a.rows === b.rows
    && a.focus === b.focus
    && a.title === b.title && a.hostLabel === b.hostLabel;
}

/**
 * Value equality for one written remote-close highlight. Only the minimal owner
 * target, the drawn row/height, the pane geometry, the focus domain, and the
 * condensed preflight facts matter: never object identity, never the sidebar's
 * mouse-authorization key, and never the native conversation tuple, labels, or
 * content stream. A moved highlight, a reordered/reflowed row, or a changed
 * idleness/progress observation is a different written frame.
 */
export function sameRemoteCloseRow(a: SidebarRemoteCloseRow | undefined, b: SidebarRemoteCloseRow | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.hostId === b.hostId
    && a.hostRunId === b.hostRunId
    && a.rowId === b.rowId
    && a.row === b.row
    && a.height === b.height
    && a.cols === b.cols
    && a.rows === b.rows
    && a.focus === b.focus
    && a.lifecycle === b.lifecycle
    && a.hasLiveProcess === b.hasLiveProcess
    && a.idle === b.idle;
}

export function samePaneGeometry(a: HostPaneRect | undefined, b: HostPaneRect | undefined): boolean {
  return a === undefined
    ? b === undefined
    : b !== undefined && a.column === b.column && a.row === b.row && a.cols === b.cols && a.rows === b.rows;
}

export function sameNativePaneGeometry(a: HostLayout, b: HostLayout): boolean {
  return a.cols === b.cols && a.rows === b.rows
    && a.sidebarOverlay === b.sidebarOverlay
    && !a.sidebarOverlay && a.sidebar !== undefined && b.sidebar !== undefined
    && a.form === undefined && b.form === undefined
    && samePaneGeometry(a.native, b.native)
    && samePaneGeometry(a.sidebar, b.sidebar);
}

/**
 * The roster-focused frame drew the same ONE Main content source (a live local
 * owner or the selected remote viewport) in the same uncovered rectangle and pane
 * geometry as `b`. Shared by the local and remote focus-only click; each source
 * still proves its own current target separately.
 */
export function sameMainFocusClickTarget(a: MouseFramePresentation, b: MouseFramePresentation): boolean {
  return a.focus === "sidebar" && b.focus === "sidebar"
    && a.contentKey !== undefined && a.contentKey === b.contentKey
    && a.nativeOwnerId === b.nativeOwnerId
    && samePaneGeometry(a.nativeContent, b.nativeContent)
    && sameRemoteDrawnContent(a.remoteContent, b.remoteContent)
    && sameNativePaneGeometry(a.layout, b.layout);
}

/**
 * The pane a host form can occupy: the form slot in a wide layout, or the whole
 * sidebar where a narrow overlay replaced the roster with the form.
 */
export function formSlotRect(layout: HostLayout): HostPaneRect | undefined {
  return layout.form ?? (layout.sidebarOverlay ? layout.sidebar : undefined);
}

/**
 * True when `b` may inherit the written boundary of `a`. Distinct targets can
 * render identical bytes (for example Saved conversations with matching captions
 * and workspaces), so every fact that authorizes something has to be compared by
 * value: an unequal presentation needs its own actual write first.
 */
export function sameWrittenBoundary(a: MouseFramePresentation, b: MouseFramePresentation): boolean {
  return sameMouseAuthorization(a, b)
    // The remote-close highlight is its own written value: an ownership count can
    // take a card from "not idle" to "idle" without changing a rendered byte or
    // the mouse authorization identity.
    && sameRemoteCloseRow(a.sidebar.remoteClose, b.sidebar.remoteClose)
    && sameRemoteEditRow(a.sidebar.remoteEdit, b.sidebar.remoteEdit)
    && sameRemoteNativeEditRow(a.sidebar.remoteNativeEdit, b.sidebar.remoteNativeEdit)
    && a.remoteCloseEpoch === b.remoteCloseEpoch
    // A mode- or source-only change can render identical bytes. It is still a new
    // native IO boundary, separate from the shared UI identity above, and never
    // becomes a Close prerequisite.
    && sameNativeIoReceipt(a.nativeInput, b.nativeInput);
}
