/**
 * The Saved picker's vocabulary: the rows, actions, query-input contract, remote
 * view facts, and fixed notices that the sidebar publishes and the Saved modules
 * share. Declarations only; nothing here holds state or imports the sidebar.
 */
import type { OwnerSavedWindowFacts } from "./network/peer-saved";
import type { PeerSavedUiAction } from "./peer-ui-protocol";
import type { TextFieldMouseEvent, TextFieldMouseResult } from "../text-field-mouse";

/**
 * One saved-conversation row for the deliberate picker (issue 323): identity
 * and canonical caption only. Never a transcript, tool argument, question
 * text, or credential — the read-only listing API guarantees that shape.
 */
export interface SidebarSavedRow {
  readonly id: string;
  readonly file: string;
  readonly caption: string;
  /**
   * The exact recorded workspace (cwd) for this saved conversation, when the
   * catalog supplied one. Display-only metadata: it never affects admission,
   * ordering, or the opaque id/file. Absent/empty means "unavailable".
   */
  readonly cwd?: string;
}

/** The native actions the picker and its query input recognize. */
export type SidebarSavedPickerAction =
  | "tui.select.confirm"
  | "tui.select.cancel"
  | "tui.select.up"
  | "tui.select.down"
  | "app.session.delete"
  | "app.session.deleteNoninvasive";

/** A native pi-tui single-line Input and the shared native keybinding matcher. */
export interface SidebarSavedQueryInput {
  getValue(): string;
  handleInput(data: string): void;
  render(width: number): string[];
  matches(data: string, action: SidebarSavedPickerAction): boolean;
  keys?(action: SidebarSavedPickerAction): readonly string[];
  /**
   * Optional native caret placement (#714): the pinned Input's own public
   * `handleMouse`, which maps a left press on its single row through its own
   * horizontal scroll window. Absent: the query stays keyboard-only.
   */
  handleMouse?(event: TextFieldMouseEvent): TextFieldMouseResult | undefined;
  dispose(): void;
  readonly notice?: string;
}

/** Actions of the LOCAL Saved picker. A remote row never becomes one of these. */
export type SidebarLocalSavedAction =
  /** Open the saved-conversation picker and list the shared native catalog. */
  | { readonly type: "saved-list"; readonly requestId: number }
  /** Re-list after a successful saved-file deletion without losing the query. */
  | { readonly type: "saved-refresh"; readonly requestId: number; readonly pickerId: number }
  /** Query changes are resolved only from Main's current branded catalog. */
  | { readonly type: "saved-search"; readonly pickerId: number; readonly revision: number; readonly query: string }
  /** Drop Main's private catalog/search references when this pane is dismissed. */
  | { readonly type: "saved-dismiss"; readonly pickerId: number }
  /** Synchronous Main-side eligibility check before opening a confirmation. */
  | { readonly type: "saved-delete-prepare"; readonly pickerId: number; readonly requestId: number; readonly id: string; readonly file: string; readonly revision: number }
  /** Confirmed deletion of the frozen, prevalidated target. */
  | { readonly type: "saved-delete"; readonly pickerId: number; readonly requestId: number; readonly id: string; readonly file: string; readonly revision: number }
  /** Cancel an outstanding listing (dismiss or shutdown); Main aborts its signal. */
  | { readonly type: "saved-cancel"; readonly requestId: number }
  /** Deliberately open one listed conversation as a new independently owned child. */
  | { readonly type: "saved-open"; readonly requestId: number; readonly file: string; readonly sessionId: string };

/**
 * The Saved picker's current Host choice, as drawn. Local is the default at
 * every opening. A remote choice carries the exact observed owner run (or null),
 * whether the destination is still connected, and the OWNER's descriptive Saved
 * support and live delete exposure. Display facts only; nothing here is authority.
 */
export type SidebarSavedPickerHost =
  | { readonly kind: "local" }
  | {
      readonly kind: "remote";
      readonly hostId: string;
      readonly label: string;
      readonly hostRunId: string | null;
      readonly connected: boolean;
      readonly supported: boolean;
      readonly deleteExposed: boolean | null;
    };

/**
 * Read-only description of the remote Saved picker for Main: the exact picker,
 * query revision and text, selected destination/run, the bound owner
 * catalog/result (when one completed), the FULL result total, the absolute
 * selection, the bounded retained windows, and the newest outstanding read
 * request ids. It is a view, never authority.
 */
export interface SidebarRemoteSavedContext {
  readonly pickerId: number;
  readonly revision: number;
  readonly query: string;
  readonly hostId: string;
  readonly hostRunId: string | null;
  readonly catalogId: string | undefined;
  readonly resultId: string | undefined;
  readonly total: number | undefined;
  readonly issueCount: number;
  readonly selectedIndex: number;
  readonly windows: readonly { readonly offset: number; readonly length: number }[];
  readonly pendingReads: readonly number[];
}

/**
 * The one remote Saved picker frame the last complete render drew: the exact
 * picker/revision/host/run/catalog/result, the absolute selection, the pane
 * geometry, and every completely drawn row's absolute index and opaque owner
 * entry id (loading placeholders are never drawn rows). Main captures it beside
 * the composed frame and settles it through `settleSavedPickerRender` ONLY when
 * its writer reports that exact frame written; until then no Resume or
 * Delete-prepare can be emitted from it.
 */
export interface SidebarSavedPickerPresentation {
  readonly renderToken: number;
  /**
   * Monotonic Saved view epoch this frame was drawn under. Every actual
   * selection change, new query/result, Host or run change, and eviction of the
   * selected row advances it, so a frame (or an operation frozen from it) can
   * never regain authority by returning to identical values.
   */
  readonly viewEpoch: number;
  readonly pickerId: number;
  readonly revision: number;
  readonly hostId: string;
  readonly hostRunId: string;
  readonly catalogId: string;
  readonly resultId: string;
  readonly total: number;
  readonly selectedIndex: number;
  readonly selectedEntryId: string | undefined;
  readonly deleteExposed: boolean;
  readonly cols: number;
  readonly rows: number;
  readonly drawn: readonly { readonly paneRow: number; readonly index: number; readonly entryId: string }[];
}

/** The completed owner window facts the sidebar accepts (the wire's `window` fact set). */
export type SidebarRemoteSavedWindowFacts = Extract<OwnerSavedWindowFacts, { readonly kind: "window" }>;

/**
 * Fixed, bounded notices for the selected-host Saved picker. Each states only
 * what this side knows locally; none claims an owner outcome, a retry, a
 * reconnect, a cancellation, or a path, and no raw error text is shown.
 */
export const REMOTE_SAVED_UNWRITTEN_NOTICE =
  "That Saved list is not the displayed list; nothing was sent";
export const REMOTE_SAVED_HOST_CHANGED_NOTICE =
  "That host disconnected or its owner run changed; its Saved list was cleared and nothing was requested";
export const REMOTE_SAVED_UNSUPPORTED_NOTICE =
  "That host does not offer Saved history; nothing was requested";
export const REMOTE_SAVED_NO_RUN_NOTICE =
  "That host's owner run was not observed; nothing was requested";
export const REMOTE_SAVED_DISCONNECTED_NOTICE =
  "That host is disconnected; nothing was requested";
export const REMOTE_SAVED_DELETE_OFF_NOTICE =
  "That host does not allow remote history deletion; nothing was deleted";
export const REMOTE_SAVED_OTHER_RUN_NOTICE =
  "The remote host reported a different owner run; nothing was selected";
export const REMOTE_SAVED_UNCERTAIN_NOTICE =
  "UNCERTAIN: the remote request may have been handed off; outcome unknown";

/** Every action the Saved picker itself emits. */
export type SidebarSavedAction = SidebarLocalSavedAction | PeerSavedUiAction;
