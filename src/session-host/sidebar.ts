/**
 * Pure keyboard sidebar controller and bounded roster/form renderer for the
 * optional custom session host terminal sidebar (#323).
 *
 * Each sidebar row is an independent native process; the main UI is its
 * nativePTY frame, so this module renders ONLY the sidebar-owned panes: the
 * roster snapshot (top-level public agent/input/activity metadata), the
 * New/Edit forms, and the deliberate saved-conversation picker. It returns
 * plain, bounded lines at the supplied pane
 * geometry — `render()` for the focused pane, `renderRoster()`/`renderForm()`
 * for the wide layout that shows both at once. The compositor owns offsets,
 * composition over the native frame, the real TTY, and resizing.
 *
 * Hard boundaries of this module (pure frontend):
 *
 * - No process, PTY, network, filesystem, config, Git, or model work. All
 *   lifecycle/roster truth arrives as `SidebarItem` DTOs from the backend;
 *   launch/workspace validation stays in the backend. No host module is
 *   imported — in particular no TerminalSurface.
 * - UI actions never stop an instance directly: hiding the sidebar,
 *   confirming an item, abandoning a form, or asking to remove or stop a
 *   row only emits visibility/select/create/quit/remove/stop-remove action
 *   DTOs; the backend decides what they mean and performs any process stop.
 *   The sidebar itself never signals a process or deletes persistent files.
 * - Escape in MAIN focus is never intercepted (it stays native input, e.g.
 *   native menu cancellation); while MAIN is focused every chunk — including
 *   `q`/Ctrl+C and terminal-native bytes like bracketed pastes and Kitty key
 *   releases — is forwarded unchanged except the reserved, configurable
 *   toggle chord (legacy and Kitty packets both honored via the real
 *   matchesKey). The reserved chord is two-step: hidden -> show and focus
 *   the sidebar; visible with MAIN focus -> focus the sidebar without a
 *   visibility (resize) action; sidebar-owned focus -> hide and return to
 *   main. Only initial presses act; repeats/releases are consumed.
 * - Each native session renders as a fixed-height card: 5 rows expanded
 *   (default) or 3 collapsed, toggled per card with Space and persisted by
 *   id. Row 1 is ONLY the sanitized canonical title; status (selection
 *   marker, observed/unknown agent/input state), honest background counts
 *   (unknown is never shown as zero), and generic activity follow below.
 *   Scrolling keeps the complete highlighted card visible or falls back to
 *   the too-small pane, and selection-targeted keys (Enter, edit,
 *   stop/remove) act only on an entry the last roster render completely
 *   drew at its current height and order; hiding or overlaying the roster
 *   forgets it. One wheel notch inside the roster pane a written frame actually
 *   drew moves ONLY that pane's single viewport position (#439): the current
 *   implementation steps it by one entry, which is an internal unit rather
 *   than a public rows-per-notch promise. The scroll never activates a row,
 *   moves the highlight, changes focus or visibility, or touches Main's
 *   content owner, and the keep-the-highlight visible rule re-engages whenever
 *   anything other than that deliberate scroll changed the drawn layout (a
 *   different highlighted entry, a changed roster projection, a different pane
 *   size or available list height, or a different rendered height for the
 *   highlighted card).
 * - `d` and Delete stop/remove the highlighted session row: an exited row
 *   removes immediately; a settled
 *   error row without a live process requests the same deliberate removal
 *   (the manager stays authoritative and may still refuse); a live owned
 *   process stops only after explicit confirmation unless complete idleness
 *   is positively observed (unknown is never idle); a row with no owned
 *   process and no confirmed exit is refused with a bounded notice.
 *   The stop confirmation freezes the target id and never retargets a later
 *   highlighted row; the quit host confirmation stays separate.
 * - `n` displays no session: it detaches only this sidebar's own content/input
 *   view (issue 474). Every session keeps running, the roster and its entries,
 *   saved conversations, and the host itself are untouched, and a later Enter on
 *   a row displays that session again; only the remembered active entry is
 *   dropped, so a later roster restore cannot silently re-adopt a session the
 *   operator deliberately stopped displaying. It is never Close, Quit, a removal,
 *   or a stop, and while detached the local surface contributes no size to any
 *   session.
 * - Roster/form/error text is sanitized (C0/C1/DEL and ANSI/OSC/APC
 *   sequences stripped) and bounded before it can appear in a rendered line.
 *   Generated hint text wraps across reserved footer rows instead of being
 *   ellipsized; geometry that cannot show the hints plus a usable pane falls
 *   back to a truthful too-small message.
 *   Only fixed generated SGR (bold 1, inverse 7/27, explicit 0 resets at row
 *   boundaries) is ever emitted; untrusted ESC/OSC-52/title/window commands
 *   can never reach the composed frame. Real pi-tui key matching
 *   (legacy, modifyOtherKeys, and Kitty CSI-u packets) plus the native Editor
 *   adapter provide field editing, grapheme-safe caret movement, and bounded
 *   single-line input.
 * - Editable fields use the native Editor adapter; roster and surrounding form
 *   labels remain plain text + generated SGR. Every labeled field places its
 *   label beside the Editor's first editable body row — a structural anchor that
 *   never follows the caret across wrapped values — and never beside a rule.
 *   The value column, cursor geometry, clipping, and tiny-pane refusal are
 *   untouched. New/Edit, Host shortcuts, and the Network listen/Add-destination
 *   editors share that one layout seam.
 *
 * Network sidebar (issue #482, pure frontend): every peer fact arrives as a
 * `PeerUiSnapshot` DTO from the parent-owned coordinator. This module performs
 * no network/process/filesystem/trust work; it only renders attached metadata
 * and emits `PeerUiCommand` DTOs for the coordinator to perform. The network
 * menu, incoming-consent alert, and remote roster rows appear ONLY while a
 * peer snapshot is attached, so isolated legacy `Sidebar` callers never grow
 * unsolicited entries. Attaching or updating a snapshot never changes
 * visibility, focus, the highlighted entry, or the observed active Main owner,
 * and an incoming request never opens a pane by itself.
 *
 * Incoming consent is the one deliberately fenced confirmation: the dialog
 * latches its immutable identity (opaque consent id, kind, label, key
 * fingerprint, endpoint), never retargets a newer request in place, and only
 * authorizes a decision after Main reports the ACTUAL writer receipt for the
 * exact current frame through `settlePeerConsentRender`. A render, capture,
 * too-small frame, superseded frame, or snapshot arrival alone never enables
 * Approve or Deny; changing the selected decision or the pane geometry
 * invalidates that proof until the new exact frame is written.
 *
 * Remote roster rows are separate typed entries in both surfaces, never
 * fabricated `SidebarItem`s: no invented agent dir, busy flag, input surface,
 * or exit code. The Network pane keeps its metadata-only notice, and the LEFT
 * roster projects the SAME attached `PeerUiSnapshot` host rosters into typed
 * `remote` cards whose ordinary activation emits exactly one
 * `select-remote` DTO (host id, exact observed owner run or null, and owner row
 * id). No local select/resume/create/stop/remove/rename/quit/consent action can
 * be reached from a remote card, even when an opaque remote id collides with a
 * local one, and the native content owner is never changed by this module.
 * Their workspace path is exact display-only owner data (sanitized, never
 * resolved or otherwise used), and a stale observation is marked as stale
 * rather than refreshed, reconnected, or guessed.
 *
 * Remote name editing (issue #512, pure frontend) extends the SAME Edit seam:
 * `E` on a completely drawn remote card whose owner currently reports rename
 * support, whose roster observation is current, and whose native conversation
 * tuple was observed emits exactly one `edit-remote` DTO naming the exact owner
 * target plus that native tuple — never a local `edit`/`rename`, even when an
 * opaque remote row id collides with a local item id. Main then opens the one
 * existing editor through `openRemoteEdit`; it shows the frozen current name as
 * a reference row and keeps the separate EMPTY replacement field, exactly as
 * local Edit does. There is no second editor, no second pending-request slot,
 * and no second copy of a remote name: the owner's roster metadata is the only
 * source of an updated name, and this module never patches one. A remote
 * submission requires the writer's own receipt for the exact drawn Edit frame
 * (`captureEditFormPresentation`/`settleEditFormRender`/`isEditFormRenderCurrent`
 * /`invalidateEditFormPresentation`) and stays fenced by `renameOnPeerStillCurrent`
 * on the frozen target, native tuple, and draft. Unknown, unsupported, stale,
 * disconnected, or native-unobserved peers show a truthful no-request notice and
 * never fall back to a local rename, a reconnect, or another row. Cancel returns
 * to the visible roster with the existing Escape fence and emits nothing.
 *
 * The Saved picker can also browse ONE selected owner host's Saved history.
 * It always opens on Local with a blank query; its Host line appears only while
 * an attached snapshot describes a connected Saved-capable destination, and an
 * ACTUAL Host change clears the query and every result. A remote choice shows
 * the owner's exact rows (id, saved file path, caption, workspace) through the
 * same row/details/confirmation formatter as a local row, reached through
 * bounded windows (at most three retained) over the owner's FULL result with
 * absolute wrap navigation; uncached indexes are non-actionable loading
 * placeholders. Remote rows and actions are a closed, separate family of
 * intents (`saved-remote-*`) naming only opaque owner catalog/result/entry
 * handles and the exact owner run; Resume and Delete-prepare require the
 * actual-written picker frame (`settleSavedPickerRender`) and Delete the
 * written confirmation. Delete hints and acceptance follow the OWNER's live
 * delete exposure only. This module still performs no IO: Main transports.
 *
 * Settings -> Review settings (issue #653) is a configuration vessel only: the
 * pane renders the screens of the ONE shared persisted settings transaction
 * that Main's `reviewSettings` port runs, through this module's own in-pane
 * custom-screen host, the pinned pi-tui menu host, and the shared text field.
 * The pane keeps only ephemeral screen/field/notice state; it performs no
 * config IO and holds no settings value. Leaving the pane by any route (root
 * Cancel/Escape, the toggle, hiding, another pane, or Main's shutdown seam)
 * settles every outstanding screen and edit as a cancel, and a screen acts only
 * after a complete render drew it.
 *
 * `renderPeerAlert` is the one extra notification surface, for a host-owned
 * alert band that the compositor places when the normal sidebar cannot show a
 * pending request (hidden pane, or narrow layout while Main has focus). It is
 * bounded, never renders confirmation controls, mints no consent frame token,
 * and changes no focus or ownership; the settled consent-frame API above is
 * unchanged.
 *
 * Stable DTO/API surface for future root-host phases: `SidebarItem`,
 * `SidebarAction`, `SidebarControllerOptions`, `SidebarMainOwnerKey`, and
 * `SidebarController` with the getters/setters documented below. Internal
 * shapes may evolve.
 */

import {
  CURSOR_MARKER,
  decodeKittyPrintable,
  getKeybindings,
  isKeyRelease,
  isKeyRepeat,
  Input,
  type AutocompleteProvider,
  type KeyId,
  matchesKey,
  parseKey,
  sliceByColumn,
  truncateToWidth,
  TUI_KEYBINDINGS,
  visibleWidth,
} from "pi-session-host-tui";
import { resolve } from "node:path";
import {
	createSessionHostTextField,
	resolveSessionHostFieldBindings,
	type SessionHostFieldOptions,
	type SessionHostFieldRejection,
	type SessionHostFieldRender,
	type SessionHostFieldSubmission,
	type SessionHostTextField,
} from "./field-editor";
import { isValidNativeSessionId, isValidRenameName, type SessionHostNativeSession } from "./protocol";
import {
  CLONE_BRANCH_MAX_BYTES,
  CLONE_URL_MAX_BYTES,
  parseWorkspaceCreation,
  type WorkspaceClone,
  type WorkspaceCreation,
} from "./workspace-creation";
import {
  completeNativeMouseEvent,
  hostCaretEvent,
  hostListPointerEvent,
  nativeMouseHandled,
  routeNativeTextFieldMouse,
  translateTextFieldMouse,
  type NativeTextFieldRegion,
  type TextFieldMouseEvent,
  type TextFieldMouseResult,
} from "../text-field-mouse";
import {
  isNativeCategoryUnsupported,
  observedForegroundAtRest,
  readNativeStatusSupport,
  NATIVE_STATUS_NOT_APPLICABLE_TEXT,
  type NativeStatusSupportMap,
} from "./native-status";
import {
  nativeCallbackDeliveryCardValue,
  readNativeCallbackDelivery,
  type NativeCallbackDeliveryState,
} from "./native-callback-delivery-state";
import {
  isNativeCliBackend,
  isNativeCliTargetId,
  isNativeDisplayName,
  isSessionBackend,
  MAX_NATIVE_DISPLAY_NAME_CHARS,
  PI_SESSION_NAME_UNAVAILABLE_LABEL,
  PI_SESSION_STARTING_LABEL,
  projectNativeCliNewSessionTargets,
  sessionBackendDisplayLabel,
  type NativeCliBackend,
  type SessionBackend,
} from "./session-backend";
import { MAX_PEER_DESTINATIONS } from "./peer-destination-id";
import { filterBySavedSearch } from "./saved-search";
import { NO_MESSAGES_CAPTION } from "./saved-sessions";
import {
  asHostKeyId,
  assertHostShortcutsDistinct,
  DEFAULT_HOST_SHORTCUTS,
  normalizeHostShortcutBindings,
  normalizeHostShortcutKey,
  type HostShortcutBindings,
} from "./host-shortcuts";
import type { LoggingSettings } from "./application-settings";
import {
  terminalDiagnosticsFailurePhrase,
  type TerminalDiagnosticsWarningView,
} from "./terminal-diagnostics";
import {
  PEER_UI_STORAGE_OBJECT_NAMES,
  PEER_UI_STORAGE_OBJECTS,
  PEER_UI_STORAGE_REASONS,
  describePeerUiStorage,
  type PeerConsentPresentation,
  type PeerSavedUiAction,
  type PeerStorageRepairPresentation,
  type PeerUiAction,
  type PeerUiConsent,
  type PeerUiHost,
  type PeerUiHostNativeCli,
  type PeerUiHostSaved,
  type PeerUiSettings,
  type PeerUiSnapshot,
  type PeerUiStorage,
  type PeerUiStorageObject,
  type PeerUiStorageProblem,
  type PeerUiStorageReason,
  type PeerUiStorageRepair,
  type PeerUiStorageTarget,
  type PeerUiTrustedPeer,
} from "./peer-ui-protocol";
import { isOwnerSavedWindowFacts, type OwnerSavedWindowFacts } from "./network/peer-saved";
import { isSavedRowRecovery, type SavedRowRecovery } from "./network/peer-recover";
import { isNativeNameSelection, isOwnerCodexRenameRowStillCurrent } from "./network/peer-rename";
import { LoggingPane, type DisplayedLoggingPane } from "./sidebar-logging-pane";
import { ThemePane, type DisplayedThemePane } from "./sidebar-theme-pane";
import {
  blankLines,
  labeledFieldRows,
  matchesShiftTab,
  sameSettingsPaneRow,
  validHitGeometry,
  wrapHintLines,
  wrapRow,
  type DisplayedSettingsRow,
  type SettingsPaneRow,
} from "./sidebar-pane-support";
import {
  sidebarScrollbarGeometry,
  sidebarScrollbarOffsetAt,
  type SidebarScrollbarGeometry,
} from "./sidebar-scrollbar";
import { ShortcutPane } from "./sidebar-shortcut-pane";
import {
  DEFAULT_SIDEBAR_THEME,
  SIDEBAR_THEME_SGR_CODES,
  parseSidebarThemeId,
  sidebarPaletteFor,
  sidebarThemeLabel,
  type SidebarPalette,
  type SidebarThemeId,
  type SidebarThemeRole,
} from "./sidebar-theme";
import {
  confirmReviewSettingsLeave,
  createSidebarMenuTuiHost,
  createSidebarReviewSettingsUi,
  runTargetedReviewSettings,
  type ReviewSettingsRemoteTarget,
  type SidebarMenuKeybindings,
  type SidebarReviewSettingsHost,
  type TargetedReviewSettingsOpen,
} from "./review-settings-ui";
import {
  createMenuActionFence,
  createMenuListPointer,
  createMenuListViewport,
  menuRenderTheme,
  resolveMenuActionMatcher,
  type MenuCustomFactory,
  type MenuTheme,
} from "../settings/menu";
import type { SettingTextEditRequest } from "../settings/text-input";
import type { UiContext } from "../settings/ui";
import type { NativeCodexNameEdit, NativeCodexNameEditResult } from "./native-codex-name-edit";
import { parseHostObservation, type HostObservation } from "./host-observation";
import { hostResourceDisplayRows } from "./host-resources-view";
import { countCodePoints, sanitizeBounded, sanitizeCellText } from "./sidebar-text";

/** One roster row: a top-level snapshot of one host-owned instance. */
export interface SidebarItem {
  readonly id: string;
  readonly label: string;
  readonly workspace: string;
  readonly agentDir: string;
  readonly lifecycle: "starting" | "alive" | "exited" | "error";
  /** True only while the host still owns the instance's native process handle. */
  readonly hasLiveProcess?: boolean;
  /**
   * True only for a remembered conversation that owns no process and cannot be
   * restarted (its row is a bounded placeholder, not a session). Such an entry
   * is never activatable: Enter must not change focus or input ownership.
   */
  readonly unavailable?: boolean;
  /**
   * Which provider backend this row belongs to (issue #277). Absence means the
   * review-gate-managed Pi child, exactly as for every row drawn before native
   * CLI hosting; a value outside the closed backend set is dropped, never
   * guessed. This is display identity ONLY: a native row never reports a Pi
   * native conversation, and its agent/input/activity telemetry stays unknown.
   */
  readonly backend?: SessionBackend;
  /**
   * #912, #922: present (only ever `true`) exactly when Main itself marked this
   * row, of any backend, as one whose exact saved conversation it can reopen in
   * the same slot: a restore that settled unavailable, or a session that stopped.
   * Main is the sole authority for that fact; the sidebar never infers it from a
   * label, an activity phrase, a lifecycle, or its own failure notice. A value
   * other than `true` is dropped, and an unflagged row keeps its own behavior.
   */
  readonly retryNativeRestore?: true;
  /**
   * #953: present (only ever `true`) exactly when Main is holding this row as
   * the ONE automatic Claude restoration that is waiting for Claude to close the
   * exact conversation it still reports open. It is a PRESENTATION fact only:
   * the row stays the same managed row with the same launch owner, it is never
   * `unavailable`, never an error, and never a claim that the old process is
   * gone or that this host owns or runs anything. Main is the sole authority;
   * the sidebar never infers waiting from a label, an activity phrase, or a
   * lifecycle, and a value other than `true` is dropped.
   */
  readonly restoreWaiting?: true;
  /** true/false when observed; null means unknown (never rendered as false). */
  readonly busy: boolean | null;
  readonly pendingInput: boolean | null;
  readonly inputSurface: boolean;
  /** Generic top-level activity lines; at most 2 are rendered, sanitized. */
  readonly activity: readonly string[];
	/** Last validated canonical native conversation identity and display name. */
	readonly nativeSession?: SessionHostNativeSession | null;
  readonly exitCode?: number;
  /**
   * Observed OWNERSHIP count of unsettled background task work from
   * protocol/backend telemetry: active/queued logical work plus every retained
   * cleanup/recovery anchor. Only a nonnegative safe integer is accepted;
   * anything else (including absence) is stored and rendered as unknown, never
   * inferred as zero. This conservative channel gates stop/remove confirmation;
   * it is never used for the displayed activity number.
   */
  readonly backgroundTasks?: number | null;
  /** Observed ownership count of background shell jobs not yet confirmed settled. */
  readonly backgroundShells?: number | null;
  /**
   * Observed ACTIVITY-INTENT count of admitted/running background task work.
   * Same honesty rules as backgroundTasks: anything but a nonnegative safe
   * integer is unknown, never zero. This is the number the card displays and
   * the state behind the running/idle line; an absent value is unknown, never
   * a fallback to the ownership count.
   */
  readonly activeTasks?: number | null;
  /** Observed activity-intent count of starting/running background shells. */
  readonly activeShells?: number | null;
  /**
   * The row's own declared per-category applicability (native status slice). Absence
   * means no declaration, which is the unchanged legacy path: every unreported
   * category renders `unknown`, exactly as before this field existed, and only a
   * Pi row's observer could ever be silent in this way today. A POSITIVE
   * `unsupported` category renders not-applicable instead, and is never read as 0,
   * `false`, or idle anywhere — least of all by the stop/idle gate, which keeps
   * reading the conservative ownership pair above.
   */
  readonly statusSupport?: NativeStatusSupportMap;
  /**
   * #822: present only while the row's managed-subtask callback channel is
   * degraded or paused. The card shows it as one extra line under the background counts.
   */
  readonly callbackDelivery?: NativeCallbackDeliveryState;
}

/**
 * One remote roster row exactly as the coordinator projected it. This is the
 * SAME display DTO the Network pane renders, never a private owner view.
 */
export type SidebarRemoteRosterRow = NonNullable<PeerUiHost["roster"]["rows"]>[number];

/**
 * Structured identity and display facts of one remote card projected into the
 * LEFT roster. It is derived from the attached `PeerUiSnapshot` during entry
 * rebuild and is not another manager, authority, or cache: `hostId` and the
 * row are DTO values, `hostLabel` is the owner's sanitized friendly label, and
 * `hostRunId` is the exact opaque owner run the coordinator reported for this
 * host's projection — or `null` when an older DTO/fake carries none. Nothing
 * here is normalized, defaulted, or guessed.
 */
export interface SidebarRemoteEntry {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly hostRunId: string | null;
  readonly rosterState: "current" | "stale";
  readonly row: SidebarRemoteRosterRow;
  /**
   * Display label of the machine this logical host is reached through (#788),
   * copied from `PeerUiHost.relayLabel`. Absent means a direct host. Display
   * only: never identity, a route choice, or authority.
   */
  readonly relayLabel?: string;
  /**
   * Copied from `PeerUiHost.roster.backendReported`, only when `false`: a row
   * without a `backend` then has an unknown harness instead of being Pi. Display
   * only: never identity or authority.
   */
  readonly backendReported?: boolean;
}

/**
 * Structured identity of the conversation Main is ACTUALLY displaying. It is
 * deliberately independent of the left-roster highlight: Main marks the real
 * content owner here, and a remote owner can never be mistaken for a local
 * item id (or vice versa). `hostRunId` is the exact observed owner run or
 * `null` when no run was observed.
 */
export type SidebarMainOwnerKey =
  | { readonly kind: "local"; readonly id: string }
  | {
      readonly kind: "remote";
      readonly hostId: string;
      readonly hostRunId: string | null;
      readonly rowId: string;
    };

/** The exact local or negotiated remote host whose observation is displayed. */
export type SidebarHostResourcesTarget =
  | { readonly kind: "local" }
  | {
      readonly kind: "remote";
      readonly hostId: string;
      readonly hostRunId: string | null;
      readonly fingerprint: string | null;
    };

interface HostResourcesView {
  target: SidebarHostResourcesTarget;
  label: string;
  requestId: number;
  status: "loading" | "ready" | "error";
  observation?: HostObservation | null;
  error?: string;
  scroll: number;
  retired?: boolean;
}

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

/** Actions the sidebar asks the backend to perform. */
export type SidebarAction =
  | { readonly type: "forward"; readonly data: string }
  | { readonly type: "select"; readonly id: string }
  /**
   * Ordinary Enter/normal left press on one projected remote roster card.
   * `hostRunId` is the exact opaque owner run observed when that card was
   * projected, or `null` when the DTO carried none. It is a display-selection
   * intent for Main only: never a local select, resume, create, stop, remove,
   * rename, quit, consent, connect, or trust change.
   */
  | {
      readonly type: "select-remote";
      readonly hostId: string;
      readonly hostRunId: string | null;
      readonly rowId: string;
    }
  /**
   * One COMMITTED left-roster session reorder: the exact runtime identity of the
   * moved card, the exact runtime identity of the destination card, and which
   * side of that destination the moved card lands on. It is the only order
   * action this module can emit, it is emitted exactly once per deliberate
   * commit, and it names no select, activation, stop, removal, creation, quit,
   * or lifecycle intent — the displayed Main owner, work/live status, and every
   * session's ownership are untouched by a reorder.
   *
   * Identities are runtime keys (local item id, or owner host + exact owner run +
   * owner row), never roster slots: the sidebar keeps no order store of its own,
   * never re-derives a target from a row index, and Main owns revalidation,
   * mapping to its canonical roster, and persistence.
   */
  | {
      readonly type: "reorder-session";
      readonly source: SidebarMainOwnerKey;
      readonly target: SidebarMainOwnerKey;
      readonly placement: "before" | "after";
    }
  | { readonly type: "remove"; readonly id: string }
  /**
   * Ordinary `d`/Delete on the remote card the left roster actually drew as its
   * complete highlight. It names the owner's frozen run and row and nothing
   * else: it is not a local stop/removal, not a confirmation, and not authority.
   * Main independently proves that this exact row is the written highlight
   * before it asks the owner anything.
   */
  | {
      readonly type: "remote-close-request";
      readonly hostId: string;
      readonly hostRunId: string | null;
      readonly rowId: string;
    }
  /**
   * One deliberate confirmation of the frozen remote-close target, emitted
   * while that exact dialog frame is still current and written. `generation`
   * and `renderToken` are the frozen intent; Main's own synchronous recheck and
   * one-shot consumption decide whether anything is sent.
   */
  | {
      readonly type: "remote-close-confirmed";
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly generation: number;
      readonly renderToken: number;
    }
  /**
   * Ordinary `E` on one remote card the last roster render drew whole, only
   * while its owner currently reports rename support, the roster observation is
   * current, and the row's native conversation tuple was observed. It names the
   * exact owner target plus that native tuple and nothing else: it is never a
   * local `edit`, never carries a local item id, and grants no authority. Main
   * independently proves the written highlight before it opens the editor.
   */
  | {
      readonly type: "edit-remote";
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly nativeSessionId: string;
      readonly nativeSessionEpoch: number;
    }
  | { readonly type: "resume-row"; readonly requestId: number; readonly id: string }
  | { readonly type: "resume-row-cancel"; readonly requestId: number }
  /**
   * #912, #922: one deliberate Resume or Retry of the EXACT saved conversation
   * Main itself flagged with `retryNativeRestore` after its row settled
   * unavailable or stopped. It names only that row's id and this request id: it is never a
   * `select`, never a Pi exited-row `resume-row`, never a create, stop, remove,
   * or quit, and it asks for no focus or activation change. Main owns admission,
   * the fresh exact-conversation proof, and whatever happens to the placeholder —
   * the sidebar removes no row, changes no selection, and keeps the row
   * highlighted while the request is outstanding.
   */
  | { readonly type: "retry-native-row"; readonly requestId: number; readonly id: string }
  /**
   * Retire one outstanding `retry-native-row` intent (navigation, hide, another
   * activation, a vanished row, or shutdown). It is the retry family's OWN cancel
   * so Main aborts exactly that request and can never mistake it for an exited-row
   * `resume-row-cancel`: it cancels no launch, stops nothing, and removes no row.
   */
  | { readonly type: "retry-native-row-cancel"; readonly requestId: number }
  /**
   * #922: one deliberate Resume or Retry of a paired host's row that its owner
   * says it can reopen. The owner performs it in that row's own slot; this side
   * types nothing into any provider pane and changes no selection until it settles.
   */
  | {
      readonly type: "recover-remote";
      readonly requestId: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
    }
  /**
   * Stop an owned live session and remove its row. confirmed:false is a
   * known-idle request the parent revalidates with fresh idle state;
   * confirmed:true followed a deliberate confirmation of the frozen target.
   */
  | { readonly type: "stop-remove"; readonly id: string; readonly confirmed: boolean }
  /** Detach only this sidebar's own content/input view (#474); never a stop, removal, or Quit. */
  | { readonly type: "detach-view" }
  | { readonly type: "edit"; readonly id: string; readonly nativeSession: SessionHostNativeSession }
  | { readonly type: "edit-owned-codex"; readonly id: string }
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
  | { readonly type: "saved-open"; readonly requestId: number; readonly file: string; readonly sessionId: string }
  /**
   * One deliberate LOCAL New submission. `backend` and `nativeCliTarget` are
   * present only when the operator actually chose a native provider in the New
   * form's Provider line; an ordinary Pi submission keeps the exact existing
   * `{ requestId, workspace }` shape, and absence means Pi. The target is the
   * unchanged selected target id, never a command, path, or argument.
   *
   * Creation requires the exact written Workspace choice and its frame token.
   */
  | {
      readonly type: "create";
      readonly requestId: number;
      readonly workspace: string;
      readonly backend?: NativeCliBackend;
      readonly nativeCliTarget?: string;
      readonly createWorkspace?: true | WorkspaceClone;
      readonly formGeneration?: number;
      readonly renderToken?: number;
    }
  /**
   * One deliberate REMOTE New submission: exactly the destination host, the
   * exact owner run this form's Host line named, the canonical workspace text
   * the form held, and the frozen id of the New-form frame the writer actually
   * wrote. It is never a local `create`, never a connect, and Main never
   * re-derives any field of it from a later roster index, label, or selection.
   */
  | {
      readonly type: "create-on-peer";
      readonly requestId: number;
      readonly formGeneration: number;
      readonly renderToken: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly workspace: string;
      readonly createWorkspace?: true | WorkspaceClone;
    }
  /**
   * One deliberate REMOTE New submission of a NATIVE session on the explicitly
   * selected owner: exactly the destination host, the exact owner run this form's
   * Host line named, the canonical workspace text the form held (forwarded
   * verbatim — the owner resolves it against its OWN home and cwd), and the exact
   * OWNER-ADVERTISED backend and target id the Provider line drew. It is never a
   * local `create`, never a Pi create, and never a requester-side configured
   * target id reinterpreted as the owner's same-named one. `createWorkspace` has
   * the same creation intent as on `create-on-peer`.
   */
  | {
      readonly type: "create-native-on-peer";
      readonly requestId: number;
      readonly formGeneration: number;
      readonly renderToken: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly workspace: string;
      readonly backend: NativeCliBackend;
      readonly targetId: string;
      readonly createWorkspace?: true | WorkspaceClone;
    }
  | {
      readonly type: "rename";
      readonly requestId: number;
      readonly id: string;
      readonly expectedSessionId: string;
      readonly expectedSessionEpoch: number;
      readonly name: string;
    }
  // Main takes the admission from this exact pending form, not from an action DTO.
  | { readonly type: "rename-owned-codex"; readonly requestId: number; readonly name: string }
  /**
   * One deliberate REMOTE rename of the OWNER's Pi CONVERSATION name. It names
   * exactly the frozen owner target and native tuple this Edit form opened on, the
   * operator's complete replacement name, and the frozen id of the Edit frame
   * the writer actually wrote. It is never a local `rename`, never a local item
   * id, and Main never re-derives any of it from a later roster index or label.
   */
  | {
      readonly type: "rename-remote";
      readonly requestId: number;
      readonly formGeneration: number;
      readonly renderToken: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly nativeSessionId: string;
      readonly nativeSessionEpoch: number;
      readonly name: string;
    }
  /**
   * One deliberate `E` on a remote card whose owner row is a NATIVE CLI row. It
   * names the drawn exact owner target and that row's OBSERVED backend, and
   * deliberately NO native conversation tuple: a native row has none, so this
   * intent can never be answered by a Pi conversation rename. Main independently
   * proves the written highlight, and the owner revalidates its own row.
   */
  | {
      readonly type: "edit-remote-native";
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly backend: NativeCliBackend;
      /** Present only for a proved, rename-capable Codex selection. */
      readonly nativeNameSelection?: string;
    }
  /** Rename the exact provider selection pinned by the written Codex Edit form. */
  | {
      readonly type: "rename-codex-remote";
      readonly requestId: number;
      readonly formGeneration: number;
      readonly renderToken: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly backend: "codex";
      readonly nativeNameSelection: string;
      readonly name: string;
    }
  | { readonly type: "quit" }
  /**
   * Clear the host-owned terminal diagnostics warning the user actually saw
   * (#428): warning events up to `throughCount`, and a persistence failure only
   * when it was displayed. Never deletes, rotates, or resets the log.
   */
  | { readonly type: "terminal-diagnostics-clear"; readonly throughCount: number; readonly failureShown: boolean }
  | {
      readonly type: "host-shortcuts-save";
      readonly requestId: number;
      readonly bindings: HostShortcutBindings;
    }
  /** Ask Main to persist these validated defaults; environment overrides are never included. */
  | { readonly type: "logging-save"; readonly requestId: number; readonly logging: LoggingSettings }
  /**
   * One deliberate appearance choice (#613). It asks Main to persist the
   * selection in the host's OWN per-native-agent settings file; the sidebar
   * performs no filesystem, config, or Pi work, and the chosen palette is only
   * applied live after Main reports a successful save. It is never a request to
   * read, write, or follow Pi's own theme or configuration.
   */
  | {
      readonly type: "theme-save";
      readonly requestId: number;
      readonly theme: SidebarThemeId;
    }
  | { readonly type: "visibility"; readonly visible: boolean }
  /** Open/Refresh one host resources observation; Main owns the actual sample. */
  | {
      readonly type: "host-resources-refresh";
      readonly requestId: number;
      readonly target: SidebarHostResourcesTarget;
    }
  /** Retire the request belonging to one dismissed resources pane. */
  | { readonly type: "host-resources-dismiss"; readonly requestId: number }
  /**
   * Ask Main for one FRESH native launch observation for the open New form's
   * current Host choice (only with {@link SidebarControllerOptions.freshNativeTargets}).
   * Emitted when a New form opens and on every ACTUAL Host change; absent
   * `hostId` means this host (Local). It is a read-only refresh request: it
   * selects, submits, connects, and focuses nothing, and Main answers only
   * through {@link SidebarController.settleNewFormNativeRefresh} with the same id.
   */
  | { readonly type: "new-form-native-refresh"; readonly refreshId: number; readonly hostId?: string }
  /**
   * Network sidebar actions are exactly the parent-owned `PeerUiAction` DTOs.
   * Consent decisions travel only as `peer-consent` with the written
   * `renderToken`; Main independently rechecks them, and this module never
   * performs the network or trust work itself.
   */
  | PeerUiAction
  /**
   * Remote Saved picker intents for the selected owner host. They are a closed,
   * separate family: no remote row or action ever becomes a local `saved-open`,
   * `saved-delete*`, `saved-search`, or `saved-list`, even when its id, file, or
   * caption equals a local one.
   */
  | PeerSavedUiAction;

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
 * One selectable native provider target the New form's Provider line can offer
 * (issue #277). Main derived it from the operator's already-normalized
 * review-gate configuration; the sidebar displays `label` and echoes `id` plus
 * `backend` back on a deliberate submission and never resolves, launches, or
 * reinterprets anything. `label` is a provider/target NAME only — never a
 * command, path, argument, or environment value.
 */
export interface SidebarNativeCliTarget {
  readonly id: string;
  readonly backend: NativeCliBackend;
  readonly label: string;
}

/**
 * Main's answer to one `new-form-native-refresh` request.
 *
 * - `local`: this host's freshly probed native targets (Local Host choice only).
 * - `remote`: the destination completed a fresh owner observation of `hostRunId`;
 *   the choices are then read from its CURRENT probed projection.
 * - `unavailable`: no fresh observation exists (a busy, failed, unsupported, or
 *   legacy owner, or no probe). No native choice is offered; nothing falls back.
 */
export type SidebarNativeRefreshResult =
  | { readonly kind: "local"; readonly targets: readonly SidebarNativeCliTarget[] }
  | { readonly kind: "remote"; readonly hostRunId: string }
  | { readonly kind: "unavailable" };

export interface SidebarControllerOptions {
  /** Canonical native KeyId or a bounded known alternative (e.g. "f8"). */
  readonly toggleKey?: string;
  /** Effective roster-only return chord (defaults to Alt+Right). */
  readonly returnToMainKey?: string;
  /** Stored editor values; distinct from an active legacy toggle override. */
  readonly configuredShortcuts?: HostShortcutBindings;
  readonly legacyToggleOverride?: boolean;
  /** Saved logging defaults. Settings offers its Logging editor only when supplied. */
  readonly logging?: LoggingSettings;
  /** Environment values in effect over the saved defaults: shown, never saved. */
  readonly loggingOverrides?: Partial<LoggingSettings>;
  /** Main disables persistence UI only when no canonical native agent dir exists. */
  readonly settingsAvailable?: boolean;
  /** Main's local observation source, independent of optional persisted settings. */
  readonly hostResourcesAvailable?: boolean;
  /**
   * The host's current appearance choice, already resolved by Main from the
   * host's own settings file (defaults to Dark; an unreadable file keeps the
   * default and reports it through `themeNotice`).
   */
  readonly theme?: SidebarThemeId;
  /** One bounded notice explaining why the stored appearance could not be read. */
  readonly themeNotice?: string;
  /** Suggested editable workspace path pre-filled in the New session form. */
  readonly initialWorkspace?: string;
  /** Host-startup cwd used by the native path completer for relative input. */
  readonly workspaceBasePath?: string;
  /**
   * The native provider targets this host can actually offer in the New form's
   * Provider line. Absence or an empty list draws NO Provider line at all: the
   * New form keeps its exact pre-native geometry, every submission stays the
   * ordinary Pi create, and a native request therefore cannot be made.
   */
  readonly nativeCliTargets?: readonly SidebarNativeCliTarget[];
  /**
   * Main-owned FRESH native choices (#493). When true, every New form starts with
   * NO native choice: opening it, and every actual Host change, emits one
   * `new-form-native-refresh` action, and native choices appear only after Main
   * settles THAT request for THAT Host choice — this host's freshly probed
   * targets for Local, or a completed owner refresh of the exact observed run for
   * a remote destination whose owner negotiated availability. A legacy
   * (availability-unknown) owner then offers no native choice. Absent/false keeps
   * the supplied static `nativeCliTargets` and the remote catalog as before.
   * Display only: Main and every destination still re-prove each create.
   */
  readonly freshNativeTargets?: boolean;
  /**
   * This host's own managed startup fact for GIT CLONE workspace creation
   * (#857): true only when this host's create/native/prompted lanes were
   * registered to honor `createWorkspace: {clone:{url,branch?}}`. Absent or
   * false (the default) means Local offers no clone choice. Descriptive only:
   * the owner re-proves every request. Main supplies the fact; the sidebar
   * never infers or enables it.
   */
  readonly cloneWorkspaceSupported?: boolean;
  /** Optional Main-owned factory; production supplies current native keybindings and external-editor ownership. */
  readonly createTextField?: (options: SidebarFieldFactoryOptions) => SidebarFieldFactoryResult;
  /** Main supplies native global keybindings and owns the safe Input manager bridge. */
  readonly createSavedQueryInput?: () => SidebarSavedQueryInput;
  /** Redraw hook for asynchronous native completion and Editor invalidation. */
  readonly onInvalidate?: () => void;
  /** Initial visibility (default true: the empty welcome picker shows). */
  readonly initialVisible?: boolean;
  /**
   * Injected clock used ONLY to display and fence the bounded human consent
   * approval window (defaults to the wall clock). Tests and Main may supply a
   * deterministic source; this module performs no IO.
   */
  readonly now?: () => number;
  readonly onAction?: (action: SidebarAction) => void;
  /**
   * Read-only view of Main's ONE canonical presentation roster: the ordered
   * runtime identities it actually holds. The sidebar calls it ONLY while
   * rebuilding entries and uses the returned keys purely as a projection input;
   * it never stores the list, never copies it into a second order store, and
   * never treats it as authority over membership. Entries the callback does not
   * name keep their existing source order after the named ones, identities the
   * callback names that have no card add nothing, and a missing, throwing, or
   * malformed value simply leaves the existing source order alone. Host action
   * and diagnostic rows always stay after every session card.
   */
  readonly getSessionOrder?: () => readonly SidebarMainOwnerKey[];
  /**
   * Main's LOCAL review-settings port (#653). When present, Settings offers a
   * "Review settings" row that renders the ONE shared persisted settings
   * transaction Main opens over this sidebar's own screen host and shared text
   * field. The sidebar keeps only ephemeral screen/field/notice state for one
   * open; it never holds a settings representation of its own.
   */
  readonly reviewSettings?: SidebarReviewSettingsHost;
}

export interface SidebarMousePresentation {
  /**
   * Stable signature of the captured maps' activation targets and
   * pane-relative positions, including the network pane's rows and the consent
   * dialog's decision/geometry targets.
   */
  readonly authorizationKey: string;
  /**
   * The exact remote card this render drew as the complete left-roster
   * highlight, or undefined when the highlight was not a fully drawn remote
   * row (tiny/clipped fallback, another pane, hidden, or a non-remote entry).
   * It is the minimal frozen owner target plus the drawn row/geometry and the
   * condensed local preflight facts of that same drawn row. It grants nothing:
   * Main requires the writer's own written receipt for this exact value before
   * any Close is requested, and the owner host revalidates its own row.
   */
  readonly remoteClose: SidebarRemoteCloseRow | undefined;
  /**
   * The same drawn highlight when it is eligible for a name edit: a completely
   * drawn remote card whose owner is connected and currently reports rename
   * support, whose observation is current with an exact owner run, and whose
   * native conversation tuple was observed. Undefined otherwise. Optional so an
   * older captured presentation stays representable. Like `remoteClose` it
   * grants nothing: Main needs its own written receipt for this exact value.
   */
  readonly remoteEdit?: SidebarRemoteEditRow;
  /**
   * The completely drawn remote highlight eligible for read-only Claude Edit or
   * a negotiated, exact Codex rename. Like `remoteEdit` it grants nothing: Main
   * needs its own written receipt for this exact value.
   */
  readonly remoteNativeEdit?: SidebarRemoteNativeEditRow;
  /** Activates only entries captured by the exact sidebar render this token represents. */
  activateRosterAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Scrolls ONLY the left roster viewport in `direction` (-1 up, +1 down) for a
   * wheel report inside the roster pane this render actually drew (#439). The
   * current implementation steps the viewport by one entry per call; that step
   * unit is internal, not a public rows-per-notch promise. It moves no
   * highlight, focus, visibility, activation target, or Main content owner,
   * and never activates anything: the roster's single viewport position is the
   * only state it changes, and the render pass owns every clamp, so a list that
   * fits, a boundary, or a since-changed/hidden roster leaves the visible rows
   * exactly as they were.
   */
  scrollRosterAt(
    column: number,
    row: number,
    cols: number,
    rows: number,
    direction: SidebarScrollDirection,
  ): boolean;
  /**
   * Begins ONE scrollbar-thumb drag on the lane this render actually painted
   * (#613). True only when the coordinate is the thumb of a track THAT render
   * drew, in the pane geometry it drew, for the projection it drew: a list that
   * fits (the renderer paints no track for it), a tiny/hidden/overlaid/reflowed
   * roster, and a stale map all refuse, and no lane is ever invented from the
   * current state. A painted track whose thumb cannot travel (a one-row track)
   * still begins the hold: the inverse keeps the window on its current offset,
   * so its motion packets are a safe no-op rather than a jump. Nothing is
   * activated and no action is emitted — Main holds the press for the
   * drag — and an open right-hand form, picker, or popup is not cancelled.
   */
  beginScrollbarAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * A press on the bare track (not the thumb): the SAME single viewport jumps so
   * the thumb centres under the pointer, landing on the nearest entry index
   * inside the roster's own whole-card range. It moves no highlight, focus,
   * visibility, activation target, or Main content owner, and this press is not
   * held: its later motion and release change nothing. True when the press
   * landed on the painted track, so Main consumes a gesture the scrollbar owns
   * instead of falling through to row activation.
   */
  jumpScrollbarAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * One motion packet of that held thumb drag. The coordinate may be OUTSIDE the
   * roster pane — the drag follows the pointer wherever it goes and clamps to the
   * ends of the drawn range — so no hit test is performed here: Main's
   * written-frame/geometry fence is what authorizes the packet. True while the
   * drag is live (even if this packet could not move the window); false when the
   * drag is gone or the map stopped describing the drawn roster.
   */
  moveScrollbarAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Ends that drag exactly once. The release moves nothing by itself: the
   * viewport keeps what the last motion packet set, and no activation, highlight,
   * focus, or owner state is involved. True only when a drag was live for this
   * token, so Main can consume a release that belongs to the scrollbar.
   */
  endScrollbarAt(): boolean;
  /** Activates only saved rows captured by the exact sidebar render this token represents. */
  activateSavedAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Activates only a network-menu row the captured render actually drew, using
   * the network pane's ordinary Enter action.
   */
  activatePeerAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Dispatches one press inside the form-slot pane (the wide right pane or the
   * narrow full-content form) to whichever pane that captured render actually
   * drew: the Saved picker or the Network menu. A render never draws both, so
   * exactly one map — if either — can act.
   */
  activateFormRowAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Activates only the Host line the captured render actually drew. On the New
   * form a press on the drawn value opens the searchable Host list; on the Saved
   * picker it cycles that one selection. A press elsewhere on that same drawn row
   * only focuses it. Any other row, geometry, or option list refuses, so an
   * invisible or since-changed control can never act.
   */
  activateFormHostAt(column: number, row: number, cols: number, rows: number): boolean;
  /** One wheel notch over the drawn New-form Host list: moves its highlight one row, never selects. */
  scrollFormHostPickerAt?(
    column: number,
    row: number,
    cols: number,
    rows: number,
    direction: SidebarScrollDirection,
  ): boolean;
  /**
   * Activates only the Provider line the captured New-form render actually drew
   * (issue #277), with the same written-geometry rule as the Host line. Optional
   * so a presentation captured before native provider hosting stays valid; a
   * form that drew no Provider line simply reports no target.
   */
  activateFormProviderAt?(column: number, row: number, cols: number, rows: number): boolean;
  /** The Workspace selector cycles only from its written value on this host. */
  activateFormWorkspaceAt?(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Begins ONE session-card pointer interaction against the roster this render
   * actually drew. True only when the coordinate is a completely drawn session
   * card that still names the same runtime identity: nothing is activated and no
   * action is emitted, so Main holds the press pending for either a click or a
   * drag. A session card of a roster that is still DRAWN beside a right-hand
   * host UI (a form, picker, Network review, or right-pane confirmation) holds
   * the press exactly like a bare roster: the click's existing cancel-then-act
   * route runs on release, and a drag never cancels or touches that UI.
   * False for every other target — a host action/diagnostic row, a blank
   * or clipped row, a too-small pane, a hidden roster, a roster an overlay
   * replaced (no drawn map at this geometry), geometry that is not this
   * render's, or a map whose order/projection is no longer current — where
   * Main keeps its unchanged ordinary activation path.
   */
  beginSessionPointerAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Applies one motion packet of that pending interaction to the same captured
   * maps. Any motion turns the pending press into a DRAG, so no release can
   * later activate the source or destination card; the drag previews one
   * transient move position (never a commit) and scrolls an overflowing list at
   * its edges so offscreen positions stay reachable. Blank space inside the
   * list window previews the END of the session list when the session cards this
   * map drew already include the last session card of the list: the append lands
   * after that card and before the unchanged host action rows. Every row an entry
   * itself occupies (a host action or diagnostic row), and a blank remainder
   * under a clipped non-final card of an overflowing window, are not end
   * positions. True while the interaction is live, false when nothing is pending
   * for this token.
   */
  updateSessionPointerAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Ends that interaction exactly once. A press-and-release with no motion in
   * between runs the ordinary captured activation ONLY when the release is over
   * the same card the press hit and that card is still drawn whole; a drag
   * commits exactly one `reorder-session` action when the release is over the
   * previewed destination card, or over the moved card once a captured redraw
   * has placed it at that previewed drop slot, or — for a previewed end-of-list
   * drop — still inside that same captured end position, and cancels with no
   * action and no activation otherwise. Nothing is replayed: the interaction is
   * retired either way.
   * The return value is true only when THIS release performed its ordinary
   * activation or committed a reorder. A gesture that began here and returns
   * false ended with no action, so Main must not fall back to ordinary
   * activation for a release it already handed to this interaction.
   */
  finishSessionPointerAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * One pointer-edge step for Main's optional stationary-hold scheduling,
   * bound to THIS captured written map. It is safe only when Main calls it on
   * the presentation whose frame the writer actually wrote; a tick never reads
   * the latest render implicitly, so an unwritten frame cannot advance the
   * window. This module starts no timer, interval, or polling of its own.
   * Returns true only when the list actually scrolled and a redraw was
   * requested.
   */
  tickSessionPointerEdge(): boolean;
  /**
   * Begins one Review-settings list press (#723) on the rows the captured,
   * WRITTEN review-settings render drew. The press is delivered to the screen
   * component's own optional list seam in the pinned `SelectList`'s press
   * convention, so the native list highlights exactly the drawn row under the
   * pointer and nothing else.
   *
   * True only when this press is a ROW press Main should hold to completion:
   * the same open, screen, and geometry are still current, the writer's receipt
   * covers exactly that frame with no view change since, no text edit or
   * bracketed paste is in progress, the screen's full disclosure (when it has
   * one) is shown whole, and the coordinate lands inside the list rows that
   * render actually drew. Everywhere else — the query row, a title, a hint, a
   * border, a since-reflowed screen — returns false with nothing changed, so
   * the existing press-time caret route and the form slot's consumed-no-op stay
   * exactly as they were.
   */
  beginReviewPointerAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Applies one motion packet of that held Review-settings press. ANY motion
   * retires the press's activation eligibility, so a pointer that wanders away
   * and returns to the same row can never activate it. True while the press is
   * still live, false once it is gone.
   */
  updateReviewPointerAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * Ends that press exactly once. Only a release over the SAME row, with no
   * motion in between and nothing unrelated changed since the press, completes
   * the native click that activates the row the press highlighted; anything
   * else ends the gesture with no action. The press's own highlight and the
   * list's own recentering are the only permitted changes.
   */
  finishReviewPointerAt(column: number, row: number, cols: number, rows: number): boolean;
  /**
   * One vertical wheel report over the drawn Review-settings list rows (#723).
   * It moves the highlight exactly one row, clamped at both ends, and activates
   * nothing. True when the list consumed it and a redraw is needed.
   */
  scrollReviewSettingsAt(
    column: number,
    row: number,
    cols: number,
    rows: number,
    direction: SidebarScrollDirection,
  ): boolean;
  /**
   * Retires a held Review-settings press without activating anything, for a
   * lifecycle change Main saw (resize, coverage, handoff, teardown).
   */
  cancelReviewPointer(): void;
}

/**
 * One written left-roster highlight of a remote card, captured at render time.
 *
 * This is deliberately NOT the sidebar's activation identity, authorization
 * key, or content key: those embed the native conversation tuple, lifecycle,
 * labels, and stream identity, and a Close needs none of them. It carries only
 * the minimal owner target ({hostId, hostRunId, rowId}), the drawn row/geometry
 * of the complete highlighted card, its display labels, and the condensed local
 * preflight facts of that same drawn row.
 */
export interface SidebarRemoteCloseRow {
  /** Local saved-destination handle of the owner host. */
  readonly hostId: string;
  /** Exact observed owner run, or null when the projection carries none. */
  readonly hostRunId: string | null;
  /** Exact owner row id within that run. */
  readonly rowId: string;
  /** Pane row and complete card height this render actually drew. */
  readonly row: number;
  readonly height: number;
  /** Pane geometry the card was drawn in. */
  readonly cols: number;
  readonly rows: number;
  /** Focus domain of that render; only a roster-owned highlight can act. */
  readonly focus: SidebarFocus;
  /** Drawn lifecycle/process observation of this same row. */
  readonly lifecycle: SidebarItem["lifecycle"];
  readonly hasLiveProcess: boolean;
  /** Existing complete-idle preflight over this same drawn row's facts. */
  readonly idle: boolean;
  /** Bounded display title of the drawn card (UI only, never identity). */
  readonly title: string;
  /** Bounded display friendly label of the owner host (UI only). */
  readonly hostLabel: string;
}

/**
 * One completely drawn remote highlight eligible for a name edit, captured at
 * render time: the minimal owner target, the row's OBSERVED native conversation
 * tuple, and the drawn row/geometry. Nothing here is authority — the owner
 * revalidates its own row and tuple — and no local id is ever present.
 */
export interface SidebarRemoteEditRow {
  readonly hostId: string;
  /** Exact observed owner run; empty/absent runs never produce this record. */
  readonly hostRunId: string;
  readonly rowId: string;
  /** Observed native conversation tuple of that same drawn row. */
  readonly nativeSessionId: string;
  readonly nativeSessionEpoch: number;
  /** Pane row and complete card height this render actually drew. */
  readonly row: number;
  readonly height: number;
  /** Pane geometry the card was drawn in. */
  readonly cols: number;
  readonly rows: number;
  /** Focus domain of that render; only a roster-owned highlight can act. */
  readonly focus: SidebarFocus;
  /** Drawn title of this same row (UI text only, never identity). */
  readonly title: string;
  /** Bounded owner host label (UI text only). */
  readonly hostLabel: string;
}

/**
 * One completely drawn remote native Edit highlight: the owner target, observed
 * backend, Codex selection if applicable, and drawn geometry. It carries no Pi
 * conversation tuple and grants no owner authority.
 */
export interface SidebarRemoteNativeEditRow {
  readonly hostId: string;
  /** Exact observed owner run; empty/absent runs never produce this record. */
  readonly hostRunId: string;
  readonly rowId: string;
  /** Native backend this side OBSERVED on that same drawn row. */
  readonly backend: NativeCliBackend;
  /** Exact opaque selection of that drawn Codex row; absent for Claude. */
  readonly nativeNameSelection?: string;
  /** Pane row and complete card height this render actually drew. */
  readonly row: number;
  readonly height: number;
  /** Pane geometry the card was drawn in. */
  readonly cols: number;
  readonly rows: number;
  /** Focus domain of that render; only a roster-owned highlight can act. */
  readonly focus: SidebarFocus;
  /** Drawn title of this same row (UI text only, never identity). */
  readonly title: string;
  /** Bounded owner host label (UI text only). */
  readonly hostLabel: string;
}

export interface SidebarFieldFactoryOptions {
  /**
   * `plain` is bounded OWNER text: the ordinary workspace field bound (the same
   * 2048 code points the rowless create contract carries) with no local
   * filesystem completion at all. It exists so a remote workspace can be typed
   * as canonical raw text for the OWNER's filesystem without the rename field's
   * tighter name bound and without this machine reading any path.
   *
   * `text` is one generic settings value (#653): the shared field's `text`
   * kind with its own default bound, multi-line when `multiline` is true.
   */
  readonly kind: "name" | "path" | "plain" | "text";
  /** Only for `text`: allow line breaks inside the value. */
  readonly multiline?: boolean;
  /**
   * Which New-form Git clone row a factory-created field belongs to (#857),
   * so a host's factory can size or label each field distinctly. Absent means
   * the form's primary field.
   */
  readonly purpose?: "cloneUrl" | "cloneBranch";
  readonly initialText: string;
  readonly onInvalidate: () => void;
  readonly onSubmit: (submission: SessionHostFieldSubmission) => void;
  readonly onCancel: () => void;
  readonly onReject: (reason: SessionHostFieldRejection) => void;
  /**
   * Called after the field ACCEPTED a changed value (typed, pasted, completed,
   * or an asynchronous external-editor replacement) — never for a rejected
   * replacement or cursor-only movement.
   */
  readonly onChange?: (value: string) => void;
}

export interface SidebarFieldFactoryResult {
  readonly field: SessionHostTextField;
  readonly matchesCancel?: (data: string) => boolean;
  /**
   * Optional matcher for the field's effective submit key. The submission
   * provenance fence consumes the held submit key's repeat/release, so it must
   * follow the native field's configured binding (e.g. `tui.input.submit`),
   * not assume unmodified Enter.
   */
  readonly matchesSubmit?: (data: string) => boolean;
  readonly notice?: string;
  readonly hints?: {
    readonly submit: string;
    readonly cancel: string;
    readonly complete: string;
    readonly clear: string;
    readonly externalEditor: string;
  };
}

export type SidebarFocus = "main" | "sidebar" | "form" | "confirm";

/** One wheel notch: -1 reveals earlier entries, +1 reveals later ones. */
export type SidebarScrollDirection = -1 | 1;

/**
 * The no-completion provider installed on a plain owner-entry field. Text the
 * operator types is canonical input for the OWNER's filesystem, so this side
 * never completes, lists, resolves, or reads any path: this provider has no
 * suggestions and never asks the native Editor for a file branch.
 */
const NO_LOCAL_COMPLETION_PROVIDER: AutocompleteProvider = {
  triggerCharacters: [],
  async getSuggestions(): Promise<null> { return null; },
  applyCompletion(lines: string[], cursorLine: number, cursorCol: number) {
    return { lines, cursorLine, cursorCol };
  },
  shouldTriggerFileCompletion(): boolean { return false; },
};

/** Options for one plain owner-entry workspace field; the kind is fixed. */
export type PlainOwnerWorkspaceFieldOptions =
  Omit<SessionHostFieldOptions, "kind" | "workspaceBasePath" | "maxNameBytes">
  & { readonly workspaceBasePath: string };

/**
 * Build one plain OWNER-entry workspace field: the ordinary workspace text bound
 * (2048 code points, exactly the bound the rowless create contract carries) with
 * no local filesystem completion at all. It is the ordinary path field whose
 * completion provider is replaced for the WHOLE field lifetime, so nothing on
 * this machine is ever read, listed, resolved, or offered as a suggestion. The
 * LOCAL New form's path field and every rename/name field stay untouched.
 */
export function createPlainOwnerWorkspaceField(
  options: PlainOwnerWorkspaceFieldOptions,
): SessionHostTextField {
  const field = createSessionHostTextField({ ...options, kind: "path" });
  // The field re-installs its retained provider on cancel/settle, so replacing
  // that retained provider (not only the Editor's current one) is what keeps
  // this machine's filesystem out of the field for its whole lifetime.
  (field as unknown as { autocompleteProvider?: AutocompleteProvider }).autocompleteProvider =
    NO_LOCAL_COMPLETION_PROVIDER;
  field.editor.setAutocompleteProvider(NO_LOCAL_COMPLETION_PROVIDER);
  return field;
}

/**
 * The complete set of generated SGR sequences this renderer may ever embed
 * in a returned line (always between explicit `\x1b[0m` row boundaries).
 */
export const SIDEBAR_GENERATED_SGR_ALLOWLIST: ReadonlySet<string> = new Set([
  "0",
  "1",
  "7",
  "27",
  "1;7",
  // Every SGR parameter the application-owned appearance palettes can emit
  // (#613): Pi's own built-in Dark/Light foregrounds, converted once at module
  // load. The set stays finite and closed — only the specific generated RGB
  // parameter strings are allowed, never an arbitrary RGB triple.
  ...SIDEBAR_THEME_SGR_CODES,
]);

interface SidebarEntry {
  /** Internal key; real item ids are namespaced with "item:" to stay unique. */
  readonly key: string;
  readonly kind:
    | "item"
    | "remote"
    | "saved"
    | "new"
    | "quit"
    | "settings"
    | "diagnostics";
  readonly item?: SidebarItem;
  /** Structured remote facts; present only for kind "remote". */
  readonly remote?: SidebarRemoteEntry;
  /** Warning snapshot rendered by a `diagnostics` entry (display and clear fence). */
  readonly warning?: TerminalDiagnosticsWarningView;
}

/**
 * Stable composite key for one remote card: owner host id plus owner row id,
 * length-prefixed so two different (host, row) pairs can never share a key even
 * when either value contains separators. The structured `SidebarRemoteEntry`
 * fields remain the authority for what a card names; this key is only map,
 * expansion, and selection identity.
 */
export function remoteRosterEntryKey(hostId: string, rowId: string): string {
  return `${REMOTE_ENTRY_KEY_PREFIX}${hostId.length}:${hostId}:${rowId}`;
}

/** Exact native-session tuple/epoch identity, or null when none was observed. */
function remoteNativeSessionIdentity(row: SidebarRemoteRosterRow): readonly [string, number] | null {
  const native = row.nativeSession;
  return native === null ? null : [native.sessionId, native.epoch];
}

/**
 * True when a captured remote card still names the same owner target: the same
 * host, the same exact (or absent) owner run, the same owner row id, the same
 * lifecycle/process observation, the same confirmed recovery offer, the same
 * native-session tuple/epoch, and the same current-vs-stale observation. Display-only facts (activity, counts,
 * error text) are not target identity.
 */
function sameRemoteEntry(a: SidebarRemoteEntry, b: SidebarRemoteEntry): boolean {
  return a.hostId === b.hostId
    && a.hostRunId === b.hostRunId
    && a.rosterState === b.rosterState
    && a.hostLabel === b.hostLabel
    && a.relayLabel === b.relayLabel
    && a.row.id === b.row.id
    && a.row.lifecycle === b.row.lifecycle
    && a.row.hasLiveProcess === b.row.hasLiveProcess
    && remoteRecoveryOffer(a) === remoteRecoveryOffer(b)
    && JSON.stringify(remoteNativeSessionIdentity(a.row))
      === JSON.stringify(remoteNativeSessionIdentity(b.row));
}

/**
 * #922: the recovery a paired card offers: exactly what its owner confirmed, only
 * on a current observation of one exact run and never on a row with a live process.
 */
function remoteRecoveryOffer(remote: SidebarRemoteEntry): SavedRowRecovery | undefined {
  return remote.rosterState === "current" && remote.hostRunId !== null && remote.row.hasLiveProcess !== true
    && isSavedRowRecovery(remote.row.recovery) ? remote.row.recovery : undefined;
}

function remoteEntryActivationIdentity(entryKey: string, remote: SidebarRemoteEntry): readonly unknown[] {
  return [entryKey, "remote", remote.hostId, remote.hostRunId, remote.rosterState,
    remote.hostLabel, remote.relayLabel ?? null, remote.row.id, remote.row.lifecycle, remote.row.hasLiveProcess,
    remoteRecoveryOffer(remote) ?? null,
    remoteNativeSessionIdentity(remote.row)];
}

// updateItems rebuilds bounded DTO snapshots even when their content is
// unchanged; a skipped frame may keep the prior emitted map active. Compare
// the activation identity and safety state, not display/telemetry metadata.
function sameSidebarEntry(a: SidebarEntry, b: SidebarEntry): boolean {
  if (a.key !== b.key || a.kind !== b.kind) return false;
  if (a.kind === "remote" || b.kind === "remote") {
    return a.remote !== undefined && b.remote !== undefined && sameRemoteEntry(a.remote, b.remote);
  }
  if (a.item === undefined || b.item === undefined) return a.item === b.item;
  return a.item.id === b.item.id
    && a.item.lifecycle === b.item.lifecycle
    && (a.item.unavailable === true) === (b.item.unavailable === true)
    // #912: the dedicated Retry offer changes the drawn card, so what matters is
    // the EFFECTIVE eligibility (flag AND backend AND state), not the raw flag:
    // an offer that appeared or was withdrawn since the drawn frame is a
    // different activation target, never the same one retargeted.
    && offersNativeRowRetry(a.item) === offersNativeRowRetry(b.item)
    && a.item.hasLiveProcess === b.item.hasLiveProcess
    && (a.item.lifecycle !== "exited"
      || (a.item.nativeSession?.sessionId === b.item.nativeSession?.sessionId
        && a.item.nativeSession?.epoch === b.item.nativeSession?.epoch));
}

function sidebarActivationIdentity(entry: SidebarEntry): readonly unknown[] {
  if (entry.kind === "remote" && entry.remote !== undefined) {
    return remoteEntryActivationIdentity(entry.key, entry.remote);
  }
  const item = entry.item;
  return item === undefined
    ? [entry.key, entry.kind]
    : [entry.key, entry.kind, item.id, item.lifecycle, item.unavailable === true,
      offersNativeRowRetry(item),
      item.hasLiveProcess, item.lifecycle === "exited"
        ? [item.nativeSession?.sessionId ?? null, item.nativeSession?.epoch ?? null]
        : null];
}

/**
 * Collision-safe identity of one left-roster session card as a canonical owner
 * key. Every part is length-prefixed, so a local item id, an owner host id, an
 * owner row id, and the exact owner run can never be confused with one another
 * (host `a` + row `bc` and host `ab` + row `c` are different identities, and one
 * local id cannot impersonate a remote pair). A different owner run is a
 * different identity: a reconnected owner's card is the same card only while its
 * run matches exactly, `null` included.
 */
function sessionOrderKey(owner: SidebarMainOwnerKey): string {
  if (owner.kind === "local") return `l${owner.id.length}:${owner.id}`;
  const run = owner.hostRunId ?? "";
  return `r${owner.hostId.length}:${owner.hostId}:${owner.rowId.length}:${owner.rowId}`
    + `${owner.hostRunId === null ? "n" : "r"}${run.length}:${run}`;
}

/** The canonical owner key one session card names; undefined for a non-session row. */
function ownerKeyForSessionEntry(entry: SidebarEntry | undefined): SidebarMainOwnerKey | undefined {
  if (entry === undefined) return undefined;
  if (entry.kind === "item" && entry.item !== undefined) return { kind: "local", id: entry.item.id };
  if (entry.kind === "remote" && entry.remote !== undefined) {
    return {
      kind: "remote",
      hostId: entry.remote.hostId,
      hostRunId: entry.remote.hostRunId,
      rowId: entry.remote.row.id,
    };
  }
  return undefined;
}

/** True only for a left-roster SESSION card (a local row or a projected remote card). */
function isSessionRosterEntry(entry: SidebarEntry | undefined): boolean {
  return entry !== undefined && (entry.kind === "item" || entry.kind === "remote");
}

/**
 * The key of the LAST session card of one roster projection, or undefined when
 * it holds none. Host action, Network, and diagnostic rows never participate:
 * they keep their own relative order after every session card, so the end of
 * the session list is never the end of the drawn list.
 */
function sessionListTailKey(entries: readonly SidebarEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (isSessionRosterEntry(entries[index])) return entries[index].key;
  }
  return undefined;
}

/**
 * Validates one element of Main's read-only order view. Anything malformed is
 * ignored rather than guessed: a missing or wrong-typed part can never be
 * defaulted into an identity that reorders a real card.
 */
function normalizeSessionOrderKey(value: unknown): SidebarMainOwnerKey | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const owner = value as Record<string, unknown>;
  if (owner.kind === "local") {
    return typeof owner.id === "string" && owner.id.length > 0
      ? { kind: "local", id: owner.id }
      : undefined;
  }
  if (owner.kind === "remote") {
    if (typeof owner.hostId !== "string" || owner.hostId.length === 0) return undefined;
    if (typeof owner.rowId !== "string" || owner.rowId.length === 0) return undefined;
    if (owner.hostRunId !== null && typeof owner.hostRunId !== "string") return undefined;
    return {
      kind: "remote",
      hostId: owner.hostId,
      hostRunId: owner.hostRunId as string | null,
      rowId: owner.rowId,
    };
  }
  return undefined;
}

/**
 * One unfinished session move: the moved card, the destination card, and which
 * side of the destination the moved card lands on, plus the runtime identity
 * each side named when the move started. This is the ONLY move state the sidebar
 * keeps — no copy of the roster order, no second store, nothing persisted, and
 * no durable slot authorization. Any session membership or owner-run change
 * retires it; display-only changes (status, label, activity) deliberately do not.
 */
interface SessionMoveState {
  readonly via: "keyboard" | "pointer";
  readonly sourceKey: string;
  readonly sourceOrderKey: string;
  /**
   * Collision-safe signature of every session card's runtime identity when this
   * move started. It is a transient membership/run baseline only: adding,
   * removing, or replacing any session card (including an unrelated owner run)
   * retires the unfinished move so a stale destination is never committed. It
   * is never an order, a copy of Main's roster, or a second store.
   */
  readonly membershipBaseline: string;
  targetKey: string | undefined;
  targetOrderKey: string | undefined;
  placement: "before" | "after" | undefined;
  /**
   * True only for a pointer drop in the blank end position of the session list:
   * the destination is still the last session card and the placement is still
   * `after`, so the committed action is unchanged, and this flag only selects
   * the honest END marker instead of a destination-card marker. It is transient
   * render state: no action, DTO, or stored order carries it.
   */
  endDrop: boolean;
}

/**
 * One in-flight session-card pointer interaction, frozen to the card the press
 * actually hit. Motion turns it into a drag (never a click), and the last
 * pointer row is what the edge-scroll seam uses. It names no action and grants
 * no authority beyond this interaction.
 */
interface SessionPointerState {
  readonly sourceKey: string;
  readonly sourceOrderKey: string;
  /** The same transient membership/run baseline as the move this press may start. */
  readonly membershipBaseline: string;
  dragging: boolean;
  row: number;
}

interface DisplayedRosterRegion {
  readonly row: number;
  readonly height: number;
  readonly entry: SidebarEntry;
}

interface DisplayedSavedRow {
  readonly paneRow: number;
  readonly index: number;
  readonly entry: SidebarSavedRow;
  /**
   * Present ONLY for a row of the selected REMOTE owner: the opaque owner handles
   * that are its sole operation identity. A local row never carries it, and a
   * remote row is never matched to anything by its display id, file, or caption.
   */
  readonly remote?: RemoteSavedRowIdentity;
}

interface DisplayedSavedRows {
  readonly cols: number;
  readonly rows: number;
  readonly entries: readonly DisplayedSavedRow[];
  /** Remote picker frame token of the render that drew these rows (remote only). */
  readonly renderToken?: number;
}

/** Opaque owner identity of one remote Saved row. Never a path or a local id. */
interface RemoteSavedRowIdentity {
  readonly hostId: string;
  readonly hostRunId: string;
  readonly catalogId: string;
  readonly resultId: string;
  readonly entryId: string;
}

/** One cached owner row: its opaque entry handle plus the exact display row. */
interface RemoteSavedRow {
  readonly entryId: string;
  readonly row: SidebarSavedRow;
}

/** One bounded contiguous window of ONE owner result, at its absolute offset. */
interface RemoteSavedWindow {
  readonly offset: number;
  readonly rows: readonly RemoteSavedRow[];
}

/** One read intent this picker emitted and still awaits. */
interface RemoteSavedReadIntent {
  readonly requestId: number;
  readonly kind: "list" | "search" | "window";
  readonly revision: number;
  readonly hostRunId: string;
  readonly catalogId: string | undefined;
  readonly resultId: string | undefined;
  readonly offset: number;
  readonly count: number;
}

/**
 * The selected remote host's picker state. Only the CURRENT owner result is
 * kept, as at most `REMOTE_SAVED_MAX_WINDOWS` bounded windows: nothing
 * accumulates a whole catalog, a history, or another host's rows. Host identity
 * is never copied here: it stays the picker's one canonical `savedHost` choice.
 */
interface RemoteSavedState {
  /** Owner run the bound catalog (and any outstanding result read) belongs to. */
  catalog: { readonly hostRunId: string; readonly catalogId: string } | undefined;
  result: {
    readonly resultId: string;
    readonly total: number;
    readonly issueCount: number;
  } | undefined;
  windows: RemoteSavedWindow[];
  /** Outstanding list/search that defines the next result (newest only). */
  resultRead: RemoteSavedReadIntent | undefined;
  /** Outstanding window reads of the current result (bounded, newest last). */
  windowReads: RemoteSavedReadIntent[];
}

/**
 * One frozen remote entry operation (Resume, Delete-prepare, or the Delete it
 * confirms): the exact picker, query revision, destination, run, owner
 * catalog/result/entry handles, the absolute index it was drawn at, the drawn
 * frame token, and the display row the operator saw (text only, never identity).
 */
interface RemoteSavedOperation {
  readonly pickerId: number;
  readonly requestId: number;
  readonly revision: number;
  readonly hostId: string;
  readonly hostRunId: string;
  readonly catalogId: string;
  readonly resultId: string;
  readonly entryId: string;
  /** Absolute result index of the acted-on entry (a press may name a non-selected drawn row). */
  readonly index: number;
  /** The selection when the operation was frozen; a press never moves it. */
  readonly selectedIndex: number;
  /** Saved view epoch the operation was frozen under; any advance retires it for good. */
  readonly viewEpoch: number;
  readonly renderToken: number;
  readonly row: SidebarSavedRow;
  readonly hostLabel: string;
}

/** The current remote picker frame candidate (writer receipt pending until settled). */
interface SavedPickerCandidate {
  readonly token: number;
  readonly identity: string;
  readonly presentation: SidebarSavedPickerPresentation;
  written: boolean;
}

/** One Host choice the Saved picker's Host line can name. */
interface SavedHostOption {
  readonly kind: "local" | "remote";
  readonly hostId: string;
  readonly label: string;
  readonly hostRunId: string | null;
  readonly connected: boolean;
  readonly supported: boolean;
  readonly deleteExposed: boolean | null;
}

interface SavedDeleteContext {
  readonly pickerId: number;
  readonly requestId: number;
  readonly id: string;
  readonly file: string;
  readonly revision: number;
  readonly row: SidebarSavedRow;
}

interface DisplayedRoster {
  readonly signature: string;
  readonly heights: ReadonlyMap<string, number>;
  readonly regions: ReadonlyMap<string, DisplayedRosterRegion>;
  readonly cols: number;
  readonly rows: number;
  /** Entry rows the render actually had available between header and footer. */
  readonly listRows: number;
  readonly focus: SidebarFocus;
  readonly selectedKey: string | undefined;
  /** The selected entry's index in THIS render's projection, off-screen included. */
  readonly selectedIndex: number;
  /**
   * The list window this render actually drew: the pane row the window starts
   * at, its row budget, and the entry index it begins from. A session drag may
   * only move the window of a map that still describes the window currently
   * drawn, so a held, refused, or superseded frame can never scroll against
   * geometry that was never written. `listRows` is the SAME available-row
   * budget the render had between header and footer.
   */
  readonly listStart: number;
  readonly listTop: number;
  /**
   * The scrollbar this render drew in the list window's last column, or
   * `undefined` when it drew none (the list fits, the window has no usable
   * travel, or no entries were showable at all). Its coordinates are PANE-
   * RELATIVE like every other hit map here, and its `offset`/`maxOffset` are
   * the roster's own whole-card range (the cumulative entry rows before the
   * last usable `listTop`), never `contentHeight - trackHeight`. A pointer
   * gesture may only act on the track a written frame actually painted, so this
   * record is the only thing the scrollbar input methods trust.
   */
  readonly scrollbar: SidebarScrollbarGeometry | undefined;
}

/**
 * One Host choice the New form's single Host line can name. `hostId` is the
 * local saved-destination handle (never a native instance id, endpoint, label,
 * index, or fingerprint), and `hostRunId` is the EXACT owner run the attached
 * DTO reported for that destination's last complete observation — or `null`
 * when no run was observed, which is never guessed.
 */
interface NewFormHostOption {
  readonly kind: "local" | "remote";
  readonly hostId: string;
  readonly label: string;
  readonly hostRunId: string | null;
  /** False for a chosen destination a later observation no longer reports. */
  readonly connected: boolean;
}

/** Stable identity of one Host choice: Local, or one saved destination. */
function newFormHostOptionKey(option: { readonly kind: "local" | "remote"; readonly hostId: string }): string {
  return option.kind === "local" ? "local" : `remote:${option.hostId}`;
}

/**
 * One provider choice the New form's Provider line can name: the Pi default
 * first, then every native target this host offers. `targetId` is present only
 * for a native choice, and `label` is the drawn NAME of that choice.
 */
interface NewFormProviderOption {
  readonly backend: SessionBackend;
  readonly targetId?: string;
  readonly label: string;
}

/** Stable identity of one provider choice: Pi, or one exactly selected target. */
function newFormProviderOptionKey(option: { readonly backend: SessionBackend; readonly targetId?: string }): string {
  return option.backend === "pi" ? "pi" : `native:${option.targetId ?? ""}`;
}

/**
 * Identity of everything one snapshot says about the native provider scope of one
 * destination: its connection state, how current its roster observation is, the
 * exact owner run that observation belongs to, the destination fingerprint, and the
 * catalog of native targets it advertises. Two snapshots that differ in any of it
 * describe different scopes; the value is only ever compared with itself across
 * consecutive snapshots, so it is never interpreted on its own.
 */
function nativeProviderScopeIdentityOf(
  snapshot: PeerUiSnapshot | undefined,
  hostId: string,
): string {
  if (snapshot === undefined) return "";
  const host = (snapshot.hosts ?? []).find((candidate) => candidate.id === hostId);
  if (host === undefined) return JSON.stringify([snapshot.identityFingerprint, null]);
  return JSON.stringify([
    snapshot.identityFingerprint,
    host.state,
    host.roster?.state ?? null,
    host.roster?.hostRunId ?? null,
    host.fingerprint,
    host.nativeCli?.supported ?? null,
    host.nativeCli?.availability ?? null,
    (host.nativeCli?.targets ?? []).map((target) => [target.backend, target.id, target.label]),
    host.createSupported ?? null,
  ]);
}

/**
 * Sanitize the native provider targets Main supplied for this host. A malformed
 * entry (a backend outside the closed set, an id the manager itself would
 * refuse at create, or a blank label) is dropped rather than guessed, and a
 * duplicated id keeps only its first occurrence, so one drawn choice never
 * names two targets. The id rule is the manager's shared one, so the New form
 * never draws a provider choice that could only ever fail to start.
 *
 * Main supplies only its NEW-session projection here (#493: backend default
 * targets, never a named external worker profile) and refuses any other target
 * at its local New gate; this sanitizer stays the generic shape rule.
 */
function normalizeNativeCliTargets(value: unknown): readonly SidebarNativeCliTarget[] {
  if (!Array.isArray(value)) return [];
  const targets: SidebarNativeCliTarget[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (!isNativeCliBackend(record.backend)) continue;
    if (!isNativeCliTargetId(record.id)) continue;
    if (seen.has(record.id)) continue;
    const label = typeof record.label === "string"
      ? sanitizeBounded(record.label, ITEM_LABEL_INPUT_MAX_CODEPOINTS).trim()
      : "";
    seen.add(record.id);
    targets.push(Object.freeze({
      id: record.id,
      backend: record.backend,
      label: label.length > 0 ? label : sessionBackendDisplayLabel(record.backend),
    }));
  }
  return Object.freeze(targets);
}

/**
 * The exact New-form frame one render actually drew, retained so a NEW form
 * submission can require the writer's own receipt for it instead of relying on
 * any later render, DTO, or selection. `written` becomes true only when Main's
 * frame writer reports THIS candidate as written.
 *
 * `workspace` is the field value that was drawn, so a source-only change whose
 * visible bytes were clipped away still mints a new candidate and needs its own
 * written boundary before anything may be sent.
 */
interface CreateFormCandidate {
  readonly token: number;
  /** Complete identity of the drawn form; an identical redraw keeps this entry. */
  readonly identity: string;
  readonly formGeneration: number;
  readonly hostKind: "local" | "remote";
  readonly hostId: string;
  readonly hostRunId: string | null;
  readonly workspace: string;
  /** The drawn Provider line's choice identity (`pi`, `backend:targetId`), or
   * undefined when this form drew no Provider line at all. */
  readonly providerKey: string | undefined;
  /**
   * Whether the written Workspace selector showed Create directory.
   * An absent selector cannot authorize creation.
   */
  readonly createWorkspace: WorkspaceCreation | undefined;
  /**
   * Only a written Clone selection and both complete drafts authorize cloning.
   */
  readonly clone: DrawnCloneWorkspaceState | undefined;
  /** Pane geometry this candidate was composed at. */
  readonly cols: number;
  readonly rows: number;
  written: boolean;
}

/**
 * The one open Edit target: a single discriminated record, never parallel local
 * and remote copies of the same editor state. `currentName` is a reference-only
 * display snapshot taken when the form opened; the roster metadata stays the
 * sole source of an updated name and this module never patches or re-derives
 * it. The remote branch carries the frozen exact owner target and the observed
 * native tuple it was opened on, never a local item id.
 */
type EditFormTarget =
  | {
      readonly kind: "local";
      readonly id: string;
      readonly nativeSession: SessionHostNativeSession;
      readonly currentName: string;
    }
  /** Claude Edit is display-only, local or remote, and carries no write target. */
  | {
      readonly kind: "claude-read-only";
      readonly currentName: string;
      readonly hostLabel?: string;
    }
  | {
      readonly kind: "owned-codex";
      readonly id: string;
      readonly currentName: string;
      admission?: NativeCodexNameEdit;
      // Terminal outcome belongs to this form, independently of draft validation.
      outcome?: Exclude<NativeCodexNameEditResult, "renamed">;
    }
  | {
      readonly kind: "remote";
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      /** Observed native conversation identity, frozen at open. */
      readonly nativeSession: { readonly sessionId: string; readonly epoch: number };
      readonly currentName: string;
      /** Frozen bounded owner label drawn by the form (UI text only). */
      readonly hostLabel: string;
    }
  /** One exact Codex selection of the owner, frozen when Edit opened. */
  | {
      readonly kind: "remote-codex";
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly backend: "codex";
      readonly nativeNameSelection: string;
      readonly currentName: string;
      readonly hostLabel: string;
      /** Once an observation breaks this scope, the same values cannot revive it. */
      retired?: true;
    };

/**
 * The exact REMOTE Edit frame one render actually drew, retained so a remote
 * rename can require the writer's own receipt for it instead of relying on any
 * later render, DTO, or selection. `written` becomes true only when Main's
 * frame writer reports THIS candidate as written. `name` is the drawn
 * replacement draft, so a draft-only change still mints a new candidate needing
 * its own written boundary. Local Edit has no candidate at all.
 *
 * The candidate is TYPED: a Pi conversation rename frame carries the observed
 * native conversation tuple it was opened on, and a Codex frame carries the
 * observed provider selection instead. Neither can authorize the other lane.
 */
type EditFormCandidate =
  | {
      readonly token: number;
      readonly kind: "pi";
      readonly formGeneration: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly nativeSessionId: string;
      readonly nativeSessionEpoch: number;
      readonly name: string;
      readonly cols: number;
      readonly rows: number;
      written: boolean;
    }
  | {
      readonly token: number;
      readonly kind: "codex";
      readonly formGeneration: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly backend: "codex";
      readonly nativeNameSelection: string;
      readonly name: string;
      readonly cols: number;
      readonly rows: number;
      written: boolean;
    };

/** The frozen public description of one drawn REMOTE Edit-form candidate. */
type SidebarEditFormPresentationBody =
  | {
      readonly kind: "pi";
      readonly nativeSessionId: string;
      readonly nativeSessionEpoch: number;
    }
  | {
      readonly kind: "codex";
      readonly backend: "codex";
      readonly nativeNameSelection: string;
    };

export type SidebarEditFormPresentation = {
  readonly formGeneration: number;
  readonly renderToken: number;
  readonly hostId: string;
  readonly hostRunId: string;
  readonly rowId: string;
  /** The replacement name draft that frame actually displayed. */
  readonly name: string;
  readonly cols: number;
  readonly rows: number;
} & SidebarEditFormPresentationBody;

/** The frozen public description of one drawn New-form candidate. */
export interface SidebarCreateFormPresentation {
  readonly formGeneration: number;
  readonly renderToken: number;
  readonly hostKind: "local" | "remote";
  readonly hostId: string;
  readonly hostRunId: string | null;
  readonly workspace: string;
  /**
   * The drawn Provider line's choice identity, in the same form the submission
   * echoes it: `pi`, or `backend:targetId`. It is part of what the writer
   * committed, so a native remote submission can only ever be made for the
   * provider this operator actually SAW, and a provider change retires the
   * previous frame's receipt instead of letting it authorize a different launch.
   * Absent means a form that drew no Provider line at all.
   */
  readonly providerKey?: string;
  /**
   * The written Workspace choice. Only fully displayed Git fields can
   * authorize a clone. An absent selector cannot authorize creation.
   */
  readonly createWorkspace?: WorkspaceCreation;
  readonly cols: number;
  readonly rows: number;
}

/**
 * One Host line drawn completely in a New-form pane, with the pane geometry and
 * the exact column span its value occupied, so a pointer target is written
 * geometry rather than an inferred row. `optionKey` binds the drawn option list
 * and selection, so a press can never act on a list that changed behind the
 * frame the operator saw.
 */
interface DisplayedFormHostRow {
  /** Which form-slot pane drew this Host line: the New form or the Saved picker. */
  readonly pane: "new" | "saved";
  readonly cols: number;
  readonly rows: number;
  readonly row: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly optionKey: string;
  /** New-form generation, or the Saved picker id that drew the line. */
  readonly formGeneration: number;
}

/**
 * The New form's Provider line drawn completely, with the same written-geometry
 * binding as the Host line: a press can only cycle or focus the provider
 * control this render actually drew, for the option list it actually drew.
 */
interface DisplayedFormProviderRow {
  readonly cols: number;
  readonly rows: number;
  readonly row: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly optionKey: string;
  readonly formGeneration: number;
}

/** The drawn Create session button: only its bracketed span creates. */
type DisplayedFormCreateRow = Omit<DisplayedFormProviderRow, "optionKey">;

/**
 * The searchable Host list open over the New form. The form's fields stay alive
 * underneath, so dismissing the list leaves the whole draft as it was.
 */
interface FormHostPicker {
  readonly id: number;
  readonly input: SidebarSavedQueryInput;
  readonly notice: string | undefined;
  /**
   * Option key of the highlighted host. It is never moved to a neighbour when
   * that host leaves the list, so Enter cannot choose a host the operator did
   * not highlight. Empty when the query matched nothing.
   */
  highlighted: string;
  listTop: number;
  listRows: number;
  /** True while the last render had no room for the list; Enter then does nothing. */
  suppressed: boolean;
}

/** The list rows and query one render drew, for pointer targets. */
interface DisplayedFormHostPicker {
  readonly pickerId: number;
  readonly cols: number;
  readonly rows: number;
  readonly optionKey: string;
  readonly query: string;
  readonly entries: readonly { readonly paneRow: number; readonly key: string }[];
  readonly region: NativeTextFieldRegion;
  /** The native query row exactly as drawn, when its columns are trustworthy. */
  readonly source: string | undefined;
}

interface DisplayedWorkspaceMode extends DisplayedFormProviderRow {
  readonly hostKey: string;
  readonly formGeneration: number;
}

/**
 * The exact Git drafts and their visibility belong to the written frame.
 * A change to either requires a fresh receipt.
 */
interface DrawnCloneWorkspaceState {
  readonly url: string;
  readonly branch: string;
  readonly urlDrawn: boolean;
  readonly branchDrawn: boolean;
}

/** Exact equality of two validated creation intents. */
function sameCreateWorkspaceIntent(
  a: WorkspaceCreation | undefined,
  b: WorkspaceCreation | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a === "boolean" || typeof b === "boolean") return false;
  return a.clone.url === b.clone.url && a.clone.branch === b.clone.branch;
}

/**
 * The one session-host text field a complete form-slot render actually drew
 * (#714): which form and slot held it, the live field instance it rendered (an
 * identity, never a copy of its text or caret), the pane geometry, the written
 * region of the field's own rows, and the field's own render key. A press may
 * place the native caret only while every part of this still describes the
 * current form and the field's last render is still this exact frame.
 */
interface DisplayedFormTextField {
  readonly formKind: "new" | "edit" | "shortcuts" | "logging" | "peer-field" | "review-settings";
  readonly formGeneration: number;
  /** A review-settings edit's view revision (#653): a notice reflowing the pane revokes the frame. */
  readonly reviewSettingsViewRevision?: number;
  /** Which editor slot was active (shortcut index, logging field, network purpose, or review-settings open). */
  readonly slot: string;
  readonly field: SessionHostTextField;
  readonly cols: number;
  readonly rows: number;
  readonly region: NativeTextFieldRegion;
  readonly frameKey: string;
}

/**
 * The Saved picker's native query Input exactly as one complete render wrote
 * it (#714): the picker and Input instance it belonged to, the pane geometry,
 * the written row, and the Input's own rendered row.
 */
interface DisplayedSavedQuery {
  readonly pickerId: number;
  readonly input: SidebarSavedQueryInput;
  readonly cols: number;
  readonly rows: number;
  readonly region: NativeTextFieldRegion;
  readonly source: string;
}

/**
 * The review-settings screen exactly as one complete render wrote it (#653 on
 * the #714 foundation): the open, screen, view revision, and render token of
 * that frame, the pane geometry, and the written region of the screen
 * component's own rows. Only a screen whose component exposes the optional
 * native `handleMouse` (the deny picker's query Input) is retained, and only
 * when sanitizing removed no visible cell from any of its rows.
 */
interface DisplayedReviewSettingsScreen {
  readonly sessionId: number;
  readonly screenId: number;
  readonly viewRevision: number;
  readonly renderToken: number;
  readonly cols: number;
  readonly rows: number;
  readonly region: NativeTextFieldRegion;
  /** True when THAT frame showed the screen's mandatory disclosure (#723). */
  readonly disclosed: boolean;
}

/**
 * One Review-settings list press Main is holding to completion (#723).
 *
 * The press was authorized against one WRITTEN frame, so the record carries
 * that frame's identity rather than re-reading the latest render: the open, the
 * screen, the exact component instance, the pane geometry, the pressed
 * coordinate, and the view revision the press itself left behind. A release may
 * then prove that nothing but the press's own highlight happened — a notice, a
 * forwarded key, a filter, a resize, a hide, or another host's saved values
 * loaded into the same UI all move something here and retire the press, even
 * when the pointer never moved and the labels are identical.
 */
interface ReviewListPress {
  readonly sessionId: number;
  readonly screenId: number;
  readonly component: ReviewSettingsComponent;
  readonly cols: number;
  readonly rows: number;
  /** The screen body bounds the press was authorized against. */
  readonly region: NativeTextFieldRegion;
  /** The pane coordinate of the press: a release elsewhere never activates. */
  readonly column: number;
  readonly row: number;
  /** The written receipt the press was authorized against (#723). */
  readonly renderToken: number;
  /** The screen's view revision carried by that written receipt. */
  readonly authorizedViewRevision: number;
  /** The screen's view revision immediately AFTER the press's own highlight. */
  readonly viewRevision: number;
  /** True once any motion packet arrived: this release can never activate. */
  dragged: boolean;
}

/** One remote roster row exactly as the coordinator projected it (display only). */
type PeerRosterRow = SidebarRemoteRosterRow;

/**
 * The semantic state one actionable network row's ordinary Enter action reads:
 * a flat list of primitives captured with the row when the pane renders it.
 *
 * Toggles act on the opposite of the state that was drawn, and Apply rows send
 * the local drafts that were shown, so a captured pointer target must bind the
 * intent itself and not merely the row's stable key. Otherwise a snapshot or a
 * draft change behind an unwritten frame could make a press run the opposite
 * action or send values the operator never saw. A press whose intent no longer
 * matches refuses instead of reinterpreting the row.
 */
type PeerPaneRowIntent = readonly (string | number | boolean | null)[];

/** The row kinds whose Enter action changes state rather than showing information. */
type PeerActionRowKind =
  | "toggle-hosting"
  | "edit-bind-host"
  | "edit-bind-port"
  | "apply-hosting"
  | "toggle-auto"
  | "toggle-bell"
  | "toggle-viewer-input"
  | "toggle-history-delete"
  | "toggle-remote-review-settings"
  | "toggle-bidirectional-sync"
  | "toggle-relay-hosts"
  | "toggle-allow-host-relay"
  | "toggle-inter-session-communication"
  | "repair-storage"
  | "add-host"
  | "edit-add-label"
  | "edit-add-host"
  | "edit-add-port"
  | "apply-add"
  | "edit-host-address"
  | "apply-edit-host";

/** Selectable network-panel rows; remote rows are a separate typed kind. */
type PeerPaneRow =
  | {
      readonly kind: PeerActionRowKind;
      readonly key: string;
      readonly intent: PeerPaneRowIntent;
    }
  | { readonly kind: "host"; readonly key: string; readonly host: PeerUiHost }
  /** Drawn per-destination entry into that one destination's address edit. */
  | { readonly kind: "edit-host"; readonly key: string; readonly host: PeerUiHost }
  | { readonly kind: "trusted"; readonly key: string; readonly peer: PeerUiTrustedPeer }
  | { readonly kind: "consent"; readonly key: string; readonly consent: PeerUiConsent }
  | {
      readonly kind: "remote";
      readonly key: string;
      readonly hostId: string;
      readonly hostLabel: string;
      readonly rosterState: "current" | "stale";
      readonly row: PeerRosterRow;
      readonly relayLabel?: string;
      readonly backendReported?: boolean;
    };

/**
 * One bounded network field editor: an explicit listen value, or exactly one
 * part of the local Add-destination draft. A purpose never edits two fields.
 */
type PeerFieldPurpose = "bind-host" | "bind-port" | "add-label" | "add-host" | "add-port" | "edit-host";

/** Which Add-destination part a purpose edits; undefined for a listen field. */
function peerAddFieldOf(purpose: PeerFieldPurpose): "label" | "host" | "port" | undefined {
  if (purpose === "add-label") return "label";
  if (purpose === "add-host") return "host";
  if (purpose === "add-port") return "port";
  return undefined;
}

function peerAddFieldLabel(field: "label" | "host" | "port"): string {
  return field === "label" ? "Destination name" : field === "host" ? "Host" : "Port";
}

/**
 * One drawn Network opt-in highlight (#788): the token the sidebar minted for
 * the exact selected opt-in row, its complete text, intent, and geometry. Main
 * settles it only after its actual writer reported this frame written; Enter on
 * an opt-in row acts only on that settled token. Capturing authorizes nothing.
 */
export interface SidebarPeerOptInPresentation {
  readonly renderToken: number;
}

interface DisplayedPeerOptIn {
  readonly token: number;
  readonly identity: string;
}

type PeerOptInRowKind =
  | "toggle-bidirectional-sync"
  | "toggle-relay-hosts"
  | "toggle-allow-host-relay"
  | "toggle-inter-session-communication";

function isPeerOptInRowKind(kind: PeerPaneRow["kind"]): kind is PeerOptInRowKind {
  return kind === "toggle-bidirectional-sync" || kind === "toggle-relay-hosts" || kind === "toggle-allow-host-relay"
    || kind === "toggle-inter-session-communication";
}

interface DisplayedPeerRows {
  readonly cols: number;
  readonly rows: number;
  readonly signature: string;
  readonly selectedKey: string | undefined;
  readonly entries: readonly DisplayedPeerRow[];
}

/**
 * One network-menu row paired with the pane row it was actually drawn on, so a
 * pointer target is the written geometry and row identity rather than an index
 * a later snapshot could reinterpret. `complete` is true only when the written
 * row carries its entire text at this geometry; an actionable row that needed
 * truncation authorizes nothing.
 */
interface DisplayedPeerRow {
  readonly paneRow: number;
  readonly row: PeerPaneRow;
  readonly complete: boolean;
}

/** Exact rows and geometry of the last complete Settings or Theme render. */
interface DisplayedSettingsRows {
  readonly cols: number;
  readonly rows: number;
  readonly signature: string;
  readonly selectedKey: string | undefined;
  readonly entries: readonly DisplayedSettingsRow[];
}

/** The grouped Settings entry points; each opens its own pane. */
type SettingsRowKey = "theme" | "network" | "shortcuts" | "reviewSettings" | "logging" | "hostResources";

/** The form-slot panes. */
type SidebarFormKind =
  | "new"
  | "edit"
  | "saved"
  | "shortcuts"
  | "logging"
  | "peer"
  | "peer-field"
  | "settings"
  | "theme"
  | "review-settings"
  | "host-resources";

/** One rendered screen of the shared settings transaction (a pi-tui component). */
interface ReviewSettingsComponent {
  /**
   * `maxRows` is the pane's measured screen area (#653): the shared settings
   * lists size themselves to it; any other component ignores it. The rows
   * may be the component's own cached array: the pane only reads them.
   */
  render(width: number, maxRows?: number): readonly string[];
  handleInput(data: string): void;
  invalidate?(): void;
  focused?: boolean;
  /** Optional native pointer seam of a screen with an editable query (#714). */
  handleMouse?(event: TextFieldMouseEvent): TextFieldMouseResult | undefined;
  /**
   * Where this screen's list rows actually landed in its last render, in the
   * screen's own coordinates (#723). Optional: a screen without it stays
   * keyboard-only. The sidebar uses these REAL bounds to tell a row press from
   * a query-row press before it holds the button, and never assumes a layout.
   */
  listMouseRegion?(): NativeTextFieldRegion | undefined;
  /**
   * Optional mandatory disclosure of a confirming screen (#653): the pane
   * shows it whole as the screen's one notice, and the screen's confirming
   * action is accepted only from a written frame that shows it.
   */
  readonly disclosure?: string;
}

/** One bounded notice the shared settings transaction reported. */
interface ReviewSettingsNotice {
  readonly text: string;
  readonly type: "info" | "warning" | "error";
}

/**
 * Ephemeral UI state of ONE open of the LOCAL review settings (#653). It holds
 * only the current screen, the pending text edit, and bounded notices — never
 * a settings value, option list, or saved config. Closing it settles every
 * outstanding screen/edit promise as a cancel.
 *
 * The pane shows ONE notice at a time, chosen from explicit scopes rather
 * than a history: the result of the latest action wins — the notices reported
 * since the previous screen or edit opened (for the first screen, the opening
 * diagnostics), carried to the next one, plus any pane error — error over
 * warning over info and newest within a type; otherwise the help of the
 * innermost settings section the screen belongs to (the outermost being the
 * service's LOCAL target notice). A screen's mandatory disclosure replaces
 * all of these except an error, and is restored whenever a confirming action
 * is refused because the frame did not show it.
 */
interface ReviewSettingsSession {
  readonly id: number;
  closed: boolean;
  /**
   * The pane's lifetime (#716): aborted once when this open ends for any reason,
   * strictly before its outstanding screens and edits are settled as cancels. It
   * is advisory cancellation for Main's requester-side target loop, never a save,
   * cancel, or draft of its own.
   */
  readonly lifetime: AbortController;
  readonly keybindings: SidebarMenuKeybindings;
  readonly matchesCancel: (data: string) => boolean;
  /** The live `tui.select.confirm` binding: a screen's confirming action. */
  readonly matchesConfirm: (data: string) => boolean;
  screenSequence: number;
  screen: {
    readonly id: number;
    readonly component: ReviewSettingsComponent;
    readonly settle: (result: string | undefined) => void;
    /** Notices of the action that opened this screen (reported since the previous screen or edit). */
    readonly carried: readonly ReviewSettingsNotice[];
    /** The help of the innermost section running when this screen opened. */
    readonly context: ReviewSettingsNotice | undefined;
    /** The screen's mandatory disclosure (a confirming screen's message), never shortened. */
    readonly disclosure: ReviewSettingsNotice | undefined;
    /**
     * The last render did not draw the whole disclosure with the screen's
     * choices (the pane is too short for both, an error holds the slot, or the
     * notice reader covers it): no choice was offered that could be accepted,
     * so Escape answers No.
     */
    disclosureClipped: boolean;
    /**
     * The last render drew no disclosure choices — the read-only overflow (its
     * leading rows, the reader cue), a too-small fallback, or the reader: only
     * cancellation may act, and no key reaches the hidden list.
     */
    disclosureOverflow: boolean;
    /** Set when a refused confirming action restored the disclosure over an error. */
    revealed: boolean;
  } | undefined;
  text: {
    readonly title: string;
    /** Ephemeral UI line shape of this edit (the request's host hint; default multi-line). */
    readonly multiline: boolean;
    fieldGeneration: number;
    readonly settle: (result: string | undefined) => void;
    /** Notices of the action that opened this edit. */
    readonly carried: readonly ReviewSettingsNotice[];
    /**
     * The field's own text as it opened (#723). Text the operator typed and
     * never submitted is an unsaved change exactly when the field's current
     * text differs from this; nothing is copied into the draft for it.
     */
    opening: string | undefined;
  } | undefined;
  /** Concise help of the running settings sections, innermost last. */
  readonly sections: ReviewSettingsNotice[];
  /** Notices reported after the latest screen opened (the result of its action). */
  noticesSinceScreen: ReviewSettingsNotice[];
  /** This pane's UI, the one the shared transaction runs over (#723). */
  ui: UiContext | undefined;
  /**
   * The running transaction's own dirty predicate, registered through the UI's
   * single `settingsDraftStatus` slot (#723) and detached when that
   * transaction ends or this open closes. Undefined between transactions.
   */
  draft: { readonly isChanged: () => boolean } | undefined;
  /** The left-bar leave confirmation in progress, if any (#723). */
  leave: ReviewSettingsLeave | undefined;
}

/**
 * One left-bar leave of a dirty Review settings open (#723). The screen or
 * text edit the operator was on is SUSPENDED here, never settled: the shared
 * transaction keeps awaiting it, so declining puts the very same component or
 * field (draft, text, caret, highlight) back, and nothing is resolved or
 * replayed. Only the shared confirmation screen is drawn meanwhile, so no key,
 * paste, or pointer event can reach the suspended editor.
 */
interface ReviewSettingsLeave {
  /** The drawn roster entry the click hit; re-proved by identity on Yes. */
  readonly clicked: SidebarEntry;
  /** The written roster's projection signature at the click. */
  readonly rosterSignature: string;
  readonly screen: ReviewSettingsSession["screen"];
  readonly text: ReviewSettingsSession["text"];
  readonly notices: ReviewSettingsNotice[];
  readonly formError: string | undefined;
  /** The suspended notice reader (position included), if one was open. */
  readonly reader: SettingsNoticeReader | undefined;
  /** The confirmation screen's id once the shared confirm opened it. */
  screenId: number | undefined;
  /**
   * True only when that confirmation itself settled with Yes; the suspended
   * state then stays suspended until the leave is re-proved.
   */
  accepted: boolean;
}

/**
 * The review-settings frame the last complete render drew: the exact open,
 * screen, component view revision, pane geometry, and drawn bytes. Its token is
 * kept across identical redraws, so a repaint never revokes an earned receipt;
 * anything else mints a new token that starts unwritten. Only Main's actual
 * writer receipt for THIS token (`settleReviewSettingsRender`) authorizes a
 * screen's confirming or saving action.
 */
interface ReviewSettingsCandidate {
  readonly sessionId: number;
  readonly screenId: number;
  readonly viewRevision: number;
  readonly cols: number;
  readonly rows: number;
  readonly signature: string;
  readonly token: number;
  written: boolean;
  /** True when this frame shows the screen's mandatory disclosure (or the screen has none). */
  readonly disclosed: boolean;
}

/** The drawn review-settings frame Main pairs with its writer receipt. */
export interface SidebarReviewSettingsPresentation {
  readonly renderToken: number;
  readonly cols: number;
  readonly rows: number;
}

/**
 * A settings text edit's title (a heading, not a notice). Notices and
 * disclosures are never shortened (#653): they are only sanitized, wrapped,
 * and — when the pane is too short — offered whole in the notice reader.
 */
const REVIEW_SETTINGS_TITLE_MAX_CODEPOINTS = 600;
const REVIEW_SETTINGS_DRAW_FAILED_NOTICE = "This settings screen could not be drawn";
const REVIEW_SETTINGS_MAX_NOTICES = 6;
const REVIEW_SETTINGS_NOT_DRAWN_NOTICE = "Review settings changed or are not completely shown; review the current screen before acting";
const REVIEW_SETTINGS_SAVE_MATCH = (data: string): boolean => matchesKey(data, "ctrl+s");
const REVIEW_SETTINGS_SGR = /\x1b\[([0-9;]*)m/g;

/** Immutable, latched consent identity: snapshot reordering never retargets it. */
interface PeerConsentLatch {
  readonly id: string;
  readonly kind: "incoming" | "server-key";
  readonly label: string;
  readonly fingerprint: string;
  readonly endpoint: string | null;
  readonly requestedAt: number;
  readonly expiresAt: number;
}

/**
 * The exact candidate frame: latched identity + semantic decision + geometry +
 * the control positions/bytes actually emitted. `identity` names the semantic
 * target; `key` additionally covers the rendered lines so any content or
 * position change (for example a notice shifting Approve/Deny) mints a new
 * token instead of silently inheriting the previous written proof.
 */
interface DisplayedPeerConsent {
  readonly identity: string;
  readonly key: string;
  readonly token: number;
  readonly consentId: string;
  readonly choice: "approve" | "deny";
  readonly cols: number;
  readonly rows: number;
  readonly approveRow: number;
  readonly denyRow: number;
}

/**
 * Frozen storage-repair confirmation target (Refs #494): the exact assessment
 * generation, platform, and fixed target statuses the dialog shows. A later
 * snapshot never retargets it; any difference ends it.
 */
interface PeerRepairLatch {
  readonly generation: number;
  readonly platform: PeerUiStorage["platform"];
  readonly targets: readonly PeerUiStorageTarget[];
}

/** The exact repair-confirmation candidate frame (same shape as consent). */
interface DisplayedPeerRepair {
  readonly identity: string;
  readonly key: string;
  readonly token: number;
  readonly generation: number;
  readonly choice: "repair" | "cancel";
  readonly cols: number;
  readonly rows: number;
  readonly repairRow: number;
  readonly cancelRow: number;
}

/**
 * Frozen remote-close target: the minimal owner identity a Close names plus the
 * bounded display labels of the card the operator actually saw. The labels are
 * UI text only; no comparison or authorization ever reads them.
 */
interface FrozenRemoteCloseTarget {
  readonly hostId: string;
  readonly hostRunId: string;
  readonly rowId: string;
  readonly title: string;
  readonly hostLabel: string;
}

/**
 * The exact remote-close dialog candidate: frozen target + monotonic
 * confirmation generation + complete pane geometry + the control rows that
 * were actually emitted. Any new generation or moved control mints a new
 * token instead of inheriting the previous written proof.
 */
interface DisplayedRemoteClose {
  readonly identity: string;
  readonly generation: number;
  readonly token: number;
  readonly cols: number;
  readonly rows: number;
  readonly target: FrozenRemoteCloseTarget;
}

function peerPaneRowIdentity(row: PeerPaneRow): readonly unknown[] {
  switch (row.kind) {
    case "host":
      return [row.key, row.kind, row.host.id, row.host.state, row.host.roster.state,
        row.host.roster.rows === null ? null : row.host.roster.rows.length,
        row.host.reconnectSuppressed, row.host.previouslyConnected];
    // The drawn Edit address row names exactly one destination endpoint, so a
    // destination removed or re-addressed behind the written frame can never be
    // retargeted by a press that was captured for it.
    case "edit-host":
      return [row.key, row.kind, row.host.id, row.host.host, row.host.port];
    case "trusted":
      return [row.key, row.kind, row.peer.id, row.peer.hasInboundGrant];
    case "consent":
      return [row.key, row.kind, row.consent.id, row.consent.kind, row.consent.expiresAt];
    case "remote":
      return [row.key, row.kind, row.hostId, row.rosterState, row.row.id, row.row.lifecycle,
        row.row.hasLiveProcess];
    default:
      // Actionable rows bind their drawn semantic intent, so a captured pointer
      // target can never run the opposite or unseen action.
      return [row.key, row.kind, row.intent];
  }
}

/** True when a captured drawn row still names the same current pane target. */
function samePeerPaneRow(a: PeerPaneRow, b: PeerPaneRow): boolean {
  return JSON.stringify(peerPaneRowIdentity(a)) === JSON.stringify(peerPaneRowIdentity(b));
}

/**
 * True when a captured pointer map is still the map the pane currently draws:
 * the same pane geometry, the same drawn ordering, and every written row still
 * on its own written pane row. Row identity alone is not enough — a stable key
 * that scrolled, reordered, or re-flowed to a different row would otherwise let
 * an old coordinate activate whatever now sits under it.
 */
function sameDisplayedPeerRows(
  captured: DisplayedPeerRows,
  current: DisplayedPeerRows,
): boolean {
  if (captured.cols !== current.cols || captured.rows !== current.rows
    || captured.signature !== current.signature
    || captured.entries.length !== current.entries.length) return false;
  return captured.entries.every((entry, index) => {
    const live = current.entries[index];
    return live !== undefined && entry.paneRow === live.paneRow
      && entry.complete === live.complete
      && samePeerPaneRow(entry.row, live.row);
  });
}

/**
 * True when two drawn scrollbar tracks are the same lane: same column, same
 * window rows, same thumb size, same representable range. The thumb's CURRENT
 * row and the represented offset are deliberately excluded, because they move
 * with the viewport: a repaint of the same window (an activity update, a status
 * change, a theme change) keeps the lane the operator grabbed, while a resize,
 * a content change that added or removed the overflow, or a window that lost its
 * travel is a different lane and retires the gesture.
 */
function sameScrollbarTrack(
  a: SidebarScrollbarGeometry | undefined,
  b: SidebarScrollbarGeometry | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return a.column === b.column
    && a.trackTop === b.trackTop
    && a.trackHeight === b.trackHeight
    && a.thumbHeight === b.thumbHeight
    && a.maxOffset === b.maxOffset;
}

function mouseAuthorizationKey(
  roster: DisplayedRoster | undefined,
  saved: DisplayedSavedRows | undefined,
  peer: DisplayedPeerRows | undefined,
  consent: DisplayedPeerConsent | undefined,
  consentRendered: boolean,
  formHost: DisplayedFormHostRow | undefined,
  formProvider: DisplayedFormProviderRow | undefined,
  settings: DisplayedSettingsRows | undefined,
  theme: DisplayedThemePane | undefined,
  workspaceMode?: DisplayedWorkspaceMode,
  formTextFields: readonly DisplayedFormTextField[] = [],
  savedQuery?: DisplayedSavedQuery,
  reviewSettingsScreen?: DisplayedReviewSettingsScreen,
  formCreate?: DisplayedFormCreateRow,
  formHostPicker?: DisplayedFormHostPicker,
  loggingPane?: DisplayedLoggingPane,
): string {
  return JSON.stringify({
    formCreate,
    formHostPicker,
    roster: roster === undefined ? null : [roster.cols, roster.rows,
      [...roster.regions.values()].map((region) => [region.row, region.height, sidebarActivationIdentity(region.entry)]),
      // The drawn scrollbar is a written pointer target like every row: a
      // presentation captured from a frame whose track differs (a resize, a
      // content change that added or removed the overflow, or a window that
      // lost its travel) can never press an older track. The thumb's current
      // row is deliberately NOT part of this identity: it moves with the
      // viewport, and the viewport's own drawn rows are already here.
      roster.scrollbar === undefined
        ? null
        : [roster.scrollbar.column, roster.scrollbar.trackTop, roster.scrollbar.trackHeight,
          roster.scrollbar.thumbHeight, roster.scrollbar.maxOffset]],
    // Local rows keep their exact identity; a remote row adds its opaque owner
    // handles and the drawn picker frame token, so equal display text on two
    // hosts (or on a local and a remote row) can never share authorization.
    saved: saved === undefined ? null : [saved.cols, saved.rows,
      saved.entries.map(({ paneRow, entry, remote }) => remote === undefined
        ? [paneRow, entry.id, entry.file]
        : [paneRow, entry.id, entry.file, remote.hostId, remote.hostRunId,
          remote.catalogId, remote.resultId, remote.entryId]),
      ...(saved.renderToken === undefined ? [] : ["remote", saved.renderToken])],
    // Network-panel targets and the consent dialog's decision geometry are part
    // of the authorization identity: a presentation captured from a frame with
    // different peer/consent targets can never authorize the current one.
    peer: peer === undefined ? null : [peer.cols, peer.rows, peer.signature,
      peer.entries.map((entry) => [entry.paneRow, ...peerPaneRowIdentity(entry.row)])],
    consent: consent === undefined || !consentRendered ? null : [
      consent.token, consent.consentId, consent.choice, consent.cols, consent.rows,
      consent.approveRow, consent.denyRow,
    ],
    // The New form's Host line is a written pointer target like every other
    // host-owned row: its drawn row, value span, and option list are part of
    // the authorization identity, so a moved or re-labeled control needs its
    // own written boundary.
    formHost: formHost === undefined ? null : [
      formHost.pane, formHost.cols, formHost.rows, formHost.row, formHost.valueStart, formHost.valueEnd,
      formHost.optionKey, formHost.formGeneration,
    ],
    // The New form's Provider line is the same kind of written pointer target:
    // its drawn row, value span, and exact option list belong to this identity.
    formProvider: formProvider === undefined ? null : [
      formProvider.cols, formProvider.rows, formProvider.row,
      formProvider.valueStart, formProvider.valueEnd,
      formProvider.optionKey, formProvider.formGeneration,
    ],
    workspaceMode,
    // The grouped Settings submenu and the Theme pane are ordinary written
    // menus: their drawn rows and exact wording belong to this same identity,
    // so a re-rendered menu never authorizes an older coordinate.
    settings: settings === undefined ? null : [settings.cols, settings.rows, settings.signature,
      settings.entries.map((entry) => [entry.paneRow, entry.row.key, entry.row.text])],
    theme: theme === undefined ? null : [theme.cols, theme.rows, theme.signature,
      theme.entries.map((entry) => [entry.paneRow, entry.row.key, entry.row.text])],
    // The drawn editable text field and Saved query are written pointer targets
    // too (#714): their geometry and the native component's own rendered frame
    // belong to this identity, so typing, scrolling, wrapping, completion, or a
    // resize needs its own written boundary before a press can place a caret.
    formTextField: formTextFields.map((formTextField) => [
      formTextField.formKind, formTextField.formGeneration, formTextField.slot, formTextField.reviewSettingsViewRevision ?? null,
      formTextField.cols, formTextField.rows, regionIdentity(formTextField.region), formTextField.frameKey,
    ]),
    savedQuery: savedQuery === undefined ? null : [
      savedQuery.pickerId, savedQuery.cols, savedQuery.rows, regionIdentity(savedQuery.region), savedQuery.source,
    ],
    // A review-settings screen's editable query is a written target the same
    // way (#653): its exact frame token and drawn region belong to the identity.
    reviewSettingsScreen: reviewSettingsScreen === undefined ? null : [
      reviewSettingsScreen.sessionId, reviewSettingsScreen.screenId, reviewSettingsScreen.viewRevision,
      reviewSettingsScreen.renderToken, reviewSettingsScreen.cols, reviewSettingsScreen.rows,
      // A frame that shows a confirming screen's disclosure is a different frame
      // for the pointer than one that does not (#723).
      reviewSettingsScreen.disclosed,
      regionIdentity(reviewSettingsScreen.region),
    ],
    loggingPane: loggingPane === undefined ? null : [
      loggingPane.cols, loggingPane.rows, loggingPane.signature, loggingPane.rowsSignature, loggingPane.state,
    ],
  });
}

function regionIdentity(region: NativeTextFieldRegion): readonly number[] {
  return [region.left, region.top, region.width, region.rows, region.firstRow, region.height];
}

const DEFAULT_SAVED_ACTION_KEYS: Readonly<Record<SidebarSavedPickerAction, readonly string[]>> = {
  "tui.select.confirm": ["enter"],
  "tui.select.cancel": ["escape", "ctrl+c"],
  "tui.select.up": ["up"],
  "tui.select.down": ["down"],
  "app.session.delete": ["ctrl+d"],
  "app.session.deleteNoninvasive": ["ctrl+backspace"],
};

function defaultSavedActionMatch(data: string, action: SidebarSavedPickerAction): boolean {
  let manager: ReturnType<typeof getKeybindings> | undefined;
  try { manager = getKeybindings(); } catch { /* native defaults below */ }
  if (manager !== undefined) {
    try {
      const source = manager as unknown as { matches(data: string, action: string): boolean; getDefinition?: (id: string) => unknown };
      if (source.getDefinition?.(action) !== undefined) return source.matches(data, action);
    } catch { /* use a bounded default action chord */ }
  }
  return (DEFAULT_SAVED_ACTION_KEYS[action] ?? []).some((key) => matchesKey(data, key as KeyId));
}

function createDefaultSavedQueryInput(): SidebarSavedQueryInput {
  const input = new Input();
  input.focused = true;
  return {
    getValue: () => input.getValue(),
    handleInput: (data) => input.handleInput(data),
    handleMouse: (event) => input.handleMouse(completeNativeMouseEvent(event)),
    render: (width) => input.render(width),
    matches: defaultSavedActionMatch,
    keys: (action) => {
      let manager: ReturnType<typeof getKeybindings> | undefined;
      try { manager = getKeybindings(); } catch { /* native defaults below */ }
      try {
        const getKeys = (manager as unknown as { getKeys?: (id: string) => string[] } | undefined)?.getKeys;
        const keys = getKeys?.call(manager, action);
        if (Array.isArray(keys) && keys.length > 0) return keys;
      } catch { /* use the built-in Pi defaults */ }
      return DEFAULT_SAVED_ACTION_KEYS[action] ?? [];
    },
    dispose: () => {
      input.focused = false;
      input.setValue("");
    },
  };
}

function sanitizeSavedRows(rows: readonly SidebarSavedRow[]): SidebarSavedRow[] {
  const accepted: SidebarSavedRow[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.id !== "string" || row.id.length === 0
      || typeof row.file !== "string" || row.file.length === 0
      || typeof row.caption !== "string") continue;
    accepted.push({
      id: row.id,
      file: row.file,
      caption: sanitizeBounded(row.caption, SAVED_CAPTION_MAX_CODEPOINTS),
      ...(typeof row.cwd === "string" && row.cwd.length > 0
        ? { cwd: sanitizeBounded(row.cwd, SAVED_WORKSPACE_MAX_CODEPOINTS) }
        : {}),
    });
  }
  return accepted;
}

/**
 * The common picker row for one REMOTE owner entry, built by the same copy rule
 * `sanitizeSavedRows` applies to a local row: the owner's session id becomes the
 * row id and its saved file path is kept exactly (it is display identity only,
 * never resolved, opened, or used as authority here), while the caption and
 * recorded workspace take the same bounded presentation copy. An empty `cwd` is
 * "unavailable", exactly like a local row without a recorded workspace. Unlike a
 * local catalog copy, no entry is ever dropped: a remote window is positional, so
 * every index of the owner result stays aligned.
 */
function remoteSavedDisplayRow(entry: {
  readonly sessionId: string;
  readonly file: string;
  readonly caption: string;
  readonly cwd: string;
}): SidebarSavedRow {
  return {
    id: entry.sessionId,
    file: entry.file,
    caption: sanitizeBounded(entry.caption, SAVED_CAPTION_MAX_CODEPOINTS),
    ...(entry.cwd.length > 0 ? { cwd: sanitizeBounded(entry.cwd, SAVED_WORKSPACE_MAX_CODEPOINTS) } : {}),
  };
}

// The pinned matcher knows legacy F1-F12 packets but not parameterized CSI
// forms. These tables cover only standard function-key codes with no key
// modifier (Caps/Num Lock bits are ignored, matching public matcher behavior).
const FUNCTION_KEY_BY_TILDE_CODE: Readonly<Record<string, string>> = {
  "11": "f1",
  "12": "f2",
  "13": "f3",
  "14": "f4",
  "15": "f5",
  "17": "f6",
  "18": "f7",
  "19": "f8",
  "20": "f9",
  "21": "f10",
  "23": "f11",
  "24": "f12",
};
const FUNCTION_KEY_BY_CSI_FINAL: Readonly<Record<string, string>> = {
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};
const FUNCTION_KEY_TILDE_EVENT = /^\x1b\[(\d+);(\d+)(?::([123]))?~$/;
const FUNCTION_KEY_LETTER_EVENT = /^\x1b\[1;(\d+)(?::([123]))?([PQRS])$/;
/**
 * Packets that NAME one of the function keys these tables cover, whatever event
 * digits they claim: a tilde packet carrying a modifier field, an event-type
 * suffix, or both, and any P/Q/S packet. The bare `CSI <code>~` spelling stays
 * outside the tilde families because it is the legacy function-key packet the
 * public matcher has always owned, and `ESC O P` never enters either family.
 * Event digits and codes are deliberately unbounded here — the public matcher
 * parses a code numerically, so `CSI 020;…~` names the same key there — while
 * the strict acceptance parser above stays literal. A packet that parser
 * rejects is never claimed as a chord, whatever a native matcher version makes
 * of it.
 */
const FUNCTION_KEY_TILDE_EVENT_FAMILY = /^\x1b\[(\d+)(?:;\d+)?:\d+~$/;
const FUNCTION_KEY_TILDE_MODIFIER_FAMILY = /^\x1b\[(\d+);\d+~$/;
const FUNCTION_KEY_LETTER_FAMILY = /^\x1b\[(?:1;\d+)?(?::\d+)?([PQRS])$/;
const PATH_FIELD_MAX_CODEPOINTS = 2048;
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const DEFAULT_FORM_HINTS = {
  submit: "enter",
  cancel: "esc",
  complete: "tab",
  clear: "ctrl+c",
  externalEditor: "ctrl+g",
};

/**
 * Fixed, bounded notices for a remote New submission this side refuses BEFORE
 * anything is sent. They describe only what is known locally: the form that was
 * not the written one, a destination that is no longer connected, and an owner
 * run that was never observed. No dialog, path, exception text, reconnect,
 * regrant, or retry is claimed or offered.
 */
export const CREATE_ON_PEER_UNWRITTEN_NOTICE =
  "That New session form is not the displayed form; nothing was sent";
export const CREATE_ON_PEER_TARGET_CHANGED_NOTICE =
  "That destination is disconnected or gone; nothing was sent";
export const CREATE_ON_PEER_NO_RUN_NOTICE =
  "That destination's owner run was not observed; nothing was sent";
export const CREATE_ON_PEER_OTHER_RUN_NOTICE =
  "The remote host reported a different owner run; nothing was selected";
export const CREATE_ON_PEER_UNCERTAIN_NOTICE =
  "UNCERTAIN: the remote create may have been handed off; outcome unknown";
/**
 * The fixed, bounded notice for a deliberate New whose noncreating workspace
 * was positively missing before any row existed (issue #919): nothing was
 * started, created, listed, or remembered. It names no path and no exception.
 */
export const CREATE_MISSING_WORKSPACE_NOTICE =
  "That workspace does not exist; nothing was started";
/**
 * Fixed, bounded notices for a remote name edit this side refuses BEFORE
 * anything is sent: a row that is not the completely drawn current highlight,
 * an owner that does not offer renaming, a stale or run-replaced observation, a
 * row whose native conversation was never observed, and a form frame the writer
 * never reported written. None claims an owner outcome, a retry, a reconnect, a
 * fallback rename, or a path.
 */
export const REMOTE_EDIT_NOT_DRAWN_NOTICE =
  "Highlight a completely displayed remote session row to edit its name";
export const REMOTE_EDIT_UNSUPPORTED_NOTICE =
  "That owner does not offer remote session renaming; no rename was requested";
export const REMOTE_EDIT_TARGET_CHANGED_NOTICE =
  "That remote session is disconnected, stale, or changed; no rename was requested";
export const REMOTE_EDIT_NO_RUN_NOTICE =
  "That remote session's owner run was not observed; no rename was requested";
export const REMOTE_EDIT_NO_NATIVE_NOTICE =
  "That remote session's native conversation was not observed; no rename was requested";
export const REMOTE_EDIT_STALE_NOTICE =
  "That remote session's roster is stale; no rename was requested";
export const REMOTE_EDIT_UNWRITTEN_NOTICE =
  "That rename form is not the displayed form; nothing was sent";
export const REMOTE_EDIT_CHANGED_NOTICE =
  "That remote session changed; reopen Edit before renaming";
export const REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE =
  "That owner does not offer remote Codex rename; nothing was sent";
const REMOTE_CODEX_NAME_NO_SELECTION_NOTICE =
  "That Codex selection is unavailable; no rename was requested";
export const REMOTE_NATIVE_NAME_NOT_DRAWN_NOTICE =
  "Highlight a completely displayed native remote row to open Edit";
export const NATIVE_REMOTE_PROVIDER_UNAVAILABLE_NOTICE =
  "That destination does not offer native sessions; choose Local or Pi";
/**
 * A Provider line this host offers but this pane cannot fit was never drawn, so it
 * is not part of what the writer committed. A native submission therefore says so
 * instead of riding a frame that showed no provider at all.
 */
export const NATIVE_PROVIDER_NOT_DRAWN_NOTICE =
  "No Provider line is drawn here; make the pane taller, then submit again";
export const CREATE_WORKSPACE_NOT_DRAWN_NOTICE =
  "Make the pane taller to show the Workspace selection";
export function createWorkspaceUnsupportedNotice(hostLabel: string): string {
  return `${hostLabel} cannot create a missing workspace directory; change Workspace or Host`;
}
export const CLONE_WORKSPACE_NOT_DRAWN_NOTICE =
  "Enlarge the pane to show the full repository and branch/tag";
export function cloneWorkspaceUnsupportedNotice(hostLabel: string): string {
  return `${hostLabel} cannot clone a Git repository; change Workspace or Host`;
}
/**
 * The fixed text of a clone request whose drawn URL or branch-or-tag text is
 * not one well-formed value. It never echoes either draft back and never
 * trims, repairs, or silently drops the operator's intent.
 */
export const CLONE_WORKSPACE_INVALID_NOTICE =
  "Git clone needs a valid HTTPS or SSH repository URL and an optional branch or tag; nothing was sent";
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
/** The one Host line of the New form names Local until the operator changes it. */
const NEW_FORM_LOCAL_HOST_LABEL = "Local";
const SAVED_HOST_PREFIX = "Host: ";
/** The New form's one provider selection line (only when the host offers one). */
const NEW_FORM_PROVIDER_LABEL = "Provider";
/** The drawn label of the default provider choice. */
const NEW_FORM_PI_PROVIDER: NewFormProviderOption = Object.freeze({ backend: "pi", label: "Pi" });
/** Drawn while the operator has to choose: nothing selected is offered by the chosen Host. */
const NEW_FORM_NO_PROVIDER_LABEL = "choose";
/** The New form's one control that creates; Enter in a text field only moves on. */
const NEW_FORM_CREATE_LABEL = "Create session";
const WORKSPACE_MODES = {
  existing: "Use existing directory",
  directory: "Create directory",
  clone: "Clone Git repository",
} as const;
type WorkspaceMode = keyof typeof WORKSPACE_MODES;
/** The Git clone choice's two plain-text field rows, in drawn order (#857). */
type CloneSlot = "cloneUrl" | "cloneBranch";
const CLONE_SLOTS: readonly CloneSlot[] = ["cloneUrl", "cloneBranch"];
/** Each clone field row's label (plain text, never a path) and byte bound. */
const CLONE_FIELD_SPECS: Readonly<Record<CloneSlot, { readonly prefix: string; readonly maxBytes: number }>> = {
  cloneUrl: { prefix: "Repository", maxBytes: CLONE_URL_MAX_BYTES },
  cloneBranch: { prefix: "Branch/tag", maxBytes: CLONE_BRANCH_MAX_BYTES },
};
/** Which New-form control or text slot owns the form's one keyboard focus. */
type NewFormFocus = "workspace" | "host" | "provider" | "mode" | "create" | CloneSlot;
// The minimum visible value area a clone field row must leave beside its
// label (#857): a row whose label consumes the pane width down to less than
// this is not a drawn field row — its text is invisible — so it counts as
// layout-suppressed, releases the keyboard, and can never authorize a submit.
const CLONE_FIELD_MIN_VALUE_WIDTH = 4;

/** Native-session card heights: title, status, background (+2 activity). */
const CARD_COLLAPSED_ROWS = 3;
const CARD_EXPANDED_ROWS = 5;
const ACTIVITY_LINES_MAX = CARD_EXPANDED_ROWS - CARD_COLLAPSED_ROWS;
/**
 * #953: the two fixed lines of a row Main is waiting to restore. The status
 * line replaces the lifecycle word, and the fixed explanation is its OWN row
 * directly under it — both collapsed and expanded, because the reason must
 * survive a collapsed card. They are complete at the production card widths
 * (35 columns, and 34 with the scrollbar lane) and never carry a conversation
 * id, a path, a pid, or any provider text.
 */
const CLAUDE_RESTORE_WAITING_STATUS = "waiting to restore";
const CLAUDE_RESTORE_WAITING_DETAIL = "  Claude still reports it open";

/**
 * #953: the ONE eligibility rule for the waiting presentation, applied to every
 * renderer and to the height count so they cannot drift. Main is the authority
 * that a row is its own automatic Claude restoration that is waiting; the
 * sidebar fails closed around that flag — a flag on a Pi or Codex row, on a row
 * this host reports as holding a live process, or on a row that already settled
 * keeps its existing card exactly, so a mis-set flag can never hide a real
 * process or dress up another provider's row.
 */
function offersClaudeRestoreWait(item: SessionStatusFacts): boolean {
  return item.restoreWaiting === true
    && item.backend === "claude"
    && item.hasLiveProcess !== true
    && item.lifecycle === "starting";
}

/**
 * #912: the dedicated Retry affordance row drawn on a flagged exact restore, local
 * or on a paired card (#922). `Retry` leads so truncation in a narrow pane can never hide the offer.
 */
const NATIVE_ROW_RETRY_AFFORDANCE = "  Retry (enter to retry)";
/**
 * #912: the same dedicated action on a flagged proved EXACT row that stopped with
 * no owned live PTY. The operator is opening that remembered conversation again, so the row says `Resume`; the emitted action, its pending
 * state, its cancellation, and its settlement are identical — only the words.
 */
const NATIVE_ROW_RESUME_AFFORDANCE = "  Resume (enter to resume)";
/** Projected remote cards add exactly one indented owner-host line under the title. */
const REMOTE_CARD_COLLAPSED_ROWS = CARD_COLLAPSED_ROWS + 1;
const REMOTE_CARD_EXPANDED_ROWS = CARD_EXPANDED_ROWS + 1;
const ACTIVITY_INPUT_MAX_CODEPOINTS = 400;
const SAVED_CAPTION_MAX_CODEPOINTS = 256;
const MAX_SAVED_QUERY_DISPLAY_CODEPOINTS = 4096;
/** Bounded recorded-workspace (cwd) display limit; the raw catalog keeps the full value for admission. */
const SAVED_WORKSPACE_MAX_CODEPOINTS = 4096;
/** Fixed reserved details-area height between the saved list and the footer. */
const SAVED_DETAILS_ROWS = 3;
/**
 * Remote Saved window sizing reuses the EXISTING metadata-lane bounds instead of
 * inventing a business limit: a request asks for at least one lane page
 * (`maxRowsPerPage`, 32) and at most one transfer's row bound
 * (`maxSnapshotRows`, 4096), otherwise the drawn list height. The owner may
 * still return a shorter honest prefix when its byte budget is reached.
 */
const REMOTE_SAVED_PAGE_ROWS = 32;
const REMOTE_SAVED_MAX_WINDOW_ROWS = 4096;
/** At most the current window and its neighbours are retained (no catalog accumulation). */
const REMOTE_SAVED_MAX_WINDOWS = 3;
const ITEM_LABEL_INPUT_MAX_CODEPOINTS = 400;
const ERROR_TEXT_MAX_CODEPOINTS = 300;
const OWNED_CODEX_RENAME_REFUSED_NOTICE = "Codex rename not sent; reopen Edit from the current row";
const ROSTER_MIN_COLS = 12;
const ROSTER_MIN_ROWS = 4;

/**
 * Insertion markers of an unfinished move, drawn in rows the roster already
 * draws. `^`/`v` sit in the destination card's OWN marker column (the same two
 * cells the selection marker uses), so they are never clipped or ellipsized at
 * any pane width and add no row, no column, and no permanent layout. `^`
 * means the moved card lands above that card, `v` below it. The end-of-list
 * marker occupies one row the list window already leaves blank below the drawn
 * cards, so it marks the real session-list end while the unchanged host action
 * rows keep their own rows above it.
 */
const INSERTION_MARKER_BEFORE = "^ ";
const INSERTION_MARKER_AFTER = "v ";
const INSERTION_MARKER_END = "v>> end of sessions";
/**
 * The #613 scrollbar glyphs, drawn in ONE terminal column inside the roster
 * pane. They are the same three glyphs the pinned Pi 1.5.0 chat scrollbar uses:
 * a light box for the track, a heavy box for an idle thumb, and a full block
 * for the thumb the operator is actually holding. The colour of each comes from
 * the host's own palette (`scrollbarTrack` / `scrollbarThumb`); the glyphs
 * themselves are not themeable and carry no meaning beyond "this is the track
 * and this is where you are in it".
 */
const SCROLLBAR_TRACK_GLYPH = "\u2502";
const SCROLLBAR_THUMB_GLYPH = "\u2503";
const SCROLLBAR_ACTIVE_THUMB_GLYPH = "\u2588";
const FORM_MIN_COLS = 24;
const FORM_MIN_ROWS = 6;
const PANE_MAX_COLS = 1000;
const PANE_MAX_ROWS = 1000;

const ENTRY_NEW_KEY = "new";
const ENTRY_QUIT_KEY = "quit";
const ENTRY_SAVED_KEY = "saved";
/** The single grouped Settings entry (#613); its submenus reuse existing panes. */
const ENTRY_SETTINGS_KEY = "settings";
const ENTRY_DIAGNOSTICS_KEY = "terminal-diagnostics";
/** Namespace of projected remote cards; never a local item id namespace. */
const REMOTE_ENTRY_KEY_PREFIX = "remote:";
/** Fixed height of the host-owned terminal diagnostics warning entry. */
const DIAGNOSTICS_ENTRY_ROWS = 3;
/**
 * Fixed height of the prominent incoming-consent band: heading, name, key
 * fingerprint, origin endpoint, remaining human window, and the review hint.
 * The band is reserved OUTSIDE the scrolling roster so it stays visible while
 * later rows are selected; it never collapses into a tiny indicator. Main also
 * reserves bounded compositor rows when a form or confirmation obscures this
 * roster notice; that notification surface grants no approval authority.
 */
const PEER_CONSENT_ALERT_ROWS = 6;
/** Bounded display copies of coordinator DTO lists (render is bounded anyway). */
const PEER_MAX_HOSTS = MAX_PEER_DESTINATIONS;
const PEER_MAX_TRUSTED_PEERS = 32;
const PEER_MAX_CONSENTS = 8;
const PEER_MAX_ROSTER_ROWS = 64;
const PEER_LABEL_MAX_CODEPOINTS = 256;
const PEER_ADDRESS_MAX_CODEPOINTS = 256;
const PEER_FINGERPRINT_MAX_CODEPOINTS = 256;
const PEER_ENDPOINT_MAX_CODEPOINTS = 512;
/** Explicit listen-port text admitted locally; the coordinator revalidates. */
const PEER_PORT_MIN = 1;
const PEER_PORT_MAX = 65535;
/**
 * Fresh-start listen suggestion shown as editable draft text
 * when a KNOWN settings snapshot has no saved listen address/port. It is a
 * local UI draft only: never written to the settings DTO or the store, never
 * sent unless the operator acts, and never substituted while settings are
 * unknown, unavailable, or unsafe.
 */
const PEER_DEFAULT_LISTEN_HOST = "*";
const PEER_DEFAULT_LISTEN_PORT = "8088";
const DIAGNOSTICS_CLEARED_NOTICE = "Terminal warning cleared; the diagnostics log was kept";
const ITEM_KEY_PREFIX = "item:";

const LIFECYCLE_VALUES: ReadonlySet<string> = new Set([
  "starting",
  "alive",
  "exited",
  "error",
]);

const HOST_RESOURCE_ROW_MAX_CODEPOINTS = 2048;

/** Never turn changed or overlong observation text into a false partial path. */
function sanitizeHostResourceRow(value: string): string {
  const sanitized = sanitizeCellText(value);
  return sanitized !== value || [...sanitized].length > HOST_RESOURCE_ROW_MAX_CODEPOINTS
    ? "! Resource row unavailable: text was changed or too long"
    : sanitized;
}

type KeyEventType = "press" | "repeat" | "release";

/** Exact, modifier-aware fallback for parameterized function-key CSI packets. */
function functionKeyEventType(data: string, key: string): KeyEventType | undefined {
  const tildeMatch = FUNCTION_KEY_TILDE_EVENT.exec(data);
  if (tildeMatch !== null) {
    if (!hasOnlyFunctionKeyLockModifiers(tildeMatch[2]) || FUNCTION_KEY_BY_TILDE_CODE[tildeMatch[1] ?? ""] !== key) {
      return undefined;
    }
    return eventTypeFromDigit(tildeMatch[3]);
  }
  const letterMatch = FUNCTION_KEY_LETTER_EVENT.exec(data);
  if (letterMatch !== null) {
    // CSI 1;1R without an event suffix is indistinguishable from a DSR cursor
    // position report; F3 remains available through its tilde form instead.
    if (letterMatch[2] === undefined && letterMatch[3] === "R") {
      return undefined;
    }
    if (!hasOnlyFunctionKeyLockModifiers(letterMatch[1]) || FUNCTION_KEY_BY_CSI_FINAL[letterMatch[3] ?? ""] !== key) {
      return undefined;
    }
    return eventTypeFromDigit(letterMatch[2]);
  }
  return undefined;
}

/** Table key for a tilde code, which the public matcher parses numerically. */
function numericTildeCode(raw: string): string {
  const numeric = Number(raw);
  return Number.isSafeInteger(numeric) ? String(numeric) : raw;
}

/** True for a packet naming a function key these host tables cover. */
function isCoveredFunctionKeyPacket(data: string): boolean {
  const tilde =
    FUNCTION_KEY_TILDE_EVENT_FAMILY.exec(data) ?? FUNCTION_KEY_TILDE_MODIFIER_FAMILY.exec(data);
  if (tilde !== null) return FUNCTION_KEY_BY_TILDE_CODE[numericTildeCode(tilde[1] ?? "")] !== undefined;
  const letter = FUNCTION_KEY_LETTER_FAMILY.exec(data);
  return letter !== null && FUNCTION_KEY_BY_CSI_FINAL[letter[1] ?? ""] !== undefined;
}

function hasOnlyFunctionKeyLockModifiers(value: string | undefined): boolean {
  const modifierValue = Number(value);
  // Public key matching ignores Caps Lock/Num Lock while preserving every
  // independent Shift/Alt/Ctrl/Super bit.
  return [1, 65, 129, 193].includes(modifierValue);
}

function eventTypeFromDigit(value: string | undefined): KeyEventType | undefined {
  switch (value) {
    case undefined:
    case "1":
      return "press";
    case "2":
      return "repeat";
    case "3":
      return "release";
    default:
      return undefined;
  }
}

/** Match one already-validated host chord, including supported F-key event packets. */
function hostKeyEventType(data: string, key: string): KeyEventType | undefined {
  const fallback = functionKeyEventType(data, key);
  if (!matchesKey(data, asHostKeyId(key)) && fallback === undefined) return undefined;
  // A packet for a covered function key is classified by this host's own parser
  // alone. The native matcher accepts spellings this contract does not define:
  // Pi 1.5 reports any event-type digit other than 2 and 3 — such as
  // `CSI 20;1:4~` — as a fresh press of that key, and Pi 1.4 recognized the
  // parameterized function-key families not at all. A packet the strict parser
  // rejects is therefore not a reserved chord and stays native input for the
  // child, exactly as before the native change.
  if (fallback === undefined && isCoveredFunctionKeyPacket(data)) return undefined;
  if (isKeyRelease(data) || fallback === "release") return "release";
  if (isKeyRepeat(data) || fallback === "repeat") return "repeat";
  return "press";
}

/** Fixed, generated display label for a normalized toggle key id. */
function toggleDisplayName(key: string): string {
  // Normalization already bounds every component; the complete validated
  // chord is preserved so the footer wrap (or truthful too-small fallback)
  // decides what fits instead of a partial, misleading label.
  const display = sanitizeCellText(key);
  return display
    .split("+")
    .map((part) => (/[a-z]/.test(part.charAt(0)) ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join("+");
}

/** Printable text of one chunk: Kitty CSI-u decoding or a single byte. */
function printableOf(data: string): string | undefined {
  const kitty = decodeKittyPrintable(data);
  if (kitty !== undefined) {
    const sanitized = sanitizeBounded(kitty, 1);
    return sanitized.length === 1 ? sanitized : undefined;
  }
  if (data.length === 1) {
    const code = data.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
      return data;
    }
  }
  return undefined;
}

/** Wrap one already-sanitized read-only row without dropping mount text. */
function wrapHostResourceRow(text: string, cols: number): string[] | undefined {
  if (text === "") return [""];
  const total = visibleWidth(text);
  const lines: string[] = [];
  let column = 0;
  while (column < total) {
    const part = sliceByColumn(text, column, cols, true);
    if (part === "") return undefined;
    const width = visibleWidth(part);
    if (width <= 0) return undefined;
    lines.push(part);
    column += width;
  }
  return lines.length > 0 ? lines : [""];
}

/**
 * Truthful card status text (the line below the title): lifecycle or
 * observed/unknown agent state, plus observed/unknown input state for live
 * rows. Unknown (null) is never rendered as if it were false.
 */
interface SessionStatusFacts {
  readonly lifecycle: SidebarItem["lifecycle"];
  readonly busy: boolean | null;
  readonly pendingInput: boolean | null;
  readonly inputSurface: boolean;
  readonly activeTasks?: number | null;
  readonly activeShells?: number | null;
  /**
   * The same declared applicability the row carries, for the SAME classification.
   * Absence is the legacy path: every category is treated as reportable, so Pi and
   * every pre-native row renders byte-for-byte as before.
   */
  readonly statusSupport?: NativeStatusSupportMap;
  readonly exitCode?: number;
  /**
   * #953: the same presentation-only waiting fact a local row carries. Absence
   * is every other card — every Pi row, every remote card, and the Network
   * activity summary — and keeps the existing status classification unchanged.
   */
  readonly restoreWaiting?: true;
  /**
   * The row's own typed backend, for the harness label and the waiting rule's
   * fail-closed guard. Absence means Pi unless `backendReported` is `false`.
   */
  readonly backend?: SessionBackend;
  /** `false` only for a remote row whose channel could not report a backend. */
  readonly backendReported?: boolean;
  /** True only while the host still owns the instance's native process handle. */
  readonly hasLiveProcess?: boolean;
}

/**
 * One independently paintable part of the truthful status row. `label` is the
 * wording before the state: the row's harness name, whose `labelRole` paints it,
 * or a neutral word the palette never paints (`input `, and `agent ` when the
 * harness was not reported). `value` is the status word a role MAY paint, and
 * `role` chooses that foreground (`null` keeps the value on the neutral canvas
 * too). `label + value` is the exact plaintext.
 */
interface CardStatusSegment {
  readonly label: string;
  readonly labelRole?: SidebarThemeRole;
  readonly value: string;
  readonly role: SidebarThemeRole | null;
}

/** The generic label of a row whose harness was never reported. */
const GENERIC_AGENT_LABEL = "agent ";

const HARNESS_LABEL_ROLES: Readonly<Record<SessionBackend, SidebarThemeRole>> = Object.freeze({
  pi: "harnessPi",
  codex: "harnessCodex",
  claude: "harnessClaude",
});

/**
 * #1132: a starting (#841) or live row's agent label is its harness name, from
 * the typed backend only. Absence means Pi, except on a remote row whose channel
 * could not report a backend: that harness is unknown, so the label stays generic
 * and unpainted.
 */
function harnessLabel(item: SessionStatusFacts): Pick<CardStatusSegment, "label" | "labelRole"> {
  if (item.backend === undefined && item.backendReported === false) return { label: GENERIC_AGENT_LABEL };
  const backend = item.backend ?? "pi";
  return { label: `${sessionBackendDisplayLabel(backend)} `, labelRole: HARNESS_LABEL_ROLES[backend] };
}

/**
 * The aggregate a row with NO applicability declaration reads as rest: Pi and
 * every pre-native row. It is deliberately unchanged, so a supported but
 * unobserved category still blocks rest exactly as it did before this native
 * foreground composition existed.
 *
 * A hosted provider row that declared its own applicability is classified by
 * `observedForegroundAtRest` instead, where that provider's background counts are
 * display facts rather than foreground facts. This helper itself is unchanged.
 *
 * This is DISPLAY ONLY. The stop/remove confirmation gate is `isCompleteIdle`, a
 * separate classification that keeps requiring every conservative ownership count
 * to be a positively observed zero: a not-applicable category is never treated as
 * zero, idle, or safe-to-stop there.
 */
function agentAtRest(item: SessionStatusFacts): boolean {
  if (item.busy !== false) return false;
  if (!isNativeCategoryUnsupported(item.statusSupport, "input") && item.pendingInput !== false) return false;
  if (!isNativeCategoryUnsupported(item.statusSupport, "tasks") && sanitizeCount(item.activeTasks) !== 0) return false;
  if (!isNativeCategoryUnsupported(item.statusSupport, "shells") && sanitizeCount(item.activeShells) !== 0) return false;
  return true;
}

/**
 * True only for a row carrying its own observer's applicability declaration. Only
 * a hosted provider row's observer declares one — the Pi status path never does,
 * and an absent declaration is documented as the unchanged legacy path — so this
 * existing source fact selects the native foreground composition below. A row
 * without a declaration keeps the legacy classification byte for byte.
 */
function hasNativeStatusDeclaration(item: SessionStatusFacts): boolean {
  return item.statusSupport !== undefined;
}

/**
 * The agent line's running claim. A positively observed busy foreground always
 * reads running, with or without background work. Positive activity-intent counts
 * keep their existing running reading for a foreground that is not positively at
 * rest (unknown, or holding an open input); beside a foreground that IS at rest
 * they are background-only work, which `backgroundOnlyWork` names instead.
 */
function foregroundRunning(item: SessionStatusFacts): boolean {
  if (item.busy === true) return true;
  const counts = (sanitizeCount(item.activeTasks) ?? 0) > 0
    || (sanitizeCount(item.activeShells) ?? 0) > 0;
  return counts && !observedForegroundAtRest(item);
}

/**
 * #1180: background-only activity, the same rule for every harness: the
 * foreground is positively at rest and at least one count the row can report is
 * an observed positive number. It holds while either category is positive, and a
 * lost or not-applicable count is never read as work.
 *
 * DISPLAY ONLY, like every claim here: it reads the activity-intent counts, and
 * `isCompleteIdle` alone remains the stop/remove gate.
 */
function backgroundOnlyWork(item: SessionStatusFacts): boolean {
  if (!observedForegroundAtRest(item)) return false;
  const positive = (category: "tasks" | "shells", count: unknown): boolean =>
    !isNativeCategoryUnsupported(item.statusSupport, category) && (sanitizeCount(count) ?? 0) > 0;
  return positive("tasks", item.activeTasks) || positive("shells", item.activeShells);
}

/** The agent line's rest claim, selected by the row's own source facts. */
function foregroundAtRest(item: SessionStatusFacts): boolean {
  return hasNativeStatusDeclaration(item) ? observedForegroundAtRest(item) : agentAtRest(item);
}

/**
 * The status row's exact text and semantic roles. Classification stays here and
 * nowhere else: the agent/lifecycle part and the input part are produced
 * independently, so `Pi running | input pending` can color both facts
 * without either one overriding the other. A label word never takes a status
 * colour: only the observed VALUE does, and the harness name has its own role.
 *
 * A category the row's observer declared unreportable renders the shared
 * not-applicable word on the neutral canvas instead of a status word: it is a
 * different fact from `unknown`, and it is never painted as if it were rest.
 */
function cardStatusSegments(item: SessionStatusFacts): CardStatusSegment[] {
  const parts: CardStatusSegment[] = [];
  // #953: a row Main is waiting to restore says exactly that, and nothing else.
  // It is not an error and not a lifecycle: the agent/input classification below
  // describes a session this host does not have yet, so no part of it is drawn
  // for a waiting row. Every other row reaches the unchanged classification.
  if (offersClaudeRestoreWait(item)) {
    return [{ label: "", value: CLAUDE_RESTORE_WAITING_STATUS, role: "statusWaiting" }];
  }
  const inputUnreportable = isNativeCategoryUnsupported(item.statusSupport, "input");
  switch (item.lifecycle) {
    case "starting":
      parts.push({ ...harnessLabel(item), value: "starting", role: "statusStarting" });
      break;
    case "alive": {
      const harness = harnessLabel(item);
      parts.push(
        isNativeCategoryUnsupported(item.statusSupport, "agent")
          ? { ...harness, value: NATIVE_STATUS_NOT_APPLICABLE_TEXT, role: null }
          : foregroundRunning(item)
            ? { ...harness, value: "running", role: "statusRunning" }
            : backgroundOnlyWork(item)
              ? { ...harness, value: "bg work", role: "statusBackground" }
              : item.pendingInput === true || item.inputSurface === true
                ? { ...harness, value: "waiting", role: "statusWaiting" }
                : foregroundAtRest(item)
                  ? { ...harness, value: "idle", role: "statusIdle" }
                  : { ...harness, value: "unknown", role: "statusUnknown" },
      );
      break;
    }
    case "exited":
      parts.push(
        typeof item.exitCode === "number"
          ? { label: "", value: `exited (code ${Math.trunc(item.exitCode)})`, role: "statusExited" }
          : { label: "", value: "exited", role: "statusExited" },
      );
      break;
    case "error":
      parts.push(
        typeof item.exitCode === "number"
          ? { label: "", value: `error (code ${Math.trunc(item.exitCode)})`, role: "statusError" }
          : { label: "", value: "error", role: "statusError" },
      );
      break;
  }
  if (item.lifecycle === "starting" || item.lifecycle === "alive") {
    parts.push(
      inputUnreportable
        ? { label: "input ", value: NATIVE_STATUS_NOT_APPLICABLE_TEXT, role: null }
        : item.pendingInput === true || item.inputSurface === true
          ? { label: "input ", value: "pending", role: "inputPending" }
          : item.pendingInput === false
            // `none` is a VALUE like `idle`: the label stays neutral and the word
            // takes the same muted, unbolded role as a positively idle agent.
            ? { label: "input ", value: "none", role: "statusIdle" }
            : { label: "input ", value: "unknown", role: "statusUnknown" },
    );
  }
  return parts;
}

/** Log the card's actual classification, never its rendered text or title. */
export function applicationStatus(item: SessionStatusFacts): NonNullable<import("./application-events").ApplicationEvent["current"]> {
  switch (cardStatusSegments(item)[0]?.role) {
    case "statusWaiting": return "waiting";
    case "statusStarting": return "starting";
    case "statusRunning": return "running";
    case "statusBackground": return "background";
    case "statusIdle": return "idle";
    case "statusExited": return "exited";
    case "statusError": return "error";
    case null: return "unsupported";
    default: return "unknown";
  }
}

/** The complete plaintext status row; this remains the single source of truth. */
function cardStatusText(item: SessionStatusFacts): string {
  return cardStatusSegments(item).map((segment) => `${segment.label}${segment.value}`).join(" | ");
}

/**
 * One independently paintable part of the honest ACTIVITY-INTENT count row.
 * Same shape and same contract as `CardStatusSegment`: `label` is the neutral
 * wording the palette never paints (`bg tasks ` / `shells `), `value` is the
 * count a role MAY paint, and `role` chooses that foreground (`null` keeps the
 * value on the neutral canvas too). Joined with `" | "`, `label + value` is the
 * exact background plaintext, so this stays the single source of truth for both
 * the painted card row and the plain Network activity summary.
 */
interface CardBackgroundSegment {
  readonly label: string;
  readonly value: string;
  readonly role: SidebarThemeRole | null;
}

/**
 * The emphasis band one OBSERVED activity-intent count is drawn with. These are
 * RPM-style ACTIVITY bands on a card that already says what it is doing: more
 * concurrent work reads hotter, up to and past the busiest bands, and the number
 * is never capped or rounded. The bands REUSE the status roles the palette
 * already owns (idle muted, running success, waiting warning) and the red of
 * `7+` is activity intensity ONLY — it is not an error, it never reclassifies
 * the row's status, notice, lifecycle, or routing, and it never makes a busy
 * card read as failed.
 */
function countEmphasisRole(count: number): SidebarThemeRole {
  if (count <= 0) return "statusIdle";
  if (count <= 2) return "statusRunning";
  if (count <= 6) return "statusWaiting";
  return "statusError";
}

/**
 * The count row's exact text and semantic roles, classified once for every
 * renderer. A missing/invalid count stays `unknown` in its existing exact
 * plaintext and takes the shared dim `statusUnknown` role, the same one
 * an unknown agent state and `input unknown` use; only an OBSERVED NUMBER takes an
 * activity band, and each of the two counts is banded independently. A category
 * the row's observer declared unreportable renders the shared not-applicable word
 * instead, also ordinary pane text and never a zero. Both labeled cells are always
 * drawn, including when neither category was observed; there is no combined
 * fallback row, and no role changes the row's text, width, or layout.
 */
function cardBackgroundSegments(item: SessionStatusFacts): CardBackgroundSegment[] {
  const tasksReportable = !isNativeCategoryUnsupported(item.statusSupport, "tasks");
  const shellsReportable = !isNativeCategoryUnsupported(item.statusSupport, "shells");
  const tasks = tasksReportable ? sanitizeCount(item.activeTasks) : null;
  const shells = shellsReportable ? sanitizeCount(item.activeShells) : null;
  return [
    tasks === null
      ? {
        label: "bg tasks ",
        value: tasksReportable ? "unknown" : NATIVE_STATUS_NOT_APPLICABLE_TEXT,
        role: tasksReportable ? "statusUnknown" : null,
      }
      : { label: "bg tasks ", value: String(tasks), role: countEmphasisRole(tasks) },
    shells === null
      ? {
        label: "shells ",
        value: shellsReportable ? "unknown" : NATIVE_STATUS_NOT_APPLICABLE_TEXT,
        role: shellsReportable ? "statusUnknown" : null,
      }
      : { label: "shells ", value: String(shells), role: countEmphasisRole(shells) },
  ];
}

/**
 * The ANSI-FREE background row text — the single source of truth for the plain
 * rows this host draws outside its palette, such as the Network activity
 * summary. It carries no escape sequence of any kind.
 */
function cardBackgroundText(item: SessionStatusFacts): string {
  return cardBackgroundSegments(item).map((segment) => `${segment.label}${segment.value}`).join(" | ");
}

/** Accepts only nonnegative safe integers; everything else is unknown. */
function sanitizeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.abs(value) // normalizes -0
    : null;
}

/**
 * The declared per-category applicability one DTO carries, as a frozen map, or
 * honest absence. A malformed declaration is dropped rather than guessed, which
 * can only ever return the row to its legacy `unknown` rendering: a copy path can
 * never invent a not-applicable claim the owner did not state.
 */
/**
 * #822: the row's callback-delivery state, or honest absence. A
 * malformed value is dropped rather than guessed; it can only hide the line.
 */
function callbackDeliveryOf(value: unknown): NativeCallbackDeliveryState | undefined {
  const read = readNativeCallbackDelivery(value);
  return read.status === "valid" ? read.value : undefined;
}

function copyCallbackDeliveryFields(value: unknown): { callbackDelivery?: NativeCallbackDeliveryState } {
  const state = callbackDeliveryOf(value);
  return state === undefined ? {} : { callbackDelivery: state };
}

function copyStatusSupportFields(value: unknown): { statusSupport?: NativeStatusSupportMap } {
  const read = readNativeStatusSupport(value);
  return read.status === "declared" ? { statusSupport: read.support } : {};
}

/**
 * The existing card status facts one remote roster DTO exposes. This adapter is
 * the only seam between a remote row and the local card renderer: the same
 * lifecycle/input/activity/unknown facts, no fabricated `SidebarItem` fields
 * (no agent dir, current file, ownership, or exit authority).
 */
function remoteSessionStatusFacts(
  row: SidebarRemoteRosterRow,
  backendReported: boolean | undefined,
): SessionStatusFacts {
  return {
    lifecycle: row.lifecycle,
    busy: row.busy,
    pendingInput: row.pendingInput,
    inputSurface: row.inputSurface,
    activeTasks: row.activeTasks,
    activeShells: row.activeShells,
    // The owner's own declaration, carried unchanged when the owner sent one.
    ...(row.statusSupport === undefined ? {} : { statusSupport: row.statusSupport }),
    ...(row.exitCode === undefined ? {} : { exitCode: row.exitCode }),
    ...(row.backend === undefined ? {} : { backend: row.backend }),
    ...(backendReported === undefined ? {} : { backendReported }),
  };
}

/** Canonical card title facts shared by local items and projected remote rows. */
interface CardTitleFacts {
  readonly label: string;
  readonly nativeSession?: { readonly name: string } | null;
  /** Absence (or `pi`) keeps the existing label/native-name title. */
  readonly backend?: SessionBackend;
  /** `false` only for a remote row whose channel could not report a backend. */
  readonly backendReported?: boolean;
  readonly lifecycle?: SidebarItem["lifecycle"];
  readonly unavailable?: boolean;
}

/**
 * #841: true when a Pi row's caption only states that no conversation title
 * exists yet, including Pi's own empty-conversation caption (and, by the same
 * rule, a stored name that is literally that text). The reporter's
 * name-unavailable caption counts only while the row is starting or alive: on a
 * finished row it is the truthful disconnected state. Card title only: the
 * reported name, Main's header, and saved captions keep the original text.
 */
function isUntitledPiCaption(caption: string, item: CardTitleFacts): boolean {
  return (caption === PI_SESSION_STARTING_LABEL && item.nativeSession == null)
    || caption === NO_MESSAGES_CAPTION
    || (caption === PI_SESSION_NAME_UNAVAILABLE_LABEL
      && (item.lifecycle === "starting" || item.lifecycle === "alive"));
}

/**
 * Canonical card title: validated native name, else the row label, else (#841) the
 * harness name while a Pi row has no title. A remote row whose owner could not
 * report its backend keeps its own caption: its harness is unknown. A native CLI
 * row is titled by the label this host owns for it and nothing else (issue
 * #277): that label IS the stable provider label until the operator captions the
 * row, and their caption afterwards. It has no Pi conversation name to show, so
 * the card can never display an invented provider conversation name or fall back
 * to Pi-flavoured text. A remembered native row that is not a live session also
 * says so in its title, so an unavailable slot can never be mistaken for a
 * working provider session.
 */
function cardTitle(item: CardTitleFacts): string {
  if (isNativeCliBackend(item.backend)) {
    const provider = sessionBackendDisplayLabel(item.backend);
    const label = item.label.trim();
    const caption = label.length > 0 ? label : provider;
    const title = item.unavailable === true || item.lifecycle === "error"
      ? `${caption} (unavailable)`
      : caption;
    return sanitizeBounded(title, ITEM_LABEL_INPUT_MAX_CODEPOINTS);
  }
  const caption = item.nativeSession?.name ?? item.label;
  const untitled = item.backendReported !== false && isUntitledPiCaption(caption, item);
  return sanitizeBounded(untitled ? sessionBackendDisplayLabel("pi") : caption, ITEM_LABEL_INPUT_MAX_CODEPOINTS);
}

/** One projected remote card's title, with the entry's own backend provenance. */
function remoteCardTitle(remote: Pick<SidebarRemoteEntry, "row" | "backendReported">): string {
  return cardTitle({
    ...remote.row,
    ...(remote.backendReported === undefined ? {} : { backendReported: remote.backendReported }),
  });
}

function requiresQuitConfirmation(item: SidebarItem): boolean {
  return (
    item.lifecycle === "starting" ||
    item.lifecycle === "alive" ||
    item.hasLiveProcess === true
  );
}

/**
 * #912, #922: the ONE eligibility rule for the dedicated exact-slot recovery, the
 * same for every backend. Main is the authority that a row's exact saved
 * conversation can be reopened, and it marks exactly those rows. The sidebar's own
 * guard keeps the offer honest about what it may draw and act on: a flagged row
 * that is live or starting keeps its existing behavior exactly, so a mis-set flag
 * can never make a live row look stopped or replace a real process.
 */
function offersNativeRowRetry(item: SidebarItem): boolean {
  return item.retryNativeRestore === true
    // Fail closed on an owned process: only a row this host positively reports
    // as holding no live PTY is offered, so the dedicated action can never be
    // aimed at a running session.
    && item.hasLiveProcess !== true
    && (item.unavailable === true || item.lifecycle === "exited");
}

/**
 * #912: the state-specific WORDING of that one dedicated recovery action. An
 * unavailable placeholder is retried; a proved stopped row is resumed/attached.
 * Both draw exactly one row and emit the same `retry-native-row` action with the
 * same pending, cancellation, and settlement semantics. The words come from item
 * state alone, so a pending request never resizes a card.
 */
function nativeRowRecoveryWords(item: SidebarItem): { readonly affordance: string; readonly notice: string } {
  return recoveryWords(item.unavailable === true ? "retry" : "resume");
}

/** The words of one recovery offer, the same on a local row and a paired card. */
function recoveryWords(recovery: SavedRowRecovery): { readonly affordance: string; readonly notice: string } {
  return recovery === "retry"
    ? { affordance: NATIVE_ROW_RETRY_AFFORDANCE, notice: "Retrying this conversation" }
    : { affordance: NATIVE_ROW_RESUME_AFFORDANCE, notice: "Opening this conversation" };
}

/**
 * The row's own bounded failure reason — its first non-empty activity line — or
 * honest absence. It is pure item state, never a width, so the number of rows a
 * flagged card draws cannot change with the pane.
 */
function rowFailureReason(item: SidebarItem): string | undefined {
  return item.activity.map((line) => sanitizeCellText(line)).find((line) => line.length > 0);
}

/**
 * #912: the first failure line of a flagged restore, in the width it actually
 * has. The full text is used whenever it fits; otherwise the subject the card
 * title already identifies is dropped so the row's whole budget carries what
 * actually went wrong instead of clipping it, and the blank prefix shrinks only
 * as far as it must (presentation, never a field) so the diagnostic words
 * themselves survive the narrowest supported pane. It is always one row.
 */
function renderNativeRestoreFailure(reason: string, cols: number, indent: string): string {
  const bounded = sanitizeBounded(reason, ACTIVITY_INPUT_MAX_CODEPOINTS);
  const full = `${indent}${bounded}`;
  if (visibleWidth(full) <= cols) return wrapRow(full, cols);
  const diagnostic = bounded.replace(/^This (?:Claude )?conversation /, "");
  const width = visibleWidth(diagnostic);
  const prefix = width + visibleWidth(indent) <= cols
    ? indent
    : " ".repeat(Math.max(0, cols - width));
  return wrapRow(`${prefix}${diagnostic}`, cols);
}

/**
 * Complete idleness, positively observed: every activity category and modal
 * input known-false or known-zero. Unknown (null) states or counts are never
 * idle. The caller already established hasLiveProcess === true. This reads the
 * conservative OWNERSHIP channel, deliberately not the displayed
 * activity-intent counts: retained cleanup/recovery work still requires
 * confirmation before a stop or removal.
 */
function isCompleteIdle(item: {
  readonly busy: boolean | null;
  readonly pendingInput: boolean | null;
  readonly inputSurface: boolean;
  readonly backgroundTasks?: number | null;
  readonly backgroundShells?: number | null;
}): boolean {
  return (
    item.busy === false &&
    item.pendingInput === false &&
    item.inputSurface === false &&
    sanitizeCount(item.backgroundTasks) === 0 &&
    sanitizeCount(item.backgroundShells) === 0
  );
}

function copyItem(item: SidebarItem): SidebarItem {
  if (typeof item !== "object" || item === null) {
    throw new Error("SidebarItem must be an object");
  }
  if (typeof item.id !== "string" || item.id.length === 0) {
    throw new Error("SidebarItem.id must be a nonempty string");
  }
  if (typeof item.lifecycle !== "string" || !LIFECYCLE_VALUES.has(item.lifecycle)) {
    throw new Error(
      `SidebarItem.lifecycle must be a known lifecycle, got ${JSON.stringify(item.lifecycle)}`,
    );
  }
  if (item.busy !== null && typeof item.busy !== "boolean") {
    throw new Error("SidebarItem.busy must be a boolean or null");
  }
  if (item.pendingInput !== null && typeof item.pendingInput !== "boolean") {
    throw new Error("SidebarItem.pendingInput must be a boolean or null");
  }
  if (typeof item.inputSurface !== "boolean") {
    throw new Error("SidebarItem.inputSurface must be a boolean");
  }
  if (item.hasLiveProcess !== undefined && typeof item.hasLiveProcess !== "boolean") {
    throw new Error("SidebarItem.hasLiveProcess must be a boolean when provided");
  }
  return {
    id: item.id,
    label: typeof item.label === "string" ? item.label : "",
    workspace: typeof item.workspace === "string" ? item.workspace : "",
    agentDir: typeof item.agentDir === "string" ? item.agentDir : "",
    lifecycle: item.lifecycle,
    ...(typeof item.hasLiveProcess === "boolean" ? { hasLiveProcess: item.hasLiveProcess } : {}),
    ...(item.unavailable === true ? { unavailable: true } : {}),
    ...(isSessionBackend(item.backend) ? { backend: item.backend } : {}),
    ...(item.retryNativeRestore === true ? { retryNativeRestore: true } : {}),
    ...(item.restoreWaiting === true ? { restoreWaiting: true } : {}),
    busy: item.busy,
    pendingInput: item.pendingInput,
    inputSurface: item.inputSurface,
    activity: Array.isArray(item.activity) ? [...item.activity] : [],
    ...(item.nativeSession === null ? { nativeSession: null }
      : item.nativeSession && isValidNativeSessionId(item.nativeSession.sessionId)
        && Number.isSafeInteger(item.nativeSession.epoch) && item.nativeSession.epoch > 0
        && isValidRenameName(item.nativeSession.name)
        ? { nativeSession: { ...item.nativeSession } }
        : {}),
    ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}),
    backgroundTasks: sanitizeCount(item.backgroundTasks),
    backgroundShells: sanitizeCount(item.backgroundShells),
    activeTasks: sanitizeCount(item.activeTasks),
    activeShells: sanitizeCount(item.activeShells),
    ...copyStatusSupportFields(item.statusSupport),
    ...copyCallbackDeliveryFields(item.callbackDelivery),
  };
}

/**
 * Bounded defensive copies of the coordinator's display DTOs. Nothing here
 * performs IO, resolves paths, or invents facts: a malformed nested entry is
 * dropped instead of being coerced into a plausible one, and absent
 * observations stay unknown (`null`).
 */
function displayObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function displayText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function displayOptionalText(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : undefined;
}

function displayBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function displayObservation(value: unknown): boolean | null {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function displayNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function displayPersistence(value: unknown): "saved" | "unsaved" | "unknown" | undefined {
  return value === "saved" || value === "unsaved" || value === "unknown" ? value : undefined;
}

function displayPort(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= PEER_PORT_MAX
    ? value
    : undefined;
}

function copyPeerSettings(value: unknown): PeerUiSettings | null {
  if (value === null || value === undefined) return null;
  const source = displayObject(value);
  if (source === undefined) return null;
  const hostingEnabled = displayBoolean(source.hostingEnabled);
  const autoReconnect = displayBoolean(source.autoReconnect);
  const bellEnabled = displayBoolean(source.bellEnabled);
  const viewerNativeInputEnabled = displayBoolean(source.viewerNativeInputEnabled);
  const remoteHistoryDeleteEnabled = displayBoolean(source.remoteHistoryDeleteEnabled);
  // Optional owner opt-in: an older/test DTO that does not carry it is never
  // treated as On, and its absence must not turn every other saved row unknown.
  const remoteReviewSettingsEnabled = source.remoteReviewSettingsEnabled === undefined
    ? undefined
    : displayBoolean(source.remoteReviewSettingsEnabled);
  // The Network opt-ins (#788) follow the same optional rule: absent or malformed
  // stays absent (drawn unavailable, never On), and never unknowns other rows.
  const bidirectionalSyncEnabled = displayBoolean(source.bidirectionalSyncEnabled);
  const relayHostsEnabled = displayBoolean(source.relayHostsEnabled);
  const allowHostRelay = displayBoolean(source.allowHostRelay);
  const interSessionCommunicationEnabled = displayBoolean(source.interSessionCommunicationEnabled);
  const bindHost = displayText(source.bindHost);
  const bindPort = source.bindPort === null ? null : displayPort(source.bindPort);
  // Every setting is a real boolean or the whole settings fact is unknown: a
  // missing flag is never displayed (or acted on) as its default. The optional
  // owner opt-in is deliberately excluded: an older DTO still shows every
  // independent setting it really carried.
  if (hostingEnabled === undefined || autoReconnect === undefined || bellEnabled === undefined
    || viewerNativeInputEnabled === undefined || remoteHistoryDeleteEnabled === undefined
    || bindHost === undefined || bindPort === undefined) return null;
  return {
    hostingEnabled,
    bindHost,
    bindPort,
    autoReconnect,
    bellEnabled,
    viewerNativeInputEnabled,
    remoteHistoryDeleteEnabled,
    ...(remoteReviewSettingsEnabled === undefined ? {} : { remoteReviewSettingsEnabled }),
    ...(bidirectionalSyncEnabled === undefined ? {} : { bidirectionalSyncEnabled }),
    ...(relayHostsEnabled === undefined ? {} : { relayHostsEnabled }),
    ...(allowHostRelay === undefined ? {} : { allowHostRelay }),
    ...(interSessionCommunicationEnabled === undefined ? {} : { interSessionCommunicationEnabled }),
  };
}

function copyPeerRosterRow(value: unknown): PeerRosterRow | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const id = displayText(source.id);
  const label = displayText(source.label);
  const workspace = displayText(source.workspace);
  const lifecycle = displayText(source.lifecycle);
  const hasLiveProcess = displayBoolean(source.hasLiveProcess);
  const inputSurface = displayBoolean(source.inputSurface);
  if (id === undefined || id.length === 0 || label === undefined || workspace === undefined
    || lifecycle === undefined || !LIFECYCLE_VALUES.has(lifecycle)
    || hasLiveProcess === undefined || inputSurface === undefined) return null;
  const nativeValue = displayObject(source.nativeSession);
  const persistence = nativeValue === undefined ? undefined : displayPersistence(nativeValue.persistence);
  const nativeSession = nativeValue === undefined ? null
    : isValidNativeSessionId(displayText(nativeValue.sessionId) ?? "")
      && Number.isSafeInteger(nativeValue.epoch) && (nativeValue.epoch as number) > 0
      && typeof nativeValue.name === "string" && nativeValue.name.length > 0
      ? {
        sessionId: nativeValue.sessionId as string,
        epoch: nativeValue.epoch as number,
        name: nativeValue.name,
        ...(persistence === undefined ? {} : { persistence }),
      }
      : null;
  return {
    id,
    label,
    workspace,
    lifecycle: lifecycle as PeerRosterRow["lifecycle"],
    hasLiveProcess,
    busy: displayObservation(source.busy),
    pendingInput: displayObservation(source.pendingInput),
    inputSurface,
    activity: Array.isArray(source.activity)
      ? source.activity.filter((line): line is string => typeof line === "string")
      : [],
    nativeSession,
    backgroundTasks: sanitizeCount(source.backgroundTasks),
    backgroundShells: sanitizeCount(source.backgroundShells),
    activeTasks: sanitizeCount(source.activeTasks),
    activeShells: sanitizeCount(source.activeShells),
    // The owner's typed backend identity, kept ONLY when the owner itself reported
    // a native CLI backend for this row. Absence, `pi`, and any foreign value stay
    // absent: a backend is never inferred from a caption, a native conversation, a
    // missing status, or this host's own configuration.
    ...(isNativeCliBackend(source.backend) ? { backend: source.backend } : {}),
    ...(source.backend === "codex" && isNativeNameSelection(source.nativeNameSelection)
      ? { nativeNameSelection: source.nativeNameSelection } : {}),
    // The owner's own applicability declaration, kept only when the owner stated
    // one. Absence stays absence, so a legacy owner's rows keep the unchanged
    // unknown rendering, and nothing here ever declares a category unreportable on
    // an owner's behalf.
    ...copyStatusSupportFields(source.statusSupport),
    // #822: the owner's callback-delivery state, only when it sent one.
    ...copyCallbackDeliveryFields(source.callbackDelivery),
    // #922: the recovery its owner confirmed, and the durable slot a recovered row keeps.
    ...(isSavedRowRecovery(source.recovery) ? { recovery: source.recovery } : {}),
    ...(displayText(source.rosterSlotId) ? { rosterSlotId: displayText(source.rosterSlotId) } : {}),
    ...(displayNumber(source.exitCode) === undefined ? {} : { exitCode: displayNumber(source.exitCode) }),
    ...(displayText(source.error) === undefined ? {} : { error: displayText(source.error) }),
  };
}

/**
 * A copied host plus the optional owner-run identity the coordinator may report
 * alongside its roster projection. Older DTOs and fakes omit it; absence and
 * `null` both mean "not observed" and never a fabricated run identity.
 */
type SidebarPeerHost = PeerUiHost & {
  readonly roster: PeerUiHost["roster"] & { readonly hostRunId?: string | null };
};

/**
 * The exact opaque owner-run id the coordinator reported for this host's row
 * projection, read with a safe optional presence/type check so an older DTO or
 * a test fake stays backward compatible. The value is returned exactly as
 * observed (never normalized, defaulted, or guessed); anything else is null.
 */
function peerHostRosterRunId(host: PeerUiHost): string | null {
  const roster = host.roster as SidebarPeerHost["roster"];
  const value = roster.hostRunId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The hosts Network destination management draws and acts on (#788): the saved
 * direct destinations when the coordinator reports them separately, otherwise
 * the logical hosts (an older coordinator's single list). Owner operations never
 * use this; they always read `hosts`.
 */
function peerManagedHosts(snapshot: PeerUiSnapshot): readonly PeerUiHost[] | null {
  return snapshot.savedHosts ?? snapshot.hosts;
}

/** A logical host with no endpoint of its own (`host: ""`, `port: 0`). */
function peerHostRouteOnly(host: PeerUiHost): boolean {
  return host.host.length === 0 && host.port === 0;
}

/**
 * Fixed text and wiring for the Network opt-in rows: the three #788 rows and
 * the #1020 inter-session communication opt-in. `scope` is optional fixed help
 * drawn on its own non-selectable line directly under the control, before any
 * activation: the longest variant that fits the pane width is used, and a row
 * whose scope cannot be drawn is incomplete and authorizes nothing. It is never
 * derived from session, host, or message data.
 */
const PEER_NETWORK_OPT_IN_TEXT: Readonly<Record<PeerOptInRowKind, {
  readonly label: string;
  readonly compact: string;
  readonly setting: "bidirectionalSyncEnabled" | "relayHostsEnabled" | "allowHostRelay"
    | "interSessionCommunicationEnabled";
  readonly command: "peer-bidirectional-sync" | "peer-relay-hosts" | "peer-allow-host-relay"
    | "peer-inter-session-communication";
  readonly scope: readonly string[] | null;
  /**
   * Optional short request notice replacing the generic one, so a narrow pane
   * keeps room for the row and its scope help after a toggle.
   */
  readonly requested: string | null;
}>> = Object.freeze({
  "toggle-bidirectional-sync": Object.freeze({
    label: "Allow bidirectional host synchronization",
    compact: "Bidirectional sync",
    setting: "bidirectionalSyncEnabled",
    command: "peer-bidirectional-sync",
    scope: null,
    requested: null,
  }),
  "toggle-relay-hosts": Object.freeze({
    label: "Relay hosts from other machines",
    compact: "Relay hosts",
    setting: "relayHostsEnabled",
    command: "peer-relay-hosts",
    scope: null,
    requested: null,
  }),
  "toggle-allow-host-relay": Object.freeze({
    label: "Allow host relay",
    compact: "Host relay",
    setting: "allowHostRelay",
    command: "peer-allow-host-relay",
    scope: null,
    requested: null,
  }),
  "toggle-inter-session-communication": Object.freeze({
    label: "Allow inter-session communication",
    compact: "Inter-session comms",
    setting: "interSessionCommunicationEnabled",
    command: "peer-inter-session-communication",
    scope: Object.freeze([
      "Only top-level sessions on this host or over connections authorized in both directions",
      "Same host or two-way authorized connections only",
      "Same host or two-way authorized",
    ]),
    requested: "Inter-session change requested",
  }),
});

/** Indent of an opt-in row's scope help line, beneath the row's own text. */
const PEER_SCOPE_HELP_INDENT = "    ";

/** Fixed scope-help variants for a Network pane row, or null when it has none. */
function peerPaneRowScope(row: PeerPaneRow): readonly string[] | null {
  return isPeerOptInRowKind(row.kind) ? PEER_NETWORK_OPT_IN_TEXT[row.kind].scope : null;
}

function copyPeerHost(value: unknown): SidebarPeerHost | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const id = displayText(source.id);
  const label = displayText(source.label);
  const host = displayText(source.host);
  const port = displayPort(source.port);
  const state = displayText(source.state);
  const fingerprint = displayOptionalText(source.fingerprint);
  const message = displayOptionalText(source.message);
  const reconnectSuppressed = displayBoolean(source.reconnectSuppressed);
  const previouslyConnected = displayBoolean(source.previouslyConnected);
  const renameSupported = displayBoolean(source.renameSupported);
  const rosterValue = displayObject(source.roster);
  const rosterState = displayText(rosterValue?.state);
  const backendReported = displayBoolean(rosterValue?.backendReported);
  const rowsValue = rosterValue?.rows;
  const rosterRun = displayOptionalText(rosterValue?.hostRunId);
  // Optional Saved description: kept only when both facts are well formed. A
  // missing or malformed value is "not supported", never a guessed capability.
  const savedValue = displayObject(source.saved);
  const savedSupported = displayBoolean(savedValue?.supported);
  const savedDeleteExposed = savedValue?.deleteExposed === null
    ? null
    : displayBoolean(savedValue?.deleteExposed);
  const saved: PeerUiHostSaved | undefined = savedSupported !== undefined && savedDeleteExposed !== undefined
    ? { supported: savedSupported, deleteExposed: savedDeleteExposed }
    : undefined;
  // Optional native-lane description: kept only when BOTH facts are well formed.
  // A missing or malformed value is "no native choice for this destination", never
  // a guessed capability and never this host's own configured targets.
  const nativeValue = displayObject(source.nativeCli);
  const nativeSupported = displayBoolean(nativeValue?.supported);
  let nativeCli: PeerUiHostNativeCli | undefined;
  if (nativeValue !== undefined && nativeSupported !== undefined) {
    const availability = nativeValue.availability === "probed" || nativeValue.availability === "unknown"
      ? nativeValue.availability
      : undefined;
    nativeCli = {
      supported: nativeSupported,
      targets: nativeSupported ? normalizeNativeCliTargets(nativeValue.targets) : [],
      // Kept only as one of its two closed values; anything else is absent (unknown).
      ...(availability === undefined ? {} : { availability }),
    };
  }
  // Optional descriptive blank Pi create support; absent or malformed stays absent.
  const createSupported = displayBoolean(source.createSupported);
  // Optional descriptive destination workspace-creation support (#493). Only a
  // well-formed boolean is kept; absent or malformed stays absent, which every
  // reader treats as NOT supported.
  const createWorkspaceSupported = displayBoolean(source.createWorkspaceSupported);
  // Optional descriptive destination Git-clone support (#857). Same rule: only
  // a well-formed boolean is kept; absent or malformed means NOT supported.
  const cloneWorkspaceSupported = displayBoolean(source.cloneWorkspaceSupported);
  // Separate Codex rename capability. Nothing is ever inferred from the roster.
  const nativeNameSupported = displayBoolean(source.nativeNameSupported);
  // Preserve the same validated owner observation used by the negotiated
  // roster. Malformed or absent observations remain unavailable, never zero.
  const hostObservation = source.hostObservation === null
    ? null
    : source.hostObservation === undefined ? undefined : parseHostObservation(source.hostObservation) ?? null;
  // Optional relay route label (#788): kept only as nonempty text. Display only.
  const relayLabel = displayText(source.relayLabel);
  if (id === undefined || id.length === 0 || label === undefined || host === undefined
    || port === undefined || state === undefined
    || fingerprint === undefined || message === undefined
    || reconnectSuppressed === undefined || previouslyConnected === undefined
    || rosterState === undefined) return null;
  if (state !== "disconnected" && state !== "connecting" && state !== "pairing"
    && state !== "connected" && state !== "retrying" && state !== "error") return null;
  if (rosterState !== "never" && rosterState !== "current" && rosterState !== "stale") return null;
  let rows: readonly PeerRosterRow[] | null = null;
  if (rowsValue !== null && rowsValue !== undefined) {
    if (!Array.isArray(rowsValue)) return null;
    const accepted: PeerRosterRow[] = [];
    for (const candidate of rowsValue.slice(0, PEER_MAX_ROSTER_ROWS)) {
      const row = copyPeerRosterRow(candidate);
      if (row !== null) accepted.push(row);
    }
    rows = accepted;
  }
  return {
    id,
    label,
    host,
    port,
    state: state as PeerUiHost["state"],
    fingerprint,
    message,
    reconnectSuppressed,
    previouslyConnected,
    roster: {
      state: rosterState,
      rows,
      // Preserved only when the coordinator actually reports a nonempty run id.
      ...(typeof rosterRun === "string" && rosterRun.length > 0 ? { hostRunId: rosterRun } : {}),
      // Display only; absent or malformed stays absent, which means reported.
      ...(backendReported === undefined ? {} : { backendReported }),
    },
    ...(saved === undefined ? {} : { saved }),
    ...(renameSupported === undefined ? {} : { renameSupported }),
    ...(createSupported === undefined ? {} : { createSupported }),
    ...(createWorkspaceSupported === undefined ? {} : { createWorkspaceSupported }),
    ...(cloneWorkspaceSupported === undefined ? {} : { cloneWorkspaceSupported }),
    ...(nativeCli === undefined ? {} : { nativeCli }),
    ...(nativeNameSupported === undefined ? {} : { nativeNameSupported }),
    ...(hostObservation === undefined ? {} : { hostObservation }),
    ...(relayLabel === undefined || relayLabel.length === 0 ? {} : { relayLabel }),
  };
}

function copyPeerTrustedPeer(value: unknown): PeerUiTrustedPeer | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const id = displayText(source.id);
  const label = displayText(source.label);
  const fingerprint = displayText(source.fingerprint);
  const hasInboundGrant = displayBoolean(source.hasInboundGrant);
  if (id === undefined || id.length === 0 || label === undefined
    || fingerprint === undefined || hasInboundGrant === undefined) return null;
  return { id, label, fingerprint, hasInboundGrant };
}

function copyPeerConsent(value: unknown): PeerUiConsent | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const id = displayText(source.id);
  const kind = displayText(source.kind);
  const label = displayText(source.label);
  const fingerprint = displayText(source.fingerprint);
  const endpoint = displayOptionalText(source.endpoint);
  const requestedAt = displayNumber(source.requestedAt);
  const expiresAt = displayNumber(source.expiresAt);
  if (id === undefined || id.length === 0 || label === undefined || fingerprint === undefined
    || endpoint === undefined || requestedAt === undefined || expiresAt === undefined) return null;
  if (kind !== "incoming" && kind !== "server-key") return null;
  return { id, kind, label, fingerprint, endpoint, requestedAt, expiresAt };
}

function displayStorageReason(value: unknown): PeerUiStorageReason | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && (PEER_UI_STORAGE_REASONS as readonly string[]).includes(value)
    ? value as PeerUiStorageReason
    : undefined;
}

function displayStorageObject(value: unknown): PeerUiStorageObject | null | undefined {
  if (value === null) return null;
  return typeof value === "string" && (PEER_UI_STORAGE_OBJECTS as readonly string[]).includes(value)
    ? value as PeerUiStorageObject
    : undefined;
}

/**
 * Validates the optional storage fact. Every field is a closed vocabulary: a
 * malformed repair description is never an offer, and a malformed fact is
 * dropped as a whole rather than half-shown.
 */
function copyPeerStorage(value: unknown): PeerUiStorage | null {
  const source = displayObject(value);
  if (source === undefined) return null;
  const platform = source.platform === "windows" || source.platform === "posix" ? source.platform : undefined;
  if (platform === undefined || !Array.isArray(source.problems)) return null;
  const problems: PeerUiStorageProblem[] = [];
  for (const candidate of source.problems.slice(0, 8)) {
    const problem = displayObject(candidate);
    const store = problem?.store === "settings" || problem?.store === "trust" ? problem.store : undefined;
    const reason = displayStorageReason(problem?.reason);
    const object = displayStorageObject(problem?.object);
    if (store === undefined || reason === undefined || object === undefined) return null;
    problems.push({ store, reason, object });
  }
  const repairSource = displayObject(source.repair);
  const state = displayText(repairSource?.state);
  let repair: PeerUiStorageRepair;
  switch (state) {
    case "none":
    case "unchecked":
    case "unsupported":
    case "nothing-to-repair":
    case "busy":
      repair = { state };
      break;
    case "blocked": {
      const target = displayStorageObject(repairSource?.target);
      const reason = displayStorageReason(repairSource?.reason);
      if (target === undefined || target === null || reason === undefined) return null;
      repair = { state, target, reason };
      break;
    }
    case "offered": {
      const generation = repairSource?.generation;
      const targetsValue = repairSource?.targets;
      if (typeof generation !== "number" || !Number.isSafeInteger(generation) || !Array.isArray(targetsValue)
        || targetsValue.length !== PEER_UI_STORAGE_OBJECTS.length) return null;
      const targets: PeerUiStorageTarget[] = [];
      for (const [index, candidate] of targetsValue.entries()) {
        const entry = displayObject(candidate);
        const target = displayStorageObject(entry?.target);
        const status = entry?.status;
        const reason = displayStorageReason(entry?.reason);
        // The fixed parent-first order is part of what the confirmation shows.
        if (target !== PEER_UI_STORAGE_OBJECTS[index] || reason === undefined
          || (status !== "absent" && status !== "protected" && status !== "repairable"
            && status !== "refused" && status !== "not-assessed")) return null;
        targets.push({ target, status, reason });
      }
      if (!targets.some((target) => target.status === "repairable")
        || targets.some((target) => target.status === "refused")) return null;
      repair = { state, generation, targets };
      break;
    }
    case "restart-required": {
      const outcome = repairSource?.outcome;
      const prior = displayBoolean(repairSource?.priorExposurePossible);
      if ((outcome !== "repaired" && outcome !== "partial") || prior === undefined) return null;
      repair = { state, outcome, priorExposurePossible: prior };
      break;
    }
    default:
      return null;
  }
  return { platform, problems, repair };
}

function copyPeerList<T>(value: unknown, max: number, copy: (entry: unknown) => T | null): readonly T[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  const accepted: T[] = [];
  for (const candidate of value.slice(0, max)) {
    const item = copy(candidate);
    if (item !== null) accepted.push(item);
  }
  return accepted;
}

/**
 * Validates and copies one attached network snapshot. A snapshot that is not
 * object-shaped is refused loudly; malformed nested rows are dropped so a
 * hostile or buggy producer cannot fabricate a host, grant, or request. A
 * `null` settings/hosts/trusted list stays `null` (unavailable/unknown), never
 * an empty list that would read as "none".
 */
function copyPeerSnapshot(value: PeerUiSnapshot): PeerUiSnapshot {
  const source = displayObject(value);
  if (source === undefined) {
    throw new Error("SidebarController.setPeerUiSnapshot expects a PeerUiSnapshot");
  }
  const revision = displayNumber(source.revision);
  const status = displayText(source.status);
  const listener = displayObject(source.listener);
  const listenerState = displayText(listener?.state);
  const listenerHost = displayOptionalText(listener?.host);
  const listenerPort = listener?.port === null || listener?.port === undefined
    ? null
    : displayPort(listener?.port);
  const listenerMessage = displayOptionalText(listener?.message);
  const identityFingerprint = displayOptionalText(source.identityFingerprint);
  const notice = displayOptionalText(source.notice);
  if (revision === undefined || status === undefined
    || (status !== "loading" && status !== "ready" && status !== "unavailable")
    || listener === undefined || listenerState === undefined
    || (listenerState !== "off" && listenerState !== "starting"
      && listenerState !== "listening" && listenerState !== "error")
    || listenerHost === undefined || listenerPort === undefined || listenerMessage === undefined
    || identityFingerprint === undefined || notice === undefined) {
    throw new Error("SidebarController.setPeerUiSnapshot expects a complete PeerUiSnapshot");
  }
  const storage = source.storage === null || source.storage === undefined ? null : copyPeerStorage(source.storage);
  return {
    revision,
    status,
    ...(storage === null ? {} : { storage }),
    settings: copyPeerSettings(source.settings),
    identityFingerprint,
    listener: {
      state: listenerState,
      host: listenerHost,
      port: listenerPort,
      message: listenerMessage,
    },
    hosts: copyPeerList(source.hosts, PEER_MAX_HOSTS, copyPeerHost),
    // Optional saved direct destinations (#788): kept only when the coordinator
    // sent a real list; absent, null, or malformed means "hosts are the saved ones".
    ...(Array.isArray(source.savedHosts)
      ? { savedHosts: copyPeerList(source.savedHosts, PEER_MAX_HOSTS, copyPeerHost) ?? [] }
      : {}),
    trustedPeers: copyPeerList(source.trustedPeers, PEER_MAX_TRUSTED_PEERS, copyPeerTrustedPeer),
    consents: copyPeerList(source.consents, PEER_MAX_CONSENTS, copyPeerConsent) ?? [],
    notice,
  };
}

function assertPaneDimension(value: number, max: number, label: "cols" | "rows"): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(
      `Sidebar render ${label} must be a safe integer between 1 and ${max}, got ${value}`,
    );
  }
}

function markerSuffixLength(value: string, marker: string): number {
  const limit = Math.min(value.length, marker.length - 1);
  for (let length = limit; length > 0; length -= 1) {
    if (value.endsWith(marker.slice(0, length))) return length;
  }
  return 0;
}

export class SidebarController {
  private toggleKey: string;
  private toggleLabel: string;
  private returnToMainKey: string;
  private returnToMainLabel: string;
  private configuredShortcuts: HostShortcutBindings;
  private readonly legacyToggleOverride: boolean;
  private readonly settingsAvailable: boolean;
  private readonly hostResourcesAvailable: boolean;
  private readonly onAction?: (action: SidebarAction) => void;
  private readonly onInvalidate?: () => void;
  private readonly workspaceBasePath: string;
  private readonly createTextField?: SidebarControllerOptions["createTextField"];
  private readonly createSavedQueryInput?: SidebarControllerOptions["createSavedQueryInput"];
  /** Main's LOCAL review-settings port; absent means no Review settings row. */
  private readonly reviewSettingsHost?: SidebarReviewSettingsHost;
  private reviewSettingsSequence = 0;
  /** The ONE open of the LOCAL review settings, while its pane is open. */
  private reviewSettingsSession: ReviewSettingsSession | undefined;
  /** The frame the last complete review-settings render drew; with a writer receipt, the only action authority. */
  private reviewSettingsCandidate: ReviewSettingsCandidate | undefined;
  private reviewSettingsTokenSequence = 1;
  /**
   * Advances whenever a screen's own view may have changed (forwarded input, a
   * component redraw request, a new screen), so an action can never use a frame
   * drawn before that change.
   */
  private reviewSettingsViewRevision = 0;
  /**
   * Cross-focus held-action fence for confirming/saving presses a review
   * screen or its text field performed: their held repeat/release is consumed
   * in every focus domain (settings, roster, Main) until released or pressed
   * afresh, so it can never act again or reach a child.
   */
  private readonly reviewSettingsHeldActions = createMenuActionFence();
  /** Result notice carried back to the Settings submenu (never a value). */
  private settingsReturnNotice: ReviewSettingsNotice | undefined;
  /**
   * The read-only reader of the settings notice the last complete render had
   * to clip (#653). It holds no action authority: while it is open neither the
   * screen nor its field is drawn, and no key it consumes reaches them.
   */
  private noticeReader: SettingsNoticeReader | undefined;
  /** The clipped notice the last complete settings render offered to read whole. */
  private noticeReaderOffer: SettingsNoticeAnchor | undefined;
  /** The reader key whose press opened or closed the reader, until its release or a fresh press. */
  private noticeReaderKeyClaim: string | undefined;
  /** Rows of notice text the last reader frame showed: its page size. */
  private noticeReaderPage = 1;
  /**
   * The pane the reader just returned to: until Main's writer acknowledges a
   * complete frame of it, every key event (and any paste begun meanwhile) is consumed; after
   * that only fresh presses act, and a repeat only of a key freshly pressed on
   * the presented pane, so no key pressed or held in the reader acts there.
   */
  private noticeReaderReturn: (SettingsNoticeAnchor & {
    /**
     * The exact notice reader a declined left-bar leave restored (#723): it is
     * fenced like a returned pane until Main has written a frame of it.
     */
    reader?: SettingsNoticeReader;
    /** Main's writer acknowledged a complete frame of the returned pane. */
    presented: boolean;
    /**
     * Main's writer acknowledged only the returned pane's too-small fallback,
     * which advertises Escape: a fresh Escape may cancel; nothing else acts.
     */
    cancelOnly: boolean;
    /**
     * The latest complete frame of the returned pane, offered to Main for its
     * writer receipt (the screen candidate's own token when there is one).
     * A return-only token is never a confirmation candidate.
     */
    frame: (SidebarReviewSettingsPresentation & { signature: string; drawn: boolean; cancelOnly: boolean }) | undefined;
    /** Keys freshly pressed on the re-presented pane: only their repeats pass. */
    freshKeys: Set<string>;
    /** A bracketed paste begun before the pane was presented again: discarded to its end. */
    discardingPaste: boolean;
  }) | undefined;
  /** Clock for the bounded human consent window only; never used for IO. */
  private readonly now: () => number;
  /**
   * Attached coordinator display snapshot. While it is undefined this
   * controller is exactly the legacy local sidebar: no Network menu, no
   * incoming-consent alert, and no remote rows exist at all.
   */
  private peerUiSnapshot: PeerUiSnapshot | undefined;
  /** Highlighted network-panel row key (kept across snapshot updates). */
  private peerSelectedKey: string | undefined;
  private peerPaneTop = 0;
  /** Exact rows/geometry drawn by the last complete network-panel render. */
  private peerDisplay: DisplayedPeerRows | undefined;
  /** The drawn Network opt-in highlight candidate (#788), if any. */
  private peerOptInDisplay: DisplayedPeerOptIn | undefined;
  /** Token of the opt-in candidate Main's writer actually wrote. */
  private peerOptInWrittenToken: number | undefined;
  /**
   * Bumped whenever opt-in authority is revoked (for example a terminal reflow):
   * a pointer map captured before the bump can never toggle an opt-in, even when
   * the geometry and row identities later match again.
   */
  private peerOptInPointerEpoch = 0;
  private nextPeerOptInToken = 1;
  private peerPaneError: string | undefined;
  /** Local, fixed notice describing a requested action (never claimed success). */
  private peerPaneNotice: string | undefined;
  /** Unsaved explicit listen address/port drafts; no default port is invented. */
  private peerBindHostDraft = "";
  private peerBindPortDraft = "";
  private peerBindDirty = false;
  /** Unsaved Add-destination drafts. */
  private peerAddDraft = { label: "", host: "", port: "" };
  /** True while the Add-destination field menu replaces the network rows. */
  private peerAddMenuOpen = false;
  /**
   * Frozen destination whose address is being edited, captured from the row the
   * operator activated: its id plus the exact saved endpoint the form drew. A
   * later snapshot never retargets it, and the emitted command carries that
   * endpoint so the coordinator can refuse a destination that changed meanwhile.
   */
  private peerEditTarget: {
    readonly hostId: string;
    readonly label: string;
    readonly host: string;
    readonly port: number;
  } | undefined;
  /** Unsaved address draft for the open destination edit; address only. */
  private peerEditHostDraft = "";
  /** True while the destination address-edit menu replaces the network rows. */
  private peerEditMenuOpen = false;
  private peerFieldTarget: { readonly purpose: PeerFieldPurpose } | undefined;
  /** Frozen destination-removal target; later snapshots never retarget it. */
  private peerRemoveTarget: { readonly hostId: string; readonly label: string; readonly endpoint: string } | undefined;
  /** Frozen receiving-revocation target; independent of the outgoing direction. */
  private peerRevokeTarget: { readonly peerId: string; readonly label: string; readonly fingerprint: string } | undefined;
  /** True only while the complete remove/revoke warning was drawn. */
  private peerConfirmDisplayed = false;
  /** Latched incoming consent identity; never replaced in place by a newer request. */
  private peerConsentLatch: PeerConsentLatch | undefined;
  private peerConsentChoice: "approve" | "deny" = "deny";
  /** Current candidate consent frame (identity + decision + geometry). */
  private peerConsentDisplay: DisplayedPeerConsent | undefined;
  /** True only while the last render drew this exact complete consent dialog. */
  private peerConsentRendered = false;
  /** Token Main reported as actually written; the ONLY decision authority. */
  private peerConsentWrittenToken: number | undefined;
  private peerConsentTokenSequence = 1;
  /** Bounded local notice shown inside the consent dialog (never a decision). */
  private peerConsentLocalNotice: string | undefined;
  /** Frozen storage-repair confirmation target; never retargeted in place. */
  private peerRepairLatch: PeerRepairLatch | undefined;
  private peerRepairChoice: "repair" | "cancel" = "cancel";
  /** Current candidate repair frame (latch + choice + geometry + control rows). */
  private peerRepairDisplay: DisplayedPeerRepair | undefined;
  /** True only while the last render drew this exact complete repair dialog. */
  private peerRepairRendered = false;
  /** Token Main reported as actually written; the ONLY repair authority. */
  private peerRepairWrittenToken: number | undefined;
  private peerRepairTokenSequence = 1;
  private peerRepairLocalNotice: string | undefined;
  private savedQueryInput?: SidebarSavedQueryInput;
  private formField?: SessionHostTextField;
  /** The form field's drawn region from the last complete form render (#714). */
  private formTextFieldDisplays: readonly DisplayedFormTextField[] = [];
  /** The Saved query's drawn row from the last complete picker render (#714). */
  private savedQueryDisplay: DisplayedSavedQuery | undefined;
  /** The review-settings screen's drawn rows from the last complete render (#653, #714). */
  private reviewSettingsScreenDisplay: DisplayedReviewSettingsScreen | undefined;
  /**
   * The Review-settings list press Main is holding to completion (#723). The
   * press was authorized against one WRITTEN frame; only that press's own
   * highlight or the list's own recentering may follow it, so the record binds
   * the open, screen, component, geometry, and the view revision the press left
   * behind. Any unrelated change retires it.
   */
  private reviewSettingsPointer: ReviewListPress | undefined;
  /**
   * The wheel burst this route is currently authorizing (#723): a revision span
   * rooted in the WRITTEN frame that admitted the first notch and extended only
   * by the notches this route accepted. It is the only view drift a wheel may
   * run against, and it says nothing about a press, a caret, a confirmation, or
   * a save, which keep requiring the exact written frame.
   */
  private reviewSettingsWheelBurst: {
    readonly origin: DisplayedReviewSettingsScreen;
    readonly through: number;
  } | undefined;
  private formMatchesCancel: (data: string) => boolean = (data) => matchesKey(data, "escape");
  /** Effective native submit-key matcher for the current form field. */
  private formMatchesSubmit: (data: string) => boolean = (data) => matchesKey(data, "enter");
  /**
   * The exact canonical key id of the field input currently being handled,
   * captured only while it synchronously submits the New form. This
   * distinguishes which configured submit binding actually fired when several
   * keys are bound to `tui.input.submit`.
   */
  private formInputSubmitKey: KeyId | undefined;
  private formPasteActive = false;
  private formPasteCarry = "";
  private formHints = DEFAULT_FORM_HINTS;
  private formNotice: string | undefined;
  private formGeneration = 0;
  private formKindValue: SidebarFormKind | undefined;
  private hostResourcesView: HostResourcesView | undefined;
  /** True while this pane owns the shared targeted-screen transaction. */
  private hostResourcesTransaction = false;
  /** True while the targeted loop's host chooser is open over Host resources. */
  private hostResourcesPickerActive = false;
  private hostResourcesReturn:
    | { readonly kind: "settings" | "roster"; readonly settingsPaneReturn?: boolean }
    | undefined;
  /** The open form-slot pane. */
  private get formKind(): SidebarFormKind | undefined {
    return this.formKindValue;
  }
  /**
   * Leaving the review-settings pane for ANY other pane (or none) ends its open
   * (#653): every outstanding screen/edit promise settles as a cancel, so the
   * shared transaction discards its draft and nothing late can act.
   */
  private set formKind(next: SidebarFormKind | undefined) {
    const previous = this.formKindValue;
    this.formKindValue = next;
    // A notice reader belongs to the pane that offered it.
    if (previous !== next) {
      this.noticeReader = undefined;
      this.noticeReaderOffer = undefined;
      this.noticeReaderReturn = undefined;
    }
    if (previous === "review-settings" && next !== "review-settings") this.abortReviewSettings();
    if (previous === "host-resources" && next !== "host-resources") {
      if (this.hostResourcesTransaction) {
        this.hostResourcesTransaction = false;
        this.hostResourcesPickerActive = false;
        this.abortReviewSettings();
      }
      this.retireHostResourcesRequest();
    }
  }
  /**
   * The New form's one Host choice. It is Local at every form opening and is
   * never carried across forms; `label` is a bounded display copy remembered
   * for a destination a later observation stopped listing, and it is never
   * identity — the saved `hostId` (plus the DTO's exact owner run) is.
   */
  private newFormHost:
    | { readonly kind: "local" }
    | { readonly kind: "remote"; readonly hostId: string; readonly label: string } = { kind: "local" };
  /** True only while the New form's Host line owns the form's keyboard focus. */
  private formHostFocused = false;
  /**
   * True only while the New form's Provider line owns the form's keyboard focus
   * (the control is only reachable when the host offered native targets).
   */
  private formProviderFocused = false;
  /**
   * True only while the last complete New-form render had no row to spare for
   * the Provider line this host offers. A control the operator cannot see must
   * not hold the form's one keyboard focus, so this gates both acquiring and
   * keeping it. A freshly opened form starts unsuppressed: nothing is on screen
   * yet, and a keystroke batch delivered before the first render must keep the
   * exact focus ring it had before native provider hosting.
   */
  private formProviderRowSuppressed = false;
  // Preserve the operator's choice across host changes, even when unsupported.
  private workspaceMode: WorkspaceMode = "existing";
  private get newFormCreateWorkspace(): boolean { return this.workspaceMode === "directory"; }
  private get newFormCloneWorkspace(): boolean { return this.workspaceMode === "clone"; }
  private formModeFocused = false;
  /** True only while the New form's Create session button owns the form's keyboard focus. */
  private formCreateFocused = false;
  /** True while the last render had no room for the form: an unseen button never creates. */
  private formCreateSuppressed = false;
  private formCreateDisplay: DisplayedFormCreateRow | undefined;
  /** The searchable Host list, while it is open over the New form. */
  private formHostPicker: FormHostPicker | undefined;
  private formHostPickerDisplay: DisplayedFormHostPicker | undefined;
  private formHostPickerSequence = 1;
  private formModeRowSuppressed = false;
  private formModeDisplay: DisplayedWorkspaceMode | undefined;
  // Clearing Clone still needs a written frame showing the new choice.
  private cloneWasSelected = false;
  /**
   * Which text slot the open New form's keyboard currently owns: the workspace
   * editor by default, a Git clone field while the operator has Tabbed or
   * clicked into one. Only one field is live at a time.
   */
  private newFormActiveSlot: "workspace" | CloneSlot = "workspace";
  /**
   * Per Git clone slot: the live field (created only while the choice is
   * selected), its draft (kept across refusals and mode changes), and whether this
   * render could not draw its row.
   */
  private readonly cloneInputs: Record<CloneSlot, { field?: SessionHostTextField; draft: string; suppressed: boolean }> = {
    cloneUrl: { draft: "", suppressed: false },
    cloneBranch: { draft: "", suppressed: false },
  };
  /** Generation guard for the clone fields' own callbacks. */
  private cloneFieldGeneration = 0;
  /**
   * One bracketed-paste stream being buffered WHOLE in the Sidebar before any
   * of it reaches a Git clone field: the shared editor latches into paste
   * mode once it sees an opener, so a fragment handed to it and a swallowed
   * closer would wedge the editor (#857 review). The field captured at the
   * open is the only delivery target; if it is gone, replaced, hidden, or a
   * clone request has gone pending by the time the stream completes, the
   * whole paste is dropped.
   */
  private clonePaste?: {
    readonly field: SessionHostTextField | undefined;
    readonly limit: number;
    packet: string;
    overflow: boolean;
  };
  /**
   * The New form's one provider selection, exactly as drawn. It is Pi at EVERY
   * form opening, exactly like the Host line is Local, and `undefined` when the
   * operator has to choose. `reconcileNewFormProvider` alone changes it when
   * availability changes, so the drawn and the submitted choice are one value.
   */
  private newFormProvider: NewFormProviderOption | undefined = NEW_FORM_PI_PROVIDER;
  /** How this form last changed that selection itself; drawn beside any other error. */
  private newFormProviderNotice: string | undefined;
  /** The last refusal to create with that selection, so settling it can clear it. */
  private newFormProviderRefusal: string | undefined;
  /** True once this form changed the selection itself: from then on only a written form creates. */
  private newFormProviderReselected = false;
  /**
   * The native provider targets Main supplied for this host, already sanitized.
   * An empty list means this host offers no native session at all, so the New
   * form draws no Provider line. With fresh native targets this is only the
   * display projection of the latest settled probe for the open Local form; it
   * is never an availability authority.
   */
  private nativeCliTargets: readonly SidebarNativeCliTarget[];
  /** Main-owned fresh native choices; see {@link SidebarControllerOptions.freshNativeTargets}. */
  private readonly freshNativeTargets: boolean;
  private readonly cloneWorkspaceSupported: boolean;
  private newFormNativeRefreshSequence = 0;
  /**
   * The one native check of the open form's chosen Host. It belongs to the exact
   * owner run last observed when it was asked (null for Local, or without one), so a
   * replaced run is checked once like a newly chosen Host, and a failed check is
   * that run's answer: nothing here asks again for the same run.
   */
  private newFormNativeCheck: {
    readonly refreshId: number;
    readonly hostRunId: string | null;
    readonly state: "pending" | "answered" | "failed";
  } | undefined;
  /** The Host line the last complete New-form render drew, or undefined. */
  private formHostDisplay: DisplayedFormHostRow | undefined;
  private formProviderDisplay: DisplayedFormProviderRow | undefined;
  /** The New-form frame the last complete render drew (writer receipt pending). */
  private createFormCandidate: CreateFormCandidate | undefined;
  private createFormTokenSequence = 1;
  /** The REMOTE Edit frame the last complete render drew (writer receipt pending). */
  private editFormCandidate: EditFormCandidate | undefined;
  private editFormTokenSequence = 1;
  /** The Host shortcuts editor: its draft, active field, validation, and drawing. */
  private readonly shortcutPane: ShortcutPane;
  private pendingShortcutSave: { readonly requestId: number } | undefined;
  /** Why the stored shortcuts need correcting; kept until a save succeeds. */
  private shortcutWarning: string | undefined;
  /** Saved logging defaults, as Main last reported them; undefined offers no editor. */
  private loggingSettings: LoggingSettings | undefined;
  /** The Logging editor: its draft, focus, drawn rows, and outstanding save. */
  private readonly loggingPane: LoggingPane;
  /**
   * The application-owned appearance (#613). It is the host's own choice: it
   * never reads, follows, or writes Pi's theme, and it changes nothing outside
   * the panes this module draws.
   */
  private themeId: SidebarThemeId = DEFAULT_SIDEBAR_THEME;
  private palette: SidebarPalette = sidebarPaletteFor(DEFAULT_SIDEBAR_THEME);
  /** One bounded notice about the stored appearance (read refusal or save failure). */
  private themeNoticeValue: string | undefined;
  /** The Theme picker's selection, drawn rows, and outstanding save. */
  private readonly themePane: ThemePane;
  /** Highlighted row of the Settings submenu (one of the SettingsRowKey ids). */
  private settingsSelectedKey: string | undefined;
  /** Exact rows/geometry drawn by the last complete Settings-submenu render. */
  private settingsDisplay: DisplayedSettingsRows | undefined;
  /**
   * True only while the open sub-pane (Theme, Network, or Host shortcuts) was
   * entered FROM the Settings submenu, so its Back returns through Settings
   * instead of straight to the roster. A programmatic `openPeerMenu()` is not
   * entered from Settings and keeps its existing direct-to-roster behavior.
   */
  private settingsPaneReturn = false;
  /** Outstanding saved-conversation listing request (issue 323). */
  private pendingSavedList: { readonly requestId: number } | undefined;
  /** Deliberate saved-open in flight; late results are fenced by requestId. */
  private pendingSavedOpen: { readonly requestId: number } | undefined;
  /** #922: the one paired-host recovery whose settlement may still open its row here. */
  private pendingRemoteRecovery:
    | { readonly requestId: number; readonly hostId: string; readonly hostRunId: string; readonly rowId: string }
    | undefined;
  /**
   * The ONE outstanding row-recovery intent. `kind: "resume"` is the existing
   * deliberate exited-row restart; `kind: "retry"` (#912) is the dedicated Retry
   * of one exact flagged row. Both share this single slot on purpose:
   * at most one recovery request can be outstanding across the whole roster, so a
   * held key, a second Enter, or a second click can never stack a second request
   * for the same row or race a retry against a resume.
   */
  private pendingRowResume:
    | { readonly requestId: number; readonly id: string; readonly kind: "resume" | "retry" }
    | undefined;
  /**
   * #912: Main's own in-slot replacement fence for the ONE outstanding Retry.
   * `noteRowReplacement(oldId)` sets it for that request alone, because Main may
   * legitimately let the old placeholder leave its old id for the duration of its
   * manager create before the ready notification. It is carried on the pending
   * record rather than in the roster-wide fence set so it survives every interim
   * roster update of that one create, dies with the request it belongs to, and can
   * never fence a Pi exited-row resume or any other row.
   */
  private pendingRetryFence:
    | { readonly requestId: number; readonly id: string }
    | undefined;
  private savedRows: SidebarSavedRow[] = [];
  private savedPickerId: number | undefined;
  private savedQueryRevision = 0;
  private savedQueryNotice: string | undefined;
  private pendingSavedDeleteCheck: SavedDeleteContext | undefined;
  private savedDeleteTarget: SavedDeleteContext | undefined;
  private savedDeleteOperation: SavedDeleteContext | undefined;
  private savedDeleteConfirmationDisplayed = false;
  private savedDeleteConfirmationRenderToken: number | undefined;
  private nextSavedDeleteConfirmationRenderToken = 1;
  /** Held native action packets remain consumed across cancel, dismiss, or focus changes. */
  private savedActionClaims: Array<(data: string) => boolean> = [];
  private savedIssueCount = 0;
  private savedError: string | undefined;
  private savedSelectedIndex = 0;
  private savedListTop = 0;
  /**
   * The exact saved rows (id|file) fully drawn by the last valid picker render.
   * A saved-open is refused unless the highlighted tuple is in this set, so a
   * too-small fallback or an undrawn/hidden row can never be opened. Invalidated
   * on fallback, dismissal, and catalog replacement.
   */
  private displayedSavedRows: DisplayedSavedRows | undefined;
  /**
   * The Saved picker's one Host choice. Local at every opening; an ACTUAL change
   * re-mints the picker identity and clears the query and every result. `label`
   * is a bounded display copy kept for a destination a later observation stopped
   * listing; identity is the saved `hostId` plus the DTO's exact owner run.
   */
  private savedHost:
    | { readonly kind: "local" }
    | { readonly kind: "remote"; readonly hostId: string; readonly label: string } = { kind: "local" };
  /** True only while the Saved picker's Host line owns the picker's keyboard focus. */
  private savedHostFocused = false;
  /** Present exactly while the Saved Host choice is remote (closed discriminator). */
  private remoteSaved: RemoteSavedState | undefined;
  /** Remote picker frame drawn by the last complete render (writer receipt pending). */
  private savedPickerCandidate: SavedPickerCandidate | undefined;
  private savedPickerTokenSequence = 1;
  /**
   * Monotonic Saved view epoch. It only ever increases, so authority retired by
   * a selection, query, result, Host, run, or eviction change can never be
   * revived by values that later compare equal again.
   */
  private savedViewEpoch = 0;
  /** Last drawn Saved list height; sizes remote windows within the existing bounds. */
  private savedLastListRows = REMOTE_SAVED_PAGE_ROWS;
  /** Bounded notice for a failed or invalidated remote read (cleared on success). */
  private remoteSavedNotice: string | undefined;
  /** Deliberate remote Resume in flight; late results are fenced by the exact request. */
  private pendingRemoteSavedResume: RemoteSavedOperation | undefined;
  /** Remote Delete prepare awaiting the owner's answer (never a confirmation). */
  private pendingRemoteSavedDeleteCheck: RemoteSavedOperation | undefined;
  /** Frozen remote Delete target while its confirmation is open. */
  private remoteSavedDeleteTarget: RemoteSavedOperation | undefined;
  /** The confirmed remote Delete that was emitted and still awaits its outcome. */
  private remoteSavedDeleteOperation: RemoteSavedOperation | undefined;
  /** Newest live owner delete exposure Main reported for the selected host/run. */
  private remoteSavedPolicyOverlay:
    | { readonly hostId: string; readonly hostRunId: string; readonly deleteExposed: boolean | null }
    | undefined;
  private editTarget?: EditFormTarget;
  private workspaceDraft: string;
  private editDraft = "";
  private rowStore: SidebarItem[] = [];
  private entries: SidebarEntry[] = [];
  private selectedEntryKey: string | undefined = ENTRY_NEW_KEY;
  private desiredSelectionId: string | undefined;
  private _visible: boolean;
  private _focus: SidebarFocus = "main";
  /**
   * View-only observer of the host's actual active Main owner (the explicitly
   * activated live local child or remote card). Set by Main through
   * `setActiveMainOwner`/`setActiveMainOwnerKey`, never inferred from the
   * selection; it only drives the white title highlight and is cleared when
   * Main reports no owner. It never changes activation or input ownership.
   */
  private activeMainOwner_: SidebarMainOwnerKey | undefined;
  /**
   * Provenance fence for every host-claimed return chord. Retain each chord's
   * identity across successful rebinding so its repeat/release cannot leak
   * into Main under the new binding; the set is bounded by the finite accepted
   * chord vocabulary. A fresh press clears that chord's old claim.
   */
  private readonly claimedReturnToMainKeys = new Set<string>();
  /** Preserve toggle chord identity across a successful settings rebind. */
  private readonly claimedToggleKeys = new Set<string>();
  /**
   * Provenance fence for a host-owned form Escape: a fresh Escape that cancels
   * only the New or Edit form — or that the native field consumes to dismiss
   * its completion list — must not let the held key's repeat/release bubble
   * into the roster's Escape-hide or leak into the child as native input. A
   * fresh roster Escape still hides (existing semantics).
   */
  private formEscapeClaimed = false;
  /**
   * Provenance fence for the fresh submit key that submitted the New form or
   * opened a saved conversation. Success transfers input ownership to the
   * newly created child, so the held key's repeat/release must not be replayed
   * into that child as native input; a later fresh press of that key in Main is
   * ordinary native input. The matcher is captured at submission time so it
   * survives the field teardown that follows a successful completion.
   */
  private formSubmitClaim: ((data: string) => boolean) | undefined;
  private pendingCreate:
    | {
        readonly requestId: number;
        /**
         * Present (only ever `true`) when this submission deliberately asked the
         * destination to create a missing workspace directory (#493), local or
         * remote. Every last-instant proof compares it with the form's CURRENT
         * selector, so a request can never be re-proved for the other intent.
         */
        readonly createWorkspace?: WorkspaceCreation;
        /** Frozen remote target facts; absent for a local `create`. */
        readonly peer?: {
          readonly formGeneration: number;
          readonly renderToken: number;
          readonly hostId: string;
          readonly hostRunId: string;
          readonly workspace: string;
          /** Present only for an explicit native remote submission. */
          readonly backend?: NativeCliBackend;
          /** The exact owner-advertised target id, never a local configured id. */
          readonly targetId?: string;
        };
      }
    | undefined;
  /**
   * The one outstanding rename request. A REMOTE rename adds no parallel copy of
   * the target, native tuple, frame ids, or name: remote-ness comes from
   * `editTarget.kind`, the drawn frame is the existing receipt candidate, and
   * Main holds the immutable submitted action it compares against the current
   * canonical state through `renameOnPeerStillCurrent`.
   */
  private pendingRename: { readonly requestId: number } | undefined;
  /** Explicit confirmation purpose: quit the host or stop one owned session. */
  private confirmPurpose:
    | "quit"
    | "stop-remove"
    | "saved-delete"
    | "peer-consent"
    | "peer-remove"
    | "peer-revoke"
    | "peer-repair"
    | "remote-close" = "quit";
  /** Frozen stop target id; later navigation never retargets the confirmation. */
  private stopRemoveTargetId: string | undefined;
  /** True only while the last render drew the complete stop warning dialog. */
  private stopConfirmDisplayed = false;
  /**
   * Frozen minimal remote-close target (owner host/run/row) plus its bounded
   * display labels. Opened only by Main after it proved the drawn highlight and
   * asked for a confirmation; later snapshots, navigation, or a newer
   * projection never retarget it.
   */
  private remoteCloseTarget: FrozenRemoteCloseTarget | undefined;
  /**
   * Monotonic confirmation generation. Every deliberate open advances it, so a
   * re-opened dialog with identical bytes is still a different decision.
   */
  private remoteCloseGeneration = 0;
  /** Candidate remote-close dialog frame (identity + generation + geometry). */
  private remoteCloseDisplay: DisplayedRemoteClose | undefined;
  /** True only while the last render drew this exact complete dialog. */
  private remoteCloseRendered = false;
  /** Token Main reported as actually written; the ONLY confirmation authority. */
  private remoteCloseWrittenToken: number | undefined;
  private remoteCloseTokenSequence = 1;
  /** Bounded local notice shown inside the remote-close dialog (never authority). */
  private remoteCloseNotice: string | undefined;
  private formError: string | undefined;
  /**
   * The roster notice band's text. Every assignment goes through the setter
   * below, so the #912 Retry-failure tag is retired by ANY other notice — a
   * host error, another row's failure, or a clear — with no change to the many
   * call sites that set a notice, and no change to what any notice renders.
   */
  private noticeErrorValue: string | undefined;
  /**
   * #912: set ONLY when `failRowResume` states the failure of one Retry
   * request, and tagged with that request's row id. The render-time exception
   * that keeps an unwrappable notice from displacing a flagged card applies
   * only while this tag still describes the notice on screen AND the
   * highlighted card is that very row. Any other notice assignment clears it.
   */
  private retryFailureNotice: { readonly rowId: string } | undefined;
  private get noticeError(): string | undefined {
    return this.noticeErrorValue;
  }
  private set noticeError(message: string | undefined) {
    this.noticeErrorValue = message;
    this.retryFailureNotice = undefined;
  }
  private nextRequestId = 1;
  private listTop = 0;
  /**
   * Main's read-only canonical order view. It is called only while rebuilding
   * entries and its result is used only as a projection input; this module keeps
   * no copy of it and no order store of its own.
   */
  private readonly getSessionOrder?: () => readonly SidebarMainOwnerKey[];
  /** True only while the keyboard move mode owns the roster's own keys. */
  private sessionMoveMode = false;
  /** The one unfinished move preview (keyboard or pointer), never a second roster. */
  private sessionMove: SessionMoveState | undefined;
  /** One in-flight session-card pointer press/drag. */
  private sessionPointer: SessionPointerState | undefined;
  /** True while a session drag owns the list's scroll window. */
  private sessionPointerScroll = false;
  /**
   * One in-flight scrollbar-thumb drag (#613): only where inside the drawn thumb
   * the press grabbed. The viewport itself stays the single `listTop`; this holds
   * no second scroll position, no target, and no order, and it is retired by a
   * render that draws no track, by a render whose content or usable range changed
   * under it, by `forgetDisplayedRoster`, and by Main when its written-map fence
   * or the outer geometry stops authorizing the gesture.
   *
   * `baseline` is the content-and-track identity captured at the press. A held
   * drag may only drive THAT range: a later frame that added, removed, reordered,
   * or resized an entry, or that painted a different track, retires the gesture
   * instead of silently aiming the old grab at rows the operator never pressed.
   * A repaint that changes only colours, the highlight, or the window position
   * leaves the baseline identical, so ordinary repaints keep the drag alive.
   */
  private scrollbarDrag: {
    readonly grabOffset: number;
    readonly baseline: string;
  } | undefined;
  /**
   * Item ids whose cards the user collapsed with Space. Cards default to
   * expanded; each card's state persists independently of the highlight.
   */
  private readonly collapsedItemIds = new Set<string>();
  /**
   * Composite entry keys of collapsed REMOTE cards. Remote expansion is keyed
   * by the composite (host, row) entry key, never by the owner row id, so two
   * hosts that expose the same opaque row id expand independently.
   */
  private readonly collapsedRemoteEntryKeys = new Set<string>();
  /**
   * Narrow resume-replacement fence: old exited placeholder ids the backend is
   * removing because their replacement child actually started. Consumed by the
   * roster update that observes the disappearance; never used for ordinary
   * vanished-row safety or explicit removals.
   */
  private readonly replacedRowIds = new Set<string>();
  /**
   * What the last roster render actually drew: the entry-order signature at
   * that time and the height of every COMPLETELY rendered entry. A too-small
   * render records no entries; hiding the pane or replacing it with a
   * form/picker/confirmation forgets the record. Selection-targeted keys
   * (Enter, edit, remove) act only on an entry present here at its current
   * height, so nothing invisible or since-changed can be activated.
   */
  private displayedRoster: DisplayedRoster | undefined;
  /** Current host-owned terminal diagnostics warning (#428); undefined hides the entry. */
  private diagnosticsWarning: TerminalDiagnosticsWarningView | undefined;

  constructor(options: SidebarControllerOptions = {}) {
    this.configuredShortcuts = normalizeHostShortcutBindings(options.configuredShortcuts ?? DEFAULT_HOST_SHORTCUTS);
    this.toggleKey = normalizeHostShortcutKey(options.toggleKey ?? this.configuredShortcuts.toggle, "toggle");
    this.returnToMainKey = normalizeHostShortcutKey(
      options.returnToMainKey ?? this.configuredShortcuts.returnToMain,
      "returnToMain",
    );
    assertHostShortcutsDistinct(this.toggleKey, this.returnToMainKey);
    this.toggleLabel = toggleDisplayName(this.toggleKey);
    this.returnToMainLabel = toggleDisplayName(this.returnToMainKey);
    this.legacyToggleOverride = options.legacyToggleOverride === true;
    this.settingsAvailable = options.settingsAvailable ?? false;
    this.hostResourcesAvailable = options.hostResourcesAvailable ?? false;
    this.loggingSettings = this.settingsAvailable ? options.logging : undefined;
    this.shortcutPane = this.createShortcutPane();
    this.loggingPane = this.createLoggingPane(options.loggingOverrides ?? {});
    this.themeId = options.theme === undefined ? DEFAULT_SIDEBAR_THEME : parseSidebarThemeId(options.theme);
    this.palette = sidebarPaletteFor(this.themeId);
    this.themeNoticeValue = options.themeNotice === undefined
      ? undefined
      : sanitizeBounded(options.themeNotice, ERROR_TEXT_MAX_CODEPOINTS);
    this.themePane = this.createThemePane();
    this.onAction = options.onAction;
    this.onInvalidate = options.onInvalidate;
    this._visible = options.initialVisible ?? true;
    this.workspaceBasePath = resolve(options.workspaceBasePath ?? "/");
    this.nativeCliTargets = normalizeNativeCliTargets(options.nativeCliTargets);
    this.freshNativeTargets = options.freshNativeTargets === true;
    this.cloneWorkspaceSupported = options.cloneWorkspaceSupported === true;
    this.createTextField = options.createTextField;
    this.createSavedQueryInput = options.createSavedQueryInput;
    this.reviewSettingsHost = options.reviewSettings;
    this.now = options.now ?? (() => Date.now());
    this.getSessionOrder = typeof options.getSessionOrder === "function"
      ? options.getSessionOrder
      : undefined;

    const suggestedWorkspace = sanitizeCellText(options.initialWorkspace ?? "");
    if (countCodePoints(suggestedWorkspace) > PATH_FIELD_MAX_CODEPOINTS) {
      throw new Error(
        `initialWorkspace exceeds the ${PATH_FIELD_MAX_CODEPOINTS}-character limit`,
      );
    }
    this.workspaceDraft = suggestedWorkspace;
    // A visible pane is an opened pane: the welcome picker (default) and a
    // supplied roster both take sidebar focus, while an explicitly hidden
    // start keeps main focus for native typing.
    this._focus = this._visible ? "sidebar" : "main";
    this.rebuildEntries();
  }

  /** Whether the sidebar pane is currently shown at all. */
  get visible(): boolean {
    return this._visible;
  }

  /** Where keyboard input currently goes. */
  get focus(): SidebarFocus {
    return this._focus;
  }

  /** Return from the roster to Main without changing its selection or visibility. */
  focusMainFromNativeClick(): boolean {
    if (!this._visible || this._focus !== "sidebar") return false;
    // An explicit return to the current conversation is a NEWER choice than an
    // outstanding Retry, so it retires that request (and only Retry: the Pi
    // exited-row resume path is unchanged) before focus changes. A later
    // settlement can then never redirect the input the operator just returned.
    if (this.pendingRowResume?.kind === "retry" || this.pendingRemoteRecovery !== undefined) this.cancelRowResume();
    this.endSessionMoveMode();
    this._focus = "main";
    this.onInvalidate?.();
    return true;
  }

  /** Currently highlighted roster item id (undefined for non-item rows). */
  get selectedId(): string | undefined {
    const entry = this.currentEntry();
    return entry !== undefined && entry.kind === "item" && entry.item !== undefined
      ? entry.item.id
      : undefined;
  }

  /** View-only: the host's actual active Main owner id (undefined when none or remote). */
  get activeMainOwnerID(): string | undefined {
    return this.activeMainOwner_?.kind === "local" ? this.activeMainOwner_.id : undefined;
  }

  /**
   * View-only: the structured actual Main owner. A remote owner never appears
   * as a local item id, and `activeMainOwnerID` stays undefined for it.
   */
  get activeMainOwnerKey(): SidebarMainOwnerKey | undefined {
    const owner = this.activeMainOwner_;
    if (owner === undefined) return undefined;
    return owner.kind === "local"
      ? { kind: "local", id: owner.id }
      : { kind: "remote", hostId: owner.hostId, hostRunId: owner.hostRunId, rowId: owner.rowId };
  }

  /** Opaque identity of the currently open Saved picker, when one owns the pane. */
  get savedPickerRequestId(): number | undefined {
    return this.formKind === "saved" || this.confirmPurpose === "saved-delete" ? this.savedPickerId : undefined;
  }

  /** Current native Input query; never copied into display rows or persisted state. */
  get savedQuery(): string {
    return this.savedQueryInput?.getValue() ?? "";
  }

  get savedQueryRevisionNumber(): number {
    return this.savedQueryRevision;
  }

  /** True only for the Saved-file confirmation; this is a placement signal, not an input-focus alias. */
  get savedDeleteConfirmationActive(): boolean {
    return this._visible && this._focus === "confirm" && this.confirmPurpose === "saved-delete";
  }

  /**
   * True while a latched consent confirmation owns confirm focus, whether or
   * not it has rendered yet. Main uses it as a placement signal for the wide
   * right-hand confirmation slot (the same shape as the Saved-delete warning);
   * it is never an input-focus alias and grants no consent authority.
   */
  get peerConsentConfirmationActive(): boolean {
    return this._visible && this._focus === "confirm" && this.confirmPurpose === "peer-consent"
      && this.peerConsentLatch !== undefined;
  }

  /**
   * True while the frozen storage-repair confirmation owns confirm focus. Like
   * the consent getter it is only a placement signal for the wide right-hand
   * confirmation slot; it never authorizes a repair.
   */
  get peerRepairConfirmationActive(): boolean {
    return this._visible && this._focus === "confirm" && this.confirmPurpose === "peer-repair"
      && this.peerRepairLatch !== undefined;
  }

  /** Opaque token for the last fully rendered Saved-delete warning candidate. */
  get savedDeleteConfirmationRenderTokenNumber(): number | undefined {
    return this.savedDeleteConfirmationRenderToken;
  }

  /**
   * True only while the frozen remote-close dialog owns confirm focus. Main uses
   * it as a state signal, never as an input or confirmation authority: a
   * confirmation additionally needs the written receipt below.
   */
  get remoteCloseConfirmationActive(): boolean {
    return this._visible && this._focus === "confirm" && this.confirmPurpose === "remote-close"
      && this.remoteCloseTarget !== undefined;
  }

  /**
   * Capture the exact current complete dialog candidate for Main's frame
   * writer, or undefined when no complete dialog candidate exists. Capturing
   * authorizes nothing by itself.
   */
  captureRemoteCloseConfirmationPresentation(): {
    readonly generation: number;
    readonly renderToken: number;
    readonly target: {
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
    };
    /** Bounded display title of the frozen target. Never part of the token. */
    readonly title: string;
  } | undefined {
    const display = this.remoteCloseDisplay;
    const target = this.remoteCloseTarget;
    if (display === undefined || target === undefined) return undefined;
    if (!this.isRemoteCloseConfirmationRenderCurrent(display.generation, display.token)) return undefined;
    return {
      generation: display.generation,
      renderToken: display.token,
      target: { hostId: target.hostId, hostRunId: target.hostRunId, rowId: target.rowId },
      title: target.title,
    };
  }

  /**
   * Whether this exact generation/render token is the complete dialog frame the
   * last render drew and is still the current one. A superseded, replaced,
   * too-small, or non-dialog frame is not current.
   */
  isRemoteCloseConfirmationRenderCurrent(generation: number, renderToken: number): boolean {
    const display = this.remoteCloseDisplay;
    const target = this.remoteCloseTarget;
    return display !== undefined && target !== undefined && this.remoteCloseRendered
      && display.generation === generation && display.token === renderToken
      && display.target === target
      && this._visible && this._focus === "confirm" && this.confirmPurpose === "remote-close";
  }

  /**
   * Grant confirmation authority only after Main's writer settles this exact
   * frame, i.e. after the operator's own terminal actually shows it.
   */
  settleRemoteCloseConfirmationRender(generation: number, renderToken: number): boolean {
    if (!this.isRemoteCloseConfirmationRenderCurrent(generation, renderToken)) return false;
    this.remoteCloseWrittenToken = renderToken;
    return true;
  }

  /** Revoke remote-close display authority before any focus, target, or geometry invalidation. */
  invalidateRemoteCloseConfirmationDisplay(): void {
    this.remoteCloseDisplay = undefined;
    this.remoteCloseRendered = false;
    this.remoteCloseWrittenToken = undefined;
  }

  /**
   * Dismiss a pending remote-close dialog without emitting anything, because
   * Main positively observed that its frozen owner target no longer exists (the
   * row was removed or the owner run was replaced). It decides nothing, sends
   * nothing, and preserves focus ownership of the roster itself.
   */
  abandonRemoteCloseConfirmation(): boolean {
    if (!this.remoteCloseConfirmationActive) return false;
    this.cancelRemoteCloseConfirmation();
    return true;
  }

  /**
   * Main's synchronous two-phase entry point for one deliberate `d`/Delete on a
   * remote card. It re-proves that the currently drawn highlight is exactly the
   * frozen request target, then either reports the direct plan (`direct`, the
   * caller performs the one owner request) or opens the written confirmation
   * (`confirmation-opened`) and returns. It never emits anything, so a request
   * that arrives here is not re-routed or duplicated.
   */
  prepareRemoteClose(
    target: {
      readonly hostId: string;
      readonly hostRunId: string | null;
      readonly rowId: string;
    },
    options: { readonly direct: boolean },
  ): "direct" | "confirmation-opened" | "refused" {
    const drawn = this.drawnRemoteCloseTarget();
    if (drawn === undefined) return "refused";
    if (target.hostRunId === null || target.hostRunId.length === 0) return "refused";
    if (drawn.hostId !== target.hostId || drawn.hostRunId !== target.hostRunId
      || drawn.rowId !== target.rowId) return "refused";
    if (options.direct) return "direct";
    this.openRemoteCloseConfirmation(drawn);
    return "confirmation-opened";
  }

  /** Revoke Saved-delete display authority before any focus, target, or geometry invalidation. */
  invalidateSavedDeleteConfirmationDisplay(): void {
    this.savedDeleteConfirmationDisplayed = false;
    this.savedDeleteConfirmationRenderToken = undefined;
  }

  /** Whether a still-current complete warning render is awaiting/has reached writer settlement. */
  isSavedDeleteConfirmationRenderCurrent(token: number): boolean {
    // The same written-warning fence covers the local target and the frozen
    // remote owner target; exactly one of them exists while the dialog is open.
    const target = this.savedDeleteTarget ?? this.remoteSavedDeleteTarget;
    return token === this.savedDeleteConfirmationRenderToken
      && this._visible && this._focus === "confirm" && this.confirmPurpose === "saved-delete"
      && target !== undefined && this.savedPickerId === target.pickerId
      && this.savedQueryRevision === target.revision;
  }

  /** Grant input authority only after Main's writer settles this exact render token. */
  settleSavedDeleteConfirmationRender(token: number): boolean {
    if (!this.isSavedDeleteConfirmationRenderCurrent(token)) return false;
    this.savedDeleteConfirmationDisplayed = true;
    return true;
  }

  /** Release the picker Input and its bounded UI rows during host shutdown. */
  disposeSavedPicker(): void {
    const wasSavedConfirmation = this.confirmPurpose === "saved-delete";
    this.clearSavedPickerState();
    this.savedError = undefined;
    this.displayedSavedRows = undefined;
    if (this.formKind === "saved") this.formKind = undefined;
    if (wasSavedConfirmation && this._focus === "confirm") this._focus = "sidebar";
  }

  /** Verify that a deletion preflight came from the exact selected displayed row. */
  isSavedDeletePreparationCurrent(
    requestId: number,
    pickerId: number,
    id: string,
    file: string,
    revision: number,
  ): boolean {
    const check = this.pendingSavedDeleteCheck;
    return this._visible && this._focus === "form" && this.formKind === "saved"
      && this.savedHost.kind === "local"
      && this.savedPickerId === pickerId && this.savedQueryRevision === revision
      && check !== undefined && check.requestId === requestId && check.pickerId === pickerId
      && check.id === id && check.file === file && check.revision === revision
      && this.savedRows[this.savedSelectedIndex]?.id === id
      && this.savedRows[this.savedSelectedIndex]?.file === file;
  }

  /** Confirmation-phase authority checked again by Main immediately before mutation. */
  isSavedDeleteConfirmationCurrent(
    requestId: number,
    pickerId: number,
    id: string,
    file: string,
    revision: number,
  ): boolean {
    const target = this.savedDeleteTarget;
    const operation = this.savedDeleteOperation;
    return this._visible && this._focus === "confirm" && this.confirmPurpose === "saved-delete"
      && this.savedDeleteConfirmationDisplayed && this.savedPickerId === pickerId
      && this.savedQueryRevision === revision
      && target !== undefined && operation !== undefined
      && target.requestId === requestId && operation.requestId === requestId
      && target.pickerId === pickerId && operation.pickerId === pickerId
      && target.id === id && operation.id === id && target.file === file && operation.file === file
      && target.revision === revision && operation.revision === revision;
  }

  /** Main has rechecked the exact row and live-child guard synchronously. */
  completeSavedDeleteCheck(requestId: number, allowed: boolean, message?: string): boolean {
    const context = this.pendingSavedDeleteCheck;
    if (!context || context.requestId !== requestId) return false;
    this.pendingSavedDeleteCheck = undefined;
    if (!this.isSavedDeletePreparationStillCurrent(context)) return false;
    if (!allowed) {
      this.savedError = sanitizeBounded(message ?? "Saved conversation is not safe to delete", ERROR_TEXT_MAX_CODEPOINTS);
      this.onInvalidate?.();
      return true;
    }
    this.invalidateSavedDeleteConfirmationDisplay();
    this.savedDeleteTarget = context;
    this.savedDeleteOperation = undefined;
    this.displayedSavedRows = undefined;
    this.confirmPurpose = "saved-delete";
    this._focus = "confirm";
    this.onInvalidate?.();
    return true;
  }

  /** Complete or refuse the one confirmed deletion while preserving the picker draft. */
  completeSavedDelete(requestId: number, message: string, refresh: boolean): boolean {
    const context = this.savedDeleteOperation;
    if (!context || context.requestId !== requestId || !this.isSavedDeleteConfirmationCurrent(
      requestId, context.pickerId, context.id, context.file, context.revision,
    )) return false;
    this.savedDeleteOperation = undefined;
    this.savedDeleteTarget = undefined;
    this.invalidateSavedDeleteConfirmationDisplay();
    this.confirmPurpose = "quit";
    this._focus = "form";
    this.savedError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    if (refresh && this.savedPickerId === context.pickerId) {
      const requestId = this.nextRequestId++;
      this.pendingSavedList = { requestId };
      this.displayedSavedRows = undefined;
      this.emit({ type: "saved-refresh", requestId, pickerId: context.pickerId });
    }
    this.onInvalidate?.();
    return true;
  }

  private isSavedDeletePreparationStillCurrent(context: SavedDeleteContext): boolean {
    return this._visible && this._focus === "form" && this.formKind === "saved"
      && this.savedHost.kind === "local"
      && this.savedPickerId === context.pickerId && this.savedQueryRevision === context.revision
      && this.savedRows[this.savedSelectedIndex]?.id === context.id
      && this.savedRows[this.savedSelectedIndex]?.file === context.file;
  }

  // --- Selected-host Saved picker: pure API for Main (remote owner). ---------
  //
  // None of these methods performs IO, sends anything, or grants authority. Main
  // feeds owner facts in and receives intents out; the owner re-checks its own
  // run, policy, and file guards on every request.

  /** The Saved picker's current Host choice, as the fresh option list describes it. */
  get savedPickerHost(): SidebarSavedPickerHost {
    const chosen = this.savedHost;
    if (chosen.kind === "local") return Object.freeze({ kind: "local" as const });
    const option = this.currentSavedHostOption();
    return Object.freeze({
      kind: "remote" as const,
      hostId: chosen.hostId,
      label: option?.label ?? chosen.label,
      hostRunId: option?.hostRunId ?? null,
      connected: option?.connected === true,
      supported: option?.supported === true,
      deleteExposed: option?.deleteExposed ?? null,
    });
  }

  /** Read-only remote picker context, or undefined unless a remote Saved picker is open. */
  savedRemoteContext(): SidebarRemoteSavedContext | undefined {
    const state = this.remoteSaved;
    const pickerId = this.savedPickerId;
    const chosen = this.savedHost;
    // The `kind` test only re-narrows the canonical choice for the compiler:
    // `remoteSavedPickerOpen()` already means a remote choice owns the pane.
    if (state === undefined || pickerId === undefined || chosen.kind !== "remote"
      || !this.remoteSavedPickerOpen()) return undefined;
    const option = this.currentSavedHostOption();
    return Object.freeze({
      pickerId,
      revision: this.savedQueryRevision,
      query: this.savedQuery,
      hostId: chosen.hostId,
      hostRunId: option?.hostRunId ?? null,
      catalogId: state.catalog?.catalogId,
      resultId: state.result?.resultId,
      total: state.result?.total,
      issueCount: state.result?.issueCount ?? 0,
      selectedIndex: this.savedSelectedIndex,
      windows: Object.freeze(state.windows.map((window) => Object.freeze({
        offset: window.offset,
        length: window.rows.length,
      }))),
      pendingReads: Object.freeze([
        ...(state.resultRead === undefined ? [] : [state.resultRead.requestId]),
        ...state.windowReads.map((read) => read.requestId),
      ]),
    });
  }

  /**
   * Accept one completed owner window for the EXACT outstanding read it answers:
   * a `saved-remote-list` (replaces catalog and result), `saved-remote-search`
   * (same catalog, replaces the result), or `saved-remote-window` (same catalog,
   * result, and total; never relists). The request must still belong to this
   * picker, query revision, destination, and owner run. A refused reply retires
   * its request and changes nothing else; nothing is retried. Only bounded
   * windows of the current result are retained.
   */
  completeRemoteSavedWindow(requestId: number, facts: SidebarRemoteSavedWindowFacts): boolean {
    const state = this.remoteSaved;
    if (state === undefined || !this.remoteSavedPickerOpen()) return false;
    const intent = state.resultRead?.requestId === requestId
      ? state.resultRead
      : state.windowReads.find((candidate) => candidate.requestId === requestId);
    if (intent === undefined || intent.revision !== this.savedQueryRevision) return false;
    // The request is answered either way: a refused reply is never re-awaited.
    this.retireRemoteSavedRead(state, intent);
    if (!isOwnerSavedWindowFacts(facts) || facts.kind !== "window"
      || facts.entries.length > REMOTE_SAVED_MAX_WINDOW_ROWS) {
      this.remoteSavedNotice = "The remote Saved list reply was not usable; nothing was changed";
      this.onInvalidate?.();
      return false;
    }
    if (facts.hostRunId !== intent.hostRunId) {
      this.remoteSavedNotice = REMOTE_SAVED_OTHER_RUN_NOTICE;
      this.onInvalidate?.();
      return false;
    }
    const option = this.currentSavedHostOption();
    if (!this.remoteSavedHostUsable(option) || option.hostRunId !== intent.hostRunId) return false;
    if (intent.kind === "search" && facts.catalogId !== intent.catalogId) return false;
    if (intent.kind === "window") {
      const catalog = state.catalog;
      const result = state.result;
      if (catalog === undefined || result === undefined
        || catalog.catalogId !== intent.catalogId || result.resultId !== intent.resultId
        || facts.catalogId !== catalog.catalogId || facts.resultId !== result.resultId
        || facts.total !== result.total) return false;
    }
    const rows: RemoteSavedRow[] = facts.entries.map((entry) => Object.freeze({
      entryId: entry.entryId,
      row: Object.freeze(remoteSavedDisplayRow(entry)),
    }));
    if (intent.kind !== "window") {
      state.catalog = Object.freeze({ hostRunId: facts.hostRunId, catalogId: facts.catalogId });
      state.result = Object.freeze({ resultId: facts.resultId, total: facts.total, issueCount: facts.issueCount });
      state.windows = [];
      state.windowReads = [];
      // Existing query behaviour: the absolute selection is kept and only
      // clamped when the new result is shorter (Host changes reset it to 0).
      if (this.savedSelectedIndex >= facts.total) this.savedSelectedIndex = Math.max(0, facts.total - 1);
      // A new owner result is a new view, even if the owner reused handles.
      this.retireSavedViewAuthority();
    }
    if (rows.length > 0) this.addRemoteSavedWindow(state, { offset: facts.offset, rows });
    this.remoteSavedNotice = undefined;
    this.displayedSavedRows = undefined;
    // A positive reply may leave the selection (or the drawn rows) uncached; one
    // bounded follow-up window is a new read, never a retry of this one.
    if (rows.length > 0) this.requestRemoteSavedCoverage();
    this.onInvalidate?.();
    return true;
  }

  /** Retire one outstanding remote read with a bounded notice; nothing is retried. */
  failRemoteSavedRead(requestId: number, message: string): boolean {
    const state = this.remoteSaved;
    if (state === undefined || !this.remoteSavedPickerOpen()) return false;
    const intent = state.resultRead?.requestId === requestId
      ? state.resultRead
      : state.windowReads.find((candidate) => candidate.requestId === requestId);
    if (intent === undefined) return false;
    this.retireRemoteSavedRead(state, intent);
    this.remoteSavedNotice = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    this.onInvalidate?.();
    return true;
  }

  /**
   * The remote picker frame the last complete render drew, for Main's writer.
   * Undefined for a Local picker, a too-small/covered/hidden frame, or a frame
   * that is no longer current. Capturing authorizes nothing by itself.
   */
  captureSavedPickerPresentation(): SidebarSavedPickerPresentation | undefined {
    const candidate = this.savedPickerCandidate;
    return candidate !== undefined && this.remoteSavedCandidateCurrent(candidate)
      ? candidate.presentation
      : undefined;
  }

  /** Whether this token is still the current complete remote picker frame. */
  isSavedPickerRenderCurrent(renderToken: number): boolean {
    const candidate = this.savedPickerCandidate;
    return candidate !== undefined && candidate.token === renderToken
      && this.remoteSavedCandidateCurrent(candidate);
  }

  /**
   * Main's ACTUAL-writer receipt for this exact remote picker frame. Until it is
   * reported no Resume or Delete-prepare may be emitted from that frame; a
   * queued, held, superseded, resized, covered, or merely rendered frame never
   * becomes a receipt.
   */
  settleSavedPickerRender(renderToken: number): boolean {
    const candidate = this.savedPickerCandidate;
    if (candidate === undefined || candidate.token !== renderToken
      || !this.remoteSavedCandidateCurrent(candidate)) return false;
    candidate.written = true;
    return true;
  }

  /** Forget the drawn remote picker frame (covered, resized, hidden, or replaced). */
  invalidateSavedPickerPresentation(): void {
    this.savedPickerCandidate = undefined;
    this.savedQueryDisplay = undefined;
  }

  /**
   * Main's last-instant re-proof for one UNSUBMITTED remote entry intent: the
   * exact pending Resume, Delete-prepare, or confirmed Delete still exists with
   * every frozen handle and view epoch, still owns this picker/query/selection/
   * destination/run/result, the CURRENT written receipt it came from still
   * stands (the same written picker frame, token, and geometry for Resume and
   * Delete-prepare, which must still draw the entry; the same written
   * confirmation token for Delete), and for delete the OWNER's live exposure is
   * still on. Any invalidation, resize, re-minted dialog token, or epoch advance
   * fails it for good. It never checks a local setting and grants nothing; it
   * never cancels work the owner already accepted.
   */
  remoteSavedIntentStillCurrent(
    intent: Extract<PeerSavedUiAction, {
      readonly type: "saved-remote-resume" | "saved-remote-delete-prepare" | "saved-remote-delete";
    }>,
  ): boolean {
    const operation = intent.type === "saved-remote-resume"
      ? this.pendingRemoteSavedResume
      : intent.type === "saved-remote-delete-prepare"
        ? this.pendingRemoteSavedDeleteCheck
        : this.remoteSavedDeleteOperation;
    if (operation === undefined || operation.requestId !== intent.requestId
      || operation.pickerId !== intent.pickerId || operation.revision !== intent.revision
      || operation.hostId !== intent.hostId || operation.hostRunId !== intent.hostRunId
      || operation.catalogId !== intent.catalogId || operation.resultId !== intent.resultId
      || operation.entryId !== intent.entryId || operation.renderToken !== intent.renderToken) return false;
    if (!this._visible || this.formKind !== "saved") return false;
    if (intent.type === "saved-remote-delete") {
      const target = this.remoteSavedDeleteTarget;
      if (target === undefined || target.entryId !== operation.entryId
        || this._focus !== "confirm" || this.confirmPurpose !== "saved-delete") return false;
      // The exact written confirmation frame must still stand: any re-render,
      // geometry change, or invalidation re-mints or drops its token.
      if (!this.savedDeleteConfirmationDisplayed
        || this.savedDeleteConfirmationRenderToken !== intent.renderToken
        || !this.isSavedDeleteConfirmationRenderCurrent(intent.renderToken)) return false;
    } else {
      // The exact written picker frame (token + geometry + epoch) must still be
      // current and must still draw this exact entry.
      const candidate = this.savedPickerCandidate;
      if (this._focus !== "form" || candidate === undefined || !candidate.written
        || candidate.token !== intent.renderToken
        || !this.remoteSavedCandidateCurrent(candidate)
        || !candidate.presentation.drawn.some((row) => row.index === operation.index
          && row.entryId === operation.entryId)) return false;
    }
    if (intent.type !== "saved-remote-resume" && this.currentSavedHostOption()?.deleteExposed !== true) return false;
    return this.remoteSavedOperationOwned(operation);
  }

  /**
   * Main's QUEUED-write re-proof for one remote entry intent Main has ALREADY
   * admitted (and consumed) from its own exact actually-written receipt. It is
   * read-only and REMOTE-only, and it never admits anything by itself: a caller
   * that has not proved and consumed a written receipt must use
   * {@link remoteSavedIntentStillCurrent} instead.
   *
   * It re-proves the same semantic ownership as that admission check — the exact
   * pending operation of this kind with every frozen owner handle, the frame
   * token it was emitted from, and its view epoch; the open picker; the right
   * focus and confirmation purpose (and, for Delete, the frozen confirmation
   * target); the same picker, query revision, destination, usable run, catalog,
   * result, selection, and cached entry; and for Delete-prepare/Delete the
   * OWNER's live exposure — and deliberately ignores ONLY the per-render mutable
   * frame token currency and written flag. Those re-mint on every harmless
   * repaint (the Delete confirmation mints a new token on every render), so
   * checking them here would let an identical redraw refuse an already admitted
   * intent; Main's own geometry and lifetime epochs cover what they would add.
   */
  remoteSavedAdmittedIntentStillOwned(
    intent: Extract<PeerSavedUiAction, {
      readonly type: "saved-remote-resume" | "saved-remote-delete-prepare" | "saved-remote-delete";
    }>,
  ): boolean {
    const operation = intent.type === "saved-remote-resume"
      ? this.pendingRemoteSavedResume
      : intent.type === "saved-remote-delete-prepare"
        ? this.pendingRemoteSavedDeleteCheck
        : this.remoteSavedDeleteOperation;
    if (operation === undefined || operation.requestId !== intent.requestId
      || operation.pickerId !== intent.pickerId || operation.revision !== intent.revision
      || operation.hostId !== intent.hostId || operation.hostRunId !== intent.hostRunId
      || operation.catalogId !== intent.catalogId || operation.resultId !== intent.resultId
      || operation.entryId !== intent.entryId || operation.renderToken !== intent.renderToken) return false;
    if (!this._visible || this.formKind !== "saved") return false;
    if (intent.type === "saved-remote-delete") {
      const target = this.remoteSavedDeleteTarget;
      if (target === undefined || this._focus !== "confirm" || this.confirmPurpose !== "saved-delete") return false;
      // The confirmed operation is the frozen target plus its own request id and
      // confirmation token: every other frozen fact must still be that target's.
      if (target.pickerId !== operation.pickerId || target.revision !== operation.revision
        || target.hostId !== operation.hostId || target.hostRunId !== operation.hostRunId
        || target.catalogId !== operation.catalogId || target.resultId !== operation.resultId
        || target.entryId !== operation.entryId || target.index !== operation.index
        || target.selectedIndex !== operation.selectedIndex || target.viewEpoch !== operation.viewEpoch) return false;
    } else if (this._focus !== "form") {
      return false;
    }
    if (intent.type !== "saved-remote-resume" && this.currentSavedHostOption()?.deleteExposed !== true) return false;
    return this.remoteSavedOperationOwned(operation);
  }

  /**
   * Main's SILENT retirement of one outstanding remote read it never submitted
   * (a newer unsent read replaced it before the destination was free). The read
   * is forgotten exactly like an answered one, so the picker can request that
   * range again later instead of keeping a permanent loading hole. Nothing else
   * changes: no notice, redraw request, follow-up read, retry, or cancellation
   * claim, and a request that is not outstanding here is a no-op (`false`).
   */
  retireUnsentRemoteSavedRead(requestId: number): boolean {
    const state = this.remoteSaved;
    if (state === undefined) return false;
    const intent = state.resultRead?.requestId === requestId
      ? state.resultRead
      : state.windowReads.find((candidate) => candidate.requestId === requestId);
    if (intent === undefined) return false;
    this.retireRemoteSavedRead(state, intent);
    return true;
  }

  /**
   * Resolve one remote Resume. The OWNER created/selected its row; this side
   * selects that exact owner run/row ONLY while the exact request still owns the
   * picker (same picker, query, destination, run, catalog, result, entry, and
   * selection). A late or superseded reply finishes nothing here: it never
   * steals the pane or focus, never changes a draft or geometry, and never stops
   * or cancels anything.
   */
  completeRemoteSavedResume(requestId: number, facts: { readonly hostRunId: string; readonly rowId: string }): boolean {
    const pending = this.pendingRemoteSavedResume;
    if (pending === undefined || pending.requestId !== requestId) return false;
    this.pendingRemoteSavedResume = undefined;
    const owned = this._visible && this._focus === "form" && this.formKind === "saved"
      && this.remoteSavedOperationOwned(pending);
    if (typeof facts?.hostRunId !== "string" || facts.hostRunId !== pending.hostRunId
      || typeof facts.rowId !== "string" || facts.rowId.length === 0) {
      if (owned) {
        this.savedError = REMOTE_SAVED_OTHER_RUN_NOTICE;
        this.onInvalidate?.();
      }
      return false;
    }
    if (!owned) return false;
    this.emit({ type: "saved-remote-dismiss", pickerId: pending.pickerId, hostId: pending.hostId });
    this.savedError = undefined;
    this.clearSavedPickerState();
    this.displayedSavedRows = undefined;
    this.disposeFormField();
    this.formKind = undefined;
    this._focus = "main";
    this.emit({ type: "select-remote", hostId: pending.hostId, hostRunId: facts.hostRunId, rowId: facts.rowId });
    return true;
  }

  /** Show a bounded Resume refusal/uncertainty only while the request still owns the picker. */
  failRemoteSavedResume(requestId: number, message: string): boolean {
    const pending = this.pendingRemoteSavedResume;
    if (pending === undefined || pending.requestId !== requestId) return false;
    this.pendingRemoteSavedResume = undefined;
    if (this._focus !== "form" || this.formKind !== "saved" || this.savedPickerId !== pending.pickerId) return false;
    this.savedError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    this.onInvalidate?.();
    return true;
  }

  /**
   * The owner answered one Delete prepare. A prepare is never a confirmation:
   * only an allowed answer for the still-owned exact row opens the same written
   * confirmation dialog the local picker uses (annotated with the owner host).
   */
  completeRemoteSavedDeletePrepare(requestId: number, allowed: boolean, message?: string): boolean {
    const context = this.pendingRemoteSavedDeleteCheck;
    if (context === undefined || context.requestId !== requestId) return false;
    this.pendingRemoteSavedDeleteCheck = undefined;
    if (!this._visible || this._focus !== "form" || this.formKind !== "saved"
      || !this.remoteSavedOperationOwned(context)) return false;
    if (allowed !== true) {
      this.savedError = sanitizeBounded(message ?? "Saved conversation is not safe to delete", ERROR_TEXT_MAX_CODEPOINTS);
      this.onInvalidate?.();
      return true;
    }
    this.invalidateSavedDeleteConfirmationDisplay();
    this.invalidateSavedPickerPresentation();
    this.savedDeleteTarget = undefined;
    this.remoteSavedDeleteTarget = context;
    this.remoteSavedDeleteOperation = undefined;
    this.displayedSavedRows = undefined;
    this.confirmPurpose = "saved-delete";
    this._focus = "confirm";
    this.onInvalidate?.();
    return true;
  }

  /**
   * Complete the one confirmed remote Delete while its dialog still owns the
   * pane. The OWNER's live policy is deliberately not re-read here: an accepted
   * delete keeps its truthful completion ownership even if the policy turned Off
   * meanwhile. A deletion relists the owner's catalog (a new read, never a retry).
   */
  completeRemoteSavedDelete(requestId: number, message: string, deleted: boolean): boolean {
    const operation = this.remoteSavedDeleteOperation;
    if (operation === undefined || operation.requestId !== requestId) return false;
    if (this.remoteSavedDeleteTarget === undefined || !this._visible || this._focus !== "confirm"
      || this.confirmPurpose !== "saved-delete" || this.savedPickerId !== operation.pickerId
      || this.savedQueryRevision !== operation.revision) return false;
    this.remoteSavedDeleteOperation = undefined;
    this.remoteSavedDeleteTarget = undefined;
    this.invalidateSavedDeleteConfirmationDisplay();
    this.confirmPurpose = "quit";
    this._focus = "form";
    this.savedError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    if (deleted === true) this.requestRemoteSavedResult(true);
    this.onInvalidate?.();
    return true;
  }

  /**
   * Newest live OWNER delete exposure for the selected destination and exact
   * owner run (from a policy fact Main observed). It is a description, never
   * permission. Off or unknown hides the delete hints and refuses new sends,
   * without retiring a preparation or confirmation solely for a policy change.
   * An already emitted confirmed delete keeps its completion ownership. On
   * restores hints without relisting or rebinding anything. A later snapshot that reports a
   * concrete exposure for that destination replaces this value.
   */
  updateRemoteSavedDeleteExposure(hostId: string, hostRunId: string, deleteExposed: boolean | null): boolean {
    if (this.savedHost.kind !== "remote" || this.savedHost.hostId !== hostId
      || typeof hostRunId !== "string" || hostRunId.length === 0
      || (deleteExposed !== true && deleteExposed !== false && deleteExposed !== null)) return false;
    this.remoteSavedPolicyOverlay = Object.freeze({ hostId, hostRunId, deleteExposed });
    this.reconcileSavedPickerHost();
    this.onInvalidate?.();
    return true;
  }

  /**
   * Main-owned, view-only observer of the actual active LOCAL Main
   * conversation. It only drives the white title highlight; it never activates
   * a row, moves input focus, or changes ownership. Main clears it (undefined)
   * when the owner row leaves the roster so a sibling is never falsely
   * highlighted. Remote content owners use `setActiveMainOwnerKey`.
   */
  setActiveMainOwner(id: string | undefined): void {
    this.activeMainOwner_ = typeof id === "string" && id.length > 0
      ? { kind: "local", id }
      : undefined;
  }

  /**
   * Main-owned, view-only observer of the ACTUAL conversation Main displays,
   * local or remote, with the left-roster highlight kept entirely separate.
   * This is the stable public API for marking remote content ownership: a
   * structured key, never a parsed string, and a remote key can never be read
   * back as a local id through `selectedId`/`activeMainOwnerID`.
   *
   * It only drives the white title highlight. It never activates a row, moves
   * focus, emits an action, changes the left highlight, connects, pairs, or
   * retargets anything. An unobserved/empty identity fails closed to no owner.
   */
  setActiveMainOwnerKey(owner: SidebarMainOwnerKey | undefined): void {
    if (owner === undefined) {
      this.activeMainOwner_ = undefined;
      return;
    }
    switch (owner.kind) {
      case "local":
        this.setActiveMainOwner(owner.id);
        return;
      case "remote":
        this.activeMainOwner_ = typeof owner.hostId === "string" && owner.hostId.length > 0
          && typeof owner.rowId === "string" && owner.rowId.length > 0
          && (owner.hostRunId === null || (typeof owner.hostRunId === "string" && owner.hostRunId.length > 0))
          ? {
            kind: "remote",
            hostId: owner.hostId,
            hostRunId: owner.hostRunId,
            rowId: owner.rowId,
          }
          : undefined;
        return;
      default:
        // An unknown kind is not an observed owner: fail closed to none.
        this.activeMainOwner_ = undefined;
    }
  }

  /** Read-only view of the last updateItems roster (defensive copies). */
  get items(): readonly SidebarItem[] {
    return [...this.rowStore];
  }

  /**
   * Replaces the roster from backend snapshots. Items are copied; keyboard
   * selection follows ids across metadata updates and reorders. When the
   * selected item disappears, focus returns to the roster picker and the
   * selection is cleared, so subsequent keystrokes are never silently
   * forwarded to a different instance until an explicit selection.
   */
  updateItems(items: readonly SidebarItem[]): void {
    if (!Array.isArray(items)) {
      throw new Error("SidebarController.updateItems expects an array of SidebarItem");
    }
    this.rowStore = items.map((item) => copyItem(item));
    const edit = this.editTarget;
    if (edit?.kind === "owned-codex" && edit.admission !== undefined
      && !this.rowStore.some((item) => item.id === edit.id && item.backend === "codex" && item.unavailable !== true)) {
      delete edit.admission;
      edit.outcome = "refused";
    }
    this.rebuildEntries();
    // The pending intent is bound to the row's own restartable state, so the
    // fence is kind-aware: a retry stays valid while that exact row is still the
    // flagged unavailable/stopped Claude restore, and a resume while it is still
    // a confirmed exit with no owned process.
    const pendingResume = this.pendingRowResume;
    if (pendingResume !== undefined && !this.rowStore.some((item) => item.id === pendingResume.id
      && (pendingResume.kind === "retry"
        ? offersNativeRowRetry(item)
        : item.lifecycle === "exited" && item.hasLiveProcess !== true))
      // #912: Main fenced THIS Retry (noteRowReplacement before its in-slot
      // create), so the placeholder's momentary absence — or its return in a new
      // state — never auto-cancels the outstanding request. Main still settles it
      // with completeRowResume or failRowResume, and every ordinary user route
      // (navigation, hide, another activation, removal, shutdown) still cancels.
      && !(pendingResume.kind === "retry"
        && this.pendingRetryFence?.requestId === pendingResume.requestId
        && this.pendingRetryFence.id === pendingResume.id)) this.cancelRowResume();
    // Keep expansion memory bounded to the current roster.
    const liveIds = new Set(this.rowStore.map((item) => item.id));
    for (const id of [...this.collapsedItemIds]) {
      if (!liveIds.has(id)) this.collapsedItemIds.delete(id);
    }
    if (this.desiredSelectionId !== undefined) {
      const resolved = this.findItemEntry(this.desiredSelectionId);
      if (resolved !== undefined) {
        this.selectedEntryKey = resolved.key;
        this.desiredSelectionId = undefined;
      }
      // A still-pending desired selection stays pending until its row
      // actually appears; no index-based guess is ever made.
      this.pruneRowReplacementFences(liveIds);
      return;
    }
    const entry = this.currentEntry();
    if (this.selectedEntryKey !== undefined && entry === undefined
      && this.selectedEntryKey.startsWith(ITEM_KEY_PREFIX)) {
      const vanishedId = this.selectedEntryKey.slice(ITEM_KEY_PREFIX.length);
      this.selectedEntryKey = undefined;
      // #912: Main's own replacement gap must not cost the operator their
      // highlight or their focus. The REQUEST-scoped Retry fence is what
      // protects every gap of that one create — the roster-wide fence is
      // consumed by the first disappearance, so a row that reappears and
      // vanishes again would otherwise read as an ordinary vanish. Remember the
      // exact row as this roster's pending desire, so the SAME card is
      // highlighted again the moment Main restores it — after a failed attempt
      // as well as a successful one — with no navigation. Any later selection
      // (navigation, a click, a backend select) replaces this desire, so a
      // superseded choice is never restored.
      const retryGap = this.pendingRowResume?.kind === "retry"
        && this.pendingRowResume.id === vanishedId
        && this.pendingRetryFence?.requestId === this.pendingRowResume.requestId
        && this.pendingRetryFence.id === vanishedId;
      if (retryGap) {
        this.desiredSelectionId = vanishedId;
      }
      if (!this.replacedRowIds.delete(vanishedId) && !retryGap) {
        // The highlighted instance vanished on its own: show the picker and
        // pull focus back to the list.
        if (this._focus === "main") {
          this._focus = "sidebar";
          if (!this._visible) {
            // A vanished selection must not eat input in an invisible picker:
            // show the pane and emit the visibility action for the reflow.
            this._visible = true;
            this.emit({ type: "visibility", visible: true });
          }
        }
      }
    }
    this.pruneRowReplacementFences(liveIds);
  }

  /** Drops replacement fences whose row is no longer in the roster. */
  private pruneRowReplacementFences(liveIds: ReadonlySet<string>): void {
    for (const id of [...this.replacedRowIds]) {
      if (!liveIds.has(id)) this.replacedRowIds.delete(id);
    }
  }

  /** Main's automatic in-slot replacement: move a vacated highlight, touching no request or focus. */
  followRowReplacement(id: string): void {
    if (this.selectedEntryKey === undefined && this.desiredSelectionId === undefined) this.acceptCompletedRow(id);
  }

  /** Backend-driven selection (e.g. for a spawn the host initiated). */
  select(id: string): void {
    if (typeof id !== "string" || id.length === 0) {
      throw new Error("SidebarController.select expects a nonempty string id");
    }
    this.cancelRowResume();
    // A newer backend selection supersedes this request's UI ownership,
    // not the native launch. Preserve the draft and current focus. The native
    // Editor field is one-shot after submit, so reopen it for a real retry.
    if (this.pendingCreate !== undefined) {
      this.pendingCreate = undefined;
      if (this.formKind === "new") {
        this.workspaceDraft = this.formField?.getValue() ?? this.workspaceDraft;
        this.createFormField(this.workspaceDraft);
      }
    }
    const entry = this.findItemEntry(id);
    if (entry !== undefined) {
      this.selectedEntryKey = entry.key;
      this.desiredSelectionId = undefined;
    } else {
      // Not in the roster yet (typical for an initial spawn): remember the
      // desired id, clear the selection, and let updateItems apply it once
      // the row arrives.
      this.desiredSelectionId = id;
      this.selectedEntryKey = undefined;
    }
  }

  /**
   * Resolves a pending create. A successful explicit New submission activates
   * the created child as the Main input owner without a second host-row Enter
   * (the pane stays visible exactly as it was); the new row is highlighted only
   * while the request still owns the form. Late completions never steal focus
   * from a newer selection or form draft.
   */
  completeCreate(requestId: number, id: string): void {
    if (this.pendingCreate?.requestId !== requestId) {
      return; // stale callback: ignore entirely, no contamination
    }
    this.pendingCreate = undefined;
    if (this.formKind === "new" && this.formField) this.workspaceDraft = this.formField.getValue();
    this.formCreateFocused = false;
    this.resetNewFormWorkspaceMode();
    this.disposeFormField();
    this.formKind = undefined;
    this.formError = undefined;
    if (this._focus === "form") {
      this.acceptCompletedRow(id);
      this._focus = "main";
      this.emit({ type: "select", id });
    }
  }

  /**
   * Fails a pending create. Entered fields and the error are preserved when
   * the request still matches; stale callbacks are ignored without touching
   * the current form.
   */
  failCreate(requestId: number, message: string): void {
    if (this.pendingCreate?.requestId !== requestId) {
      return; // stale callback: ignore entirely, no contamination
    }
    this.pendingCreate = undefined;
    this.formError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    if (this.formKind === "new") {
      if (this.formField) this.workspaceDraft = this.formField.getValue();
      this.disposeFormField();
      this.createFormField(this.workspaceDraft);
    }
  }

  /** Open Edit for the exact observed native conversation, without selecting it. */
  openEdit(target: { readonly id: string; readonly nativeSession: SessionHostNativeSession; readonly currentName: string }): boolean {
    if (!this._visible || this._focus !== "sidebar" || !target.id || !target.nativeSession
      || !isValidNativeSessionId(target.nativeSession.sessionId)
      || !Number.isSafeInteger(target.nativeSession.epoch) || target.nativeSession.epoch < 1
      || !isValidRenameName(target.nativeSession.name)) return false;
    return this.openEditForm({
      kind: "local",
      id: target.id,
      nativeSession: { ...target.nativeSession },
      currentName: sanitizeBounded(target.currentName, 256),
    });
  }

  /** Open the shared editor with the opaque proof Main obtained on this E press. */
  openOwnedCodexEdit(id: string, admission: NativeCodexNameEdit): boolean {
    const item = this.currentEntry()?.item;
    if (!this._visible || this._focus !== "sidebar" || item?.id !== id
      || item.backend !== "codex" || item.unavailable === true) return false;
    const target: EditFormTarget = {
      kind: "owned-codex", id, admission,
      currentName: sanitizeBounded(item.label.trim() || sessionBackendDisplayLabel("codex"), 256),
    };
    const opened = this.openEditForm(target);
    if (!opened) delete target.admission;
    return opened;
  }

  /** Hand off once, synchronously, to the Main handler for this form's exact request. */
  takeOwnedCodexNameAdmission(requestId: number): NativeCodexNameEdit | undefined {
    const target = this.editTarget;
    if (!this._visible || this._focus !== "form" || this.formKind !== "edit"
      || target?.kind !== "owned-codex" || this.pendingRename?.requestId !== requestId) return undefined;
    const admission = target.admission;
    delete target.admission;
    return admission;
  }

  /** Settle only the form that handed off the proof; no label is written here. */
  settleOwnedCodexRename(requestId: number, result: NativeCodexNameEditResult): boolean {
    const target = this.editTarget;
    if (target?.kind !== "owned-codex" || this.formKind !== "edit"
      || this.pendingRename?.requestId !== requestId) return false;
    this.discardOwnedCodexNameAdmission();
    if (result === "renamed") this.completeRename(requestId, "renamed");
    else {
      target.outcome = result;
      this.pendingRename = undefined;
      this.editDraft = this.formField?.getValue() ?? this.editDraft;
      this.createFormField(this.editDraft);
    }
    return true;
  }

  discardOwnedCodexNameAdmission(): void {
    if (this.editTarget?.kind === "owned-codex") delete this.editTarget.admission;
  }

  /**
   * Open the SAME Edit editor for one exact remote owner row, without selecting
   * it. The caller names the frozen target and the observed native tuple; the
   * CURRENT projection must still describe that exact row on that exact run with
   * that same native tuple, and the owner must still be connected and report
   * rename support. Otherwise nothing opens: no sibling row, no older run, no
   * local fallback, and no reconnect. `currentName` is only the reference
   * display snapshot; the owner's metadata remains the sole updated-name source.
   */
  openRemoteEdit(target: {
    readonly hostId: string;
    readonly hostRunId: string;
    readonly rowId: string;
    readonly nativeSession: { readonly sessionId: string; readonly epoch: number };
    readonly currentName: string;
  }): boolean {
    if (!this._visible || this._focus !== "sidebar") return false;
    if (typeof target.hostId !== "string" || target.hostId.length === 0) return false;
    if (typeof target.hostRunId !== "string" || target.hostRunId.length === 0) return false;
    if (typeof target.rowId !== "string" || target.rowId.length === 0) return false;
    const native = target.nativeSession;
    if (native === undefined || native === null
      || !isValidNativeSessionId(native.sessionId)
      || !Number.isSafeInteger(native.epoch) || native.epoch < 1) return false;
    if (typeof target.currentName !== "string") return false;
    const entry = this.findRemoteEntry(target.hostId, target.rowId);
    const remote = entry?.remote;
    if (remote === undefined || remote.rosterState !== "current") return false;
    if (remote.hostRunId !== target.hostRunId) return false;
    if (this.remoteRenameHost(target.hostId, target.hostRunId) === undefined) return false;
    if (!this.remoteEditRowStillProjected(target)) return false;
    return this.openEditForm({
      kind: "remote",
      hostId: target.hostId,
      hostRunId: target.hostRunId,
      rowId: target.rowId,
      nativeSession: { sessionId: native.sessionId, epoch: native.epoch },
      currentName: sanitizeBounded(target.currentName, 256),
      hostLabel: remote.hostLabel,
    });
  }

  /** Open read-only Claude Edit or pin the written row's exact Codex selection. */
  openRemoteNativeEdit(target: Pick<SidebarRemoteNativeEditRow,
    "hostId" | "hostRunId" | "rowId" | "backend" | "nativeNameSelection"> & {
    readonly currentName: string;
  }): boolean {
    if (!this._visible || this._focus !== "sidebar" || typeof target.currentName !== "string") return false;
    const remote = this.currentEntry()?.remote;
    if (remote?.hostId !== target.hostId || remote.row.id !== target.rowId
      || !this.remoteNativeEditRowStillProjected(target)) return false;
    const currentName = sanitizeBounded(target.currentName.trim() || sessionBackendDisplayLabel(target.backend), 256);
    if (target.backend === "claude") {
      return this.openEditForm({ kind: "claude-read-only", currentName, hostLabel: remote.hostLabel });
    }
    if (!isNativeNameSelection(target.nativeNameSelection)) return false;
    return this.openEditForm({
      kind: "remote-codex",
      hostId: target.hostId,
      hostRunId: target.hostRunId,
      rowId: target.rowId,
      backend: "codex",
      nativeNameSelection: target.nativeNameSelection,
      currentName,
      hostLabel: remote.hostLabel,
    });
  }

  /** The single Edit-open seam shared by local and remote targets: no second editor. */
  private openEditForm(target: EditFormTarget): boolean {
    this.forgetDisplayedRoster(); // narrow layouts overlay the roster
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.formKind = "edit";
    if (target.kind === "remote" || target.kind === "remote-codex") this.formGeneration += 1;
    this.editTarget = target;
    this.editDraft = "";
    this.formError = undefined;
    this.noticeError = undefined;
    this._focus = "form";
    if (target.kind === "claude-read-only") {
      // Main already exposes the same native keybinding loader it uses for
      // editable fields. Read it once per open without starting a settings
      // transaction or constructing an editor. Keep the field's precedence.
      try {
        const manager = this.reviewSettingsHost?.loadKeybindings?.().manager;
        if (manager !== undefined) {
          this.formMatchesCancel = (data) => !manager.matches(data, "app.clear")
            && !manager.matches(data, "app.editor.external") && manager.matches(data, "app.interrupt");
        }
      } catch { /* Escape stays available if keybindings cannot be loaded. */ }
      this.onInvalidate?.();
      return true;
    }
    this.createFormField(this.editDraft);
    return this.formField !== undefined;
  }

  /** Complete one rename only while that request still owns the open form. */
  completeRename(requestId: number, status: string): void {
    if (this.pendingRename?.requestId !== requestId || this.formKind !== "edit") return;
    this.pendingRename = undefined;
    if (this.formField) this.editDraft = this.formField.getValue();
    this.disposeFormField();
    if (status === "renamed") {
      this.formKind = undefined;
      this.editTarget = undefined;
      this.formError = undefined;
      this._focus = "sidebar";
      this.noticeError = undefined;
      return;
    }
    this.formError = renameFailureNotice(status);
    this.createFormField(this.editDraft);
  }

  /** Shows a bounded error only while this request still owns the open form. */
  failRename(requestId: number, message: string): void {
    if (this.pendingRename?.requestId !== requestId || this.formKind !== "edit") return;
    // A settled refusal/unknown leaves the draft, not its consumed send receipt.
    // Only this request's form is retired; an older reply cannot touch a new one.
    if (this.editTarget?.kind === "remote" || this.editTarget?.kind === "remote-codex") {
      this.invalidateEditFormPresentation();
    }
    this.pendingRename = undefined;
    if (this.formField) this.editDraft = this.formField.getValue();
    this.disposeFormField();
    this.formError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    this.createFormField(this.editDraft);
  }

  private acceptCompletedRow(id: string): void {
    if (typeof id !== "string" || id.length === 0) {
      return;
    }
    const entry = this.findItemEntry(id);
    if (entry !== undefined) {
      this.selectedEntryKey = entry.key;
      this.desiredSelectionId = undefined;
    } else {
      // Rows arrive through updateItems; keep the pending desire visible as
      // a cleared picker instead of a stale highlight on an older row.
      this.desiredSelectionId = id;
      this.selectedEntryKey = undefined;
    }
  }

  /**
   * Complete only the still-current deliberate exited-row intent: the pending
   * request must still match, the old row must still be a confirmed exit with
   * no owned process, and the replacement must be an actual live child
   * (lifecycle alive with a confirmed owned process). Anything else refuses
   * without selecting or changing focus.
   */
  completeRowResume(requestId: number, oldId: string, newId: string): boolean {
    const pending = this.pendingRowResume;
    if (!pending || pending.requestId !== requestId || pending.id !== oldId) return false;
    this.pendingRowResume = undefined;
    const fenced = this.pendingRetryFence;
    if (fenced !== undefined && fenced.requestId === requestId) this.pendingRetryFence = undefined;
    // One settlement serves both kinds, each validated against ITS OWN still
    // current intent: a resume requires the old exited placeholder, a #912 retry
    // requires the exact row still to be the flagged unavailable or stopped
    // Claude restore it was emitted for. The success requirement — an actual live
    // owned child — is identical, and so is the refusal: nothing is selected and
    // no focus moves.
    const oldStillRestartable = (item: SidebarItem): boolean => pending.kind === "retry"
      ? offersNativeRowRetry(item)
      : item.lifecycle === "exited" && item.hasLiveProcess !== true;
    // #912: under Main's own fence for THIS request, the old placeholder may be
    // momentarily absent (its id is in flight through the create) and the
    // highlight was cleared by that fenced disappearance rather than by the user.
    // That transient is Main's documented replacement window, not a stale intent;
    // the fenced request can only be settled by this exact call.
    const fencedTransient = pending.kind === "retry"
      && fenced !== undefined && fenced.requestId === requestId && fenced.id === oldId
      && !this.rowStore.some((item) => item.id === oldId)
      // The exception is ONLY for the highlight this very roster gap took away:
      // nothing is highlighted and the still-pending desire names this exact row.
      // A click or navigation during the gap replaces that desire, so a stale
      // request can never settle over the operator's newer choice.
      && this.selectedId === undefined && this.desiredSelectionId === oldId;
    // Settlement needs one of the two roster focus domains. A pointer-started
    // Retry can legitimately be outstanding while Main owns input; an explicit
    // return from the roster (Alt+Right or a native-pane click) retires Retry
    // before focus changes, so a request the operator walked away from can
    // never settle and redirect that input. Pi still requires sidebar focus.
    const focusIsCurrent = this._visible
      && (this._focus === "sidebar" || (pending.kind === "retry" && this._focus === "main"));
    if (!focusIsCurrent
      || (this.selectedId !== oldId && !fencedTransient)
      || (!fencedTransient && !this.rowStore.some(item => item.id === oldId && oldStillRestartable(item)))
      || !this.rowStore.some(item => item.id === newId && item.lifecycle === "alive" && item.hasLiveProcess === true)) return false;
    this.noticeError = undefined;
    this.select(newId);
    this._focus = "main";
    this.emit({ type: "select", id: newId });
    return true;
  }

  /**
   * Narrow resume-replacement fence: the backend is about to remove one old
   * exited placeholder after its replacement child actually started. The
   * following roster update must not read exactly that row's disappearance as
   * the user's highlight vanishing (which would pull focus back from a hidden
   * main pane and show the picker). Ordinary vanished-row safety and explicit
   * removals are unchanged.
   *
   * #912: the same call also fences ONE outstanding Retry of that exact row, so
   * Main can fence before its in-slot manager create and keep the dedicated
   * request alive across the roster updates in which the placeholder briefly
   * leaves its old id. It fences nothing else: no Pi exited-row resume, no other
   * row, no other request, and it settles with the existing `completeRowResume`
   * or `failRowResume` (or any ordinary cancel route). `clearRowReplacement`
   * releases both halves: a fence Main withdraws means the removal did not
   * happen, so the outstanding request goes back to the ordinary rule of being
   * valid only while that exact flagged row is still listed.
   */
  noteRowReplacement(id: string): void {
    const pending = this.pendingRowResume;
    if (pending !== undefined && pending.kind === "retry" && pending.id === id) {
      // #912: the request-scoped fence is the whole guarantee for a Retry: it
      // covers EVERY gap of that one create, not just the first, and it can
      // never outlive the request. The roster-wide fence stays exactly as it
      // was for the Pi exited-row replacement path.
      this.pendingRetryFence = { requestId: pending.requestId, id };
      return;
    }
    if (typeof id === "string" && id.length > 0 && this.rowStore.some((item) => item.id === id)) {
      this.replacedRowIds.add(id);
    }
  }

  /**
   * Releases a replacement fence when the backend removal did not actually occur.
   * #912: for the one Retry this fence belongs to, withdrawing it returns that
   * request to the ordinary rule (auto-cancel once its row is really gone), so a
   * fence never outlives the replacement Main said it was cancelling.
   */
  clearRowReplacement(id: string): void {
    this.replacedRowIds.delete(id);
    const pending = this.pendingRowResume;
    if (pending !== undefined && pending.kind === "retry" && pending.id === id
      && this.pendingRetryFence?.requestId === pending.requestId) {
      this.pendingRetryFence = undefined;
    }
  }

  /**
   * Settle a failed recovery for its own request id only: the bounded notice
   * states the failure, the row keeps its place in the roster, and its Retry
   * affordance (#912) stays offered so the operator can deliberately try again.
   * Nothing is removed and no focus or selection moves.
   */
  failRowResume(requestId: number, message: string): void {
    const pending = this.pendingRowResume;
    if (pending === undefined || pending.requestId !== requestId) return;
    this.pendingRowResume = undefined;
    // The fenced replacement window belongs to the retired request: releasing it
    // here keeps a failed Retry from leaving a fence behind on a row Main may
    // still be replacing.
    if (this.pendingRetryFence?.requestId === requestId) this.pendingRetryFence = undefined;
    // A pointer-started Retry never took focus, so its failure is stated
    // whenever the roster is on screen; the Pi resume path keeps its existing
    // requirement that this pane also owns focus.
    if (this._visible && (pending.kind === "retry" || this._focus === "sidebar")) {
      this.noticeError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
      // #912: only THIS row's Retry failure may later displace its own notice.
      if (pending.kind === "retry") {
        this.retryFailureNotice = { rowId: pending.id };
      }
    }
  }

  /**
   * #922: settle one paired host's recovery by its own request id. A reopened row
   * is opened here only while the operator still stands on that request; any later
   * choice, or leaving the roster, retired it, and the row is then just listed.
   */
  settleRemoteRecovery(requestId: number, reopenedRowId: string | undefined, notice?: string): void {
    const pending = this.pendingRemoteRecovery;
    if (pending === undefined || pending.requestId !== requestId) return;
    this.pendingRemoteRecovery = undefined;
    if (!this._visible) return;
    this.noticeError = notice === undefined ? undefined : sanitizeBounded(notice, ERROR_TEXT_MAX_CODEPOINTS);
    if (reopenedRowId === undefined || (this._focus !== "sidebar" && this._focus !== "main")) return;
    this.selectedEntryKey = this.entries.find((entry) => entry.key === remoteRosterEntryKey(pending.hostId, reopenedRowId))?.key;
    this.desiredSelectionId = undefined;
    this._focus = "main";
    this.emit({ type: "select-remote", hostId: pending.hostId, hostRunId: pending.hostRunId, rowId: reopenedRowId });
  }

  private cancelRowResume(): void {
    // The owner keeps working on a request already sent; only this side's claim
    // to open the row when it settles is retired.
    this.pendingRemoteRecovery = undefined;
    const pending = this.pendingRowResume;
    this.pendingRowResume = undefined;
    if (pending === undefined) return;
    if (this.pendingRetryFence?.requestId === pending.requestId) this.pendingRetryFence = undefined;
    // A retired request's gap highlight is not a standing desire: drop it only
    // while it is still this gap's own pending desire for that very row.
    if (pending.kind === "retry" && this.desiredSelectionId === pending.id
      && !this.rowStore.some((item) => item.id === pending.id)) this.desiredSelectionId = undefined;
    // Each family cancels through its own action, so Main aborts exactly the
    // request this sidebar retired and never confuses the two intents.
    this.emit(pending.kind === "retry"
      ? { type: "retry-native-row-cancel", requestId: pending.requestId }
      : { type: "resume-row-cancel", requestId: pending.requestId });
  }

  /**
   * Main-owned terminal diagnostics warning (#428). A defined view shows one
   * host-owned roster entry whose explicit activation clears exactly what was
   * displayed; undefined removes it. Never changes focus, the active Main
   * owner, visibility, or a sibling; a highlighted warning that disappears
   * leaves no selection rather than retargeting Enter.
   */
  setTerminalDiagnosticsWarning(view: TerminalDiagnosticsWarningView | undefined): void {
    this.diagnosticsWarning = view === undefined ? undefined : {
      count: Math.max(0, Math.trunc(view.count) || 0),
      throughCount: Math.max(0, Math.trunc(view.throughCount) || 0),
      logStatus: view.logStatus,
      ...(view.logFailure === undefined ? {} : { logFailure: view.logFailure }),
      failureNotice: view.failureNotice === true,
    };
    this.rebuildEntries();
    if (this.selectedEntryKey === ENTRY_DIAGNOSTICS_KEY && this.currentEntry() === undefined) {
      this.selectedEntryKey = undefined;
    }
  }

  /** Read-only view of the current terminal diagnostics warning (tests/Main). */
  get terminalDiagnosticsWarning(): TerminalDiagnosticsWarningView | undefined {
    return this.diagnosticsWarning === undefined ? undefined : { ...this.diagnosticsWarning };
  }

  // --- Network sidebar (pure DTO rendering; the coordinator owns all IO). ---

  /**
   * Attaches or replaces the coordinator's display snapshot. It never changes
   * visibility, focus, the highlighted entry, or the observed active Main
   * owner, so an incoming request can never steal focus, open a pane, or
   * retarget native content by arriving.
   */
  setPeerUiSnapshot(snapshot: PeerUiSnapshot): void {
    const next = copyPeerSnapshot(snapshot);
    const previous = this.peerUiSnapshot;
    // A chosen destination's own identity facts: connection state, exact owner
    // run, destination key fingerprint, and this host's requester identity.
    const chosenHostId = this.formKind === "new" && this.newFormHost.kind === "remote"
      ? this.newFormHost.hostId
      : undefined;
    const before = previous?.hosts?.find((host) => host.id === chosenHostId);
    const after = next.hosts?.find((host) => host.id === chosenHostId);
    const targetChanged = chosenHostId !== undefined && (
      previous?.identityFingerprint !== next.identityFingerprint
      || before?.state !== after?.state
      || before?.roster.hostRunId !== after?.roster.hostRunId
      || before?.fingerprint !== after?.fingerprint
    );
    this.peerUiSnapshot = next;
    const resourcesView = this.hostResourcesView;
    if (this.formKind === "host-resources" && resourcesView?.target.kind === "remote") {
      const target = resourcesView.target;
      // A resync can temporarily make the SAME run stale. Keep an in-flight
      // request alive through that state; a ready view must not retain stale
      // measurements, and any identity change retires the open permanently.
      const identityCurrent = this.remoteHostResourcesHost(target) !== undefined;
      const rosterCurrent = this.remoteHostResourcesTargetCurrent(target);
      if (!identityCurrent || (resourcesView.status !== "loading" && !rosterCurrent)) {
        this.invalidateHostResourcesRefresh("Remote host changed; reopen Host resources");
      }
    }
    const edit = this.editTarget;
    if (edit?.kind === "remote-codex" && !edit.retired
      && (!this.remoteNativeEditRowStillProjected(edit)
        || previous?.identityFingerprint !== next.identityFingerprint
        || previous?.hosts?.find((host) => host.id === edit.hostId)?.fingerprint
          !== next.hosts?.find((host) => host.id === edit.hostId)?.fingerprint)) {
      // Retire synchronously, even if the observed values return before redraw or send.
      edit.retired = true;
      this.invalidateEditFormPresentation();
    }
    const nativeScopeChanged = chosenHostId !== undefined
      && nativeProviderScopeIdentityOf(previous, chosenHostId)
        !== nativeProviderScopeIdentityOf(next, chosenHostId);
    // A native provider scope that moved retires an IN-FLIGHT native create.
    // Reconciling only governs a later submission: `targetChanged` deliberately
    // excludes catalog and roster-currency moves, so without this a held or delayed
    // ordered write could still pass Main's last-instant proof (which asks whether
    // THIS request still owns the form) and the owner-side catalog check after the
    // target was withdrawn and advertised again. A Pi submission is untouched.
    // The chosen destination's workspace-creation support (#493) is part of what a
    // drawn New form committed: the selector row appears, disappears, or says
    // "unsupported" with it. Any observed move retires the drawn receipt, even one
    // that returns to its earlier value before anything is painted (supported ->
    // unsupported -> supported), so a frame written under the earlier observation
    // can never authorize a creating request afterwards.
    const createWorkspaceSupportChanged = chosenHostId !== undefined
      && (before?.createWorkspaceSupported === true) !== (after?.createWorkspaceSupported === true);
    if (createWorkspaceSupportChanged) {
      this.invalidateFormPanePresentations();
      const pending = this.pendingCreate;
      if (pending !== undefined && pending.peer !== undefined && pending.createWorkspace === true) {
        // A creating request in flight loses its last-instant proof; dispatch may
        // already have happened, so only uncertainty is claimed. An ordinary
        // (non-creating) request is untouched.
        this.failCreateOnPeer(pending.requestId, CREATE_ON_PEER_UNCERTAIN_NOTICE);
      }
    }
    // Git clone support (#857) is part of what a drawn New form committed by the
    // same rule: any observed move retires the drawn receipt, and an in-flight
    // cloning request is failed as uncertain — dispatch may already have happened.
    // Git clone needs BOTH owner capabilities (#857 review): retiring the
    // proof keys on the conjunction, so losing only the existing
    // workspace-creation support is as decisive as losing clone support.
    const cloneWorkspaceSupportChanged = chosenHostId !== undefined
      && (before?.createWorkspaceSupported === true
        && before.cloneWorkspaceSupported === true)
        !== (after?.createWorkspaceSupported === true
          && after.cloneWorkspaceSupported === true);
    // The Pi lane of a remote clone (#857 review): the two creation flags say
    // nothing about the owner's Pi lane, so a pending Pi clone keys its last-
    // instant proof on an affirmative createSupported and loses it on any move.
    const piCloneLaneChanged = chosenHostId !== undefined
      && this.newFormCloneWorkspace && this.newFormProvider?.backend === "pi"
      && (before?.createSupported === true) !== (after?.createSupported === true);
    if (cloneWorkspaceSupportChanged || piCloneLaneChanged) {
      this.invalidateFormPanePresentations();
      const pending = this.pendingCreate;
      if (pending !== undefined && pending.peer !== undefined
        && typeof pending.createWorkspace === "object") {
        this.failCreateOnPeer(pending.requestId, CREATE_ON_PEER_UNCERTAIN_NOTICE);
      }
    }
    if (targetChanged || (nativeScopeChanged && this.newFormProvider?.backend !== "pi")) {
      // Comparing present values is not enough: a run or connection that returns
      // to its earlier value (A -> B -> A, or disconnected -> connected) must
      // never revive a receipt that was written before the transition. Retire the
      // drawn New-form receipt synchronously, so a queued or held write can never
      // be submitted again on this side.
      this.invalidateFormPanePresentations();
      const pending = this.pendingCreate;
      if (pending !== undefined && pending.peer !== undefined) {
        // Dispatch may already have happened, so only uncertainty is claimed. This
        // releases this side's UI ownership; the owner's accepted work is never
        // cancelled, re-sent, retried, or retargeted by it.
        this.failCreateOnPeer(pending.requestId, CREATE_ON_PEER_UNCERTAIN_NOTICE);
      }
    }
    if (chosenHostId !== undefined) this.reconcileNewFormProvider();
    // A newer snapshot that reports a concrete OWNER delete exposure for the
    // selected Saved destination supersedes an earlier policy fact Main reported.
    const policyOverlay = this.remoteSavedPolicyOverlay;
    if (policyOverlay !== undefined) {
      const reported = next.hosts?.find((host) => host.id === policyOverlay.hostId)?.saved?.deleteExposed;
      if (reported === true || reported === false) this.remoteSavedPolicyOverlay = undefined;
    }
    // An open Saved picker follows its chosen destination's connection, run, and
    // live owner policy without relisting, retrying, or retargeting anything.
    this.reconcileSavedPickerHost();
    if (this.peerBindDirty && next.settings !== null
      && next.settings.bindHost === this.peerBindHostDraft.trim()
      && (next.settings.bindPort === null ? "" : String(next.settings.bindPort)) === this.peerBindPortDraft.trim()) {
      // The coordinator now reports exactly the value this pane requested, so
      // the local draft is no longer unsaved.
      this.peerBindDirty = false;
    }
    if (!this.peerBindDirty) {
      const draft = peerListenDraftFromSettings(next.settings);
      this.peerBindHostDraft = draft.host;
      this.peerBindPortDraft = draft.port;
    }
    // Arrival is never authority: a latched request that ended (removed,
    // superseded, or past its human window) loses its frame and written proof.
    // Unrelated snapshot metadata deliberately leaves an unchanged frame alone.
    if (this.peerConsentLatch !== undefined
      && this.peerConsentPendingState(this.peerConsentLatch) !== "current") {
      this.invalidatePeerConsentDisplay();
      this.peerConsentLocalNotice = "This request is no longer pending; no decision was sent";
    }
    // A frozen repair confirmation whose assessment is no longer the one offered
    // loses its frame and written proof; it is never retargeted to the new one.
    if (this.peerRepairLatch !== undefined && !this.peerRepairStillOffered(this.peerRepairLatch)) {
      this.invalidatePeerRepairDisplay();
      this.peerRepairLocalNotice = "Network storage changed; no repair was requested. Close this and review it again";
    }
    this.rebuildEntries();
    if (this.selectedEntryKey === ENTRY_SETTINGS_KEY && this.currentEntry() === undefined) {
      this.selectedEntryKey = undefined;
    }
    // A Settings submenu or Theme pane whose entry point disappeared cannot
    // stay open: the roster keeps focus where it is and nothing is emitted.
    if ((this.formKind === "settings" || this.formKind === "theme") && !this.settingsEntryAvailable()) {
      this.settingsDisplay = undefined;
      this.themePane.forgetDisplay();
      this.formKind = undefined;
      this.settingsPaneReturn = false;
      if (this._focus === "form") this._focus = "sidebar";
    }
  }

  /**
   * Operator-initiated open of the network settings/status pane. It is the
   * only way the pane appears: an incoming request never opens it. With no
   * attached snapshot there is nothing to show and nothing happens.
   */
  openPeerMenu(): void {
    if (this.peerUiSnapshot === undefined) return;
    if (!this._visible) {
      this._visible = true;
      this.emit({ type: "visibility", visible: true });
    }
    this.forgetDisplayedRoster();
    this.disposeFormField();
    // A direct open is its own origin: it returns to the roster, never to a
    // Settings menu that some earlier grouped visit left behind. The grouped
    // caller marks its newly opened pane as Settings-origin afterwards.
    this.settingsDisplay = undefined;
    this.settingsPaneReturn = false;
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.pendingSavedOpen = undefined;
    this.editTarget = undefined;
    this.formKind = "peer";
    this.formError = undefined;
    this.noticeError = undefined;
    this.peerPaneError = undefined;
    this.peerPaneNotice = undefined;
    this.peerFieldTarget = undefined;
    this.peerAddMenuOpen = false;
    this.peerEditMenuOpen = false;
    this.peerEditTarget = undefined;
    this.peerEditHostDraft = "";
    this.peerConfirmDisplayed = false;
    this.peerRemoveTarget = undefined;
    this.peerRevokeTarget = undefined;
    this.invalidatePeerConsentDisplay();
    this.peerConsentLatch = undefined;
    this.peerConsentLocalNotice = undefined;
    this.peerRepairLatch = undefined;
    this.peerRepairLocalNotice = undefined;
    this.invalidatePeerRepairDisplay();
    this.invalidatePeerOptInDisplay();
    this.remoteCloseTarget = undefined;
    this.remoteCloseNotice = undefined;
    this.invalidateRemoteCloseConfirmationDisplay();
    this.confirmPurpose = "quit";
    this._focus = "form";
    this.onInvalidate?.();
  }

  /**
   * Captures the exact current complete consent candidate for Main's frame
   * writer. It returns undefined unless the whole identity and both decision
   * controls fit, the candidate was not superseded, and the request is still
   * pending inside its human window. Capturing authorizes nothing by itself.
   */
  capturePeerConsentPresentation(): PeerConsentPresentation | undefined {
    const display = this.peerConsentDisplay;
    if (display === undefined || !this.isPeerConsentRenderCurrent(display.token)) return undefined;
    return { consentId: display.consentId, decision: display.choice, renderToken: display.token };
  }

  /**
   * Whether this token still names the CURRENT complete consent frame: same
   * latched identity, same semantic decision, same geometry, still open and
   * pending. Superseded, dropped, too-small, expired, and retargeted frames
   * are never current.
   */
  isPeerConsentRenderCurrent(token: number): boolean {
    const display = this.peerConsentDisplay;
    const latch = this.peerConsentLatch;
    if (display === undefined || latch === undefined) return false;
    if (token !== display.token || !this.peerConsentRendered) return false;
    if (!this._visible || this._focus !== "confirm" || this.confirmPurpose !== "peer-consent") return false;
    if (this.peerConsentPendingState(latch) !== "current") return false;
    if (display.consentId !== latch.id || display.choice !== this.peerConsentChoice) return false;
    return display.identity === this.peerConsentFrameIdentity(
      latch,
      this.peerConsentChoice,
      display.cols,
      display.rows,
      display.approveRow,
      display.denyRow,
    );
  }

  /**
   * Trusted Main-only settlement: the actual writer reported this exact frame
   * as written. Until then Approve/Deny stay refused. A repeated settlement of
   * an unchanged, already-written frame is idempotent rather than a revoke.
   */
  settlePeerConsentRender(token: number): boolean {
    if (!this.isPeerConsentRenderCurrent(token)) return false;
    this.peerConsentWrittenToken = token;
    return true;
  }

  /**
   * Revokes the candidate frame and any written proof without touching the
   * latched request identity (the coordinator owns its lifecycle). Main calls
   * this when the writer cannot prove the bytes, when a semantically different
   * dialog target rendered identical bytes, and on any layout/target invalidation.
   */
  invalidatePeerConsentDisplay(): void {
    this.peerConsentDisplay = undefined;
    this.peerConsentRendered = false;
    this.peerConsentWrittenToken = undefined;
  }

  /**
   * Captures the exact current complete storage-repair candidate for Main's
   * frame writer, only while Repair (not Cancel) is the drawn choice and the
   * frozen assessment is still the one the coordinator offers. Capturing
   * authorizes nothing by itself.
   */
  capturePeerRepairPresentation(): PeerStorageRepairPresentation | undefined {
    const display = this.peerRepairDisplay;
    if (display === undefined || display.choice !== "repair" || !this.isPeerRepairRenderCurrent(display.token)) {
      return undefined;
    }
    return { generation: display.generation, renderToken: display.token };
  }

  /**
   * Whether this token still names the CURRENT complete repair frame: same
   * frozen assessment, same choice, same geometry and control rows, still open
   * and still offered by the latest snapshot.
   */
  isPeerRepairRenderCurrent(token: number): boolean {
    const display = this.peerRepairDisplay;
    const latch = this.peerRepairLatch;
    if (display === undefined || latch === undefined) return false;
    if (token !== display.token || !this.peerRepairRendered) return false;
    if (!this._visible || this._focus !== "confirm" || this.confirmPurpose !== "peer-repair") return false;
    if (!this.peerRepairStillOffered(latch)) return false;
    if (display.generation !== latch.generation || display.choice !== this.peerRepairChoice) return false;
    return display.identity === this.peerRepairFrameIdentity(
      latch, this.peerRepairChoice, display.cols, display.rows, display.repairRow, display.cancelRow,
    );
  }

  /** Trusted Main-only settlement of an actually written repair frame. */
  settlePeerRepairRender(token: number): boolean {
    if (!this.isPeerRepairRenderCurrent(token)) return false;
    this.peerRepairWrittenToken = token;
    return true;
  }

  /**
   * Captures the drawn Network opt-in highlight (#788) for Main's frame writer:
   * only while the highlighted row is one of the three opt-ins, it was drawn
   * complete, and it still carries the same intent the current state would
   * draw. Capturing authorizes nothing by itself.
   */
  capturePeerOptInPresentation(): SidebarPeerOptInPresentation | undefined {
    const display = this.peerOptInDisplay;
    if (display === undefined || !this.isPeerOptInRenderCurrent(display.token)) return undefined;
    return { renderToken: display.token };
  }

  /**
   * Whether this token still names the CURRENT drawn opt-in highlight: the pane
   * is open and focused, the drawn highlight is still the selection, and the
   * selected row's drawn intent and complete text match what the current state
   * would draw at the same geometry.
   */
  isPeerOptInRenderCurrent(token: number): boolean {
    const display = this.peerOptInDisplay;
    const peer = this.peerDisplay;
    if (display === undefined || token !== display.token || peer === undefined) return false;
    if (this.peerAddMenuOpen || this.peerEditMenuOpen) return false;
    if (peer.selectedKey === undefined || peer.selectedKey !== this.peerSelectedKey) return false;
    const entry = peer.entries.find((candidate) => candidate.row.key === peer.selectedKey);
    if (entry === undefined || !isPeerOptInRowKind(entry.row.kind)) return false;
    // drawnPeerPaneRow re-proves the pane, focus, visibility, row signature,
    // completeness, and the current semantic intent.
    if (this.drawnPeerPaneRow(peer.selectedKey) === undefined) return false;
    return display.identity === this.peerOptInIdentity(entry, peer.cols, peer.rows);
  }

  /**
   * Trusted Main-only settlement: the actual writer reported this exact opt-in
   * highlight frame as written (or an unchanged repaint of an already-settled
   * one). Until then Enter on an opt-in row sends nothing.
   */
  settlePeerOptInRender(token: number): boolean {
    if (!this.isPeerOptInRenderCurrent(token)) return false;
    this.peerOptInWrittenToken = token;
    return true;
  }

  /** Revokes the opt-in candidate and any written keyboard or pointer proof. */
  invalidatePeerOptInDisplay(): void {
    this.peerOptInDisplay = undefined;
    this.peerOptInWrittenToken = undefined;
    this.peerOptInPointerEpoch += 1;
  }

  private peerOptInIdentity(entry: DisplayedPeerRow, cols: number, rows: number): string {
    const row = entry.row;
    return JSON.stringify([
      row.key,
      row.kind,
      "intent" in row ? row.intent : null,
      entry.paneRow,
      entry.complete,
      this.peerPaneRowText(row, cols),
      cols,
      rows,
    ]);
  }

  /** Keyboard authority for an opt-in row: the exact current highlight was written. */
  private peerOptInWritten(): boolean {
    const display = this.peerOptInDisplay;
    return display !== undefined && this.peerOptInWrittenToken === display.token
      && this.isPeerOptInRenderCurrent(display.token);
  }

  /** Revokes the repair candidate frame and any written proof. */
  invalidatePeerRepairDisplay(): void {
    this.peerRepairDisplay = undefined;
    this.peerRepairRendered = false;
    this.peerRepairWrittenToken = undefined;
  }

  /**
   * The prominent pending-consent notification band for layouts where the
   * normal sidebar cannot show it (hidden pane, or narrow layout while Main is
   * focused). This is a notification surface only: it renders NO confirmation
   * control, mints no frame token, and neither grants nor revokes consent
   * authority, so a band that cannot show the complete identity still
   * authorizes nothing. Useful for the bounded 1..6 row bands the compositor
   * supplies; taller bands are padded, and short bands show the most important
   * complete lines with the review hint kept in view.
   *
   * This is the STANDALONE band the compositor places directly on the terminal,
   * so it carries the same explicit foreground/default-background canvas every
   * other host-owned pane row gets (see `withPaneCanvas`): its `notice`,
   * `secondary`, and `hint` foregrounds stay readable on the operator's own
   * terminal default ground. The canvas changes no geometry, row count, text,
   * control, token, focus, or consent authority.
   */
  renderPeerAlert(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    return { lines: this.withPaneCanvas(this.peerAlertLines(cols, rows), cols) };
  }

  /**
   * The alert band's own rows before any canvas. The surfaces that embed the
   * band (the roster's reserved rows and the too-small fallback) already receive
   * the canvas from their own pane, so they read these raw rows unchanged.
   */
  private peerAlertLines(cols: number, rows: number): string[] {
    assertPaneDimension(cols, PANE_MAX_COLS, "cols");
    assertPaneDimension(rows, PANE_MAX_ROWS, "rows");
    const consents = this.orderedPeerConsents();
    const oldest = consents[0];
    if (oldest === undefined) return [];
    const heading = oldest.kind === "incoming"
      ? "! Incoming connection request"
      : "! Server key confirmation needed";
    const count = consents.length > 1 ? ` (${consents.length})` : "";
    const hint = consents.length > 1
      // Grouping moved the entry point, not the notification: the band still
      // names where the review lives now that Network sits under Settings.
      ? `open Settings > Network to review ${consents.length} pending requests`
      : "open Settings > Network or the sidebar to review before approving";
    const identityLines = [
      `name: ${sanitizeBounded(oldest.label, PEER_LABEL_MAX_CODEPOINTS)}`,
      `key: ${sanitizeBounded(oldest.fingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS)}`,
      `from: ${oldest.endpoint === null
        ? "endpoint not provided"
        : sanitizeBounded(oldest.endpoint, PEER_ENDPOINT_MAX_CODEPOINTS)}`,
      this.peerConsentWindowText(oldest),
    ];
    const capacity = Math.min(rows, PEER_CONSENT_ALERT_ROWS);
    const lines: string[] = [];
    if (capacity === 1) {
      // A single row cannot show identity; it only points at the real review
      // surface. Nothing here can be approved.
      lines.push(wrapRow(`${heading}${count} — review`, cols, this.paint("notice")));
    } else {
      lines.push(wrapRow(`${heading}${count}`, cols, this.paint("notice")));
      for (const line of identityLines.slice(0, capacity - 2)) {
        lines.push(wrapRow(line, cols, this.paint("secondary")));
      }
      lines.push(wrapRow(hint, cols, this.paint("hint")));
    }
    while (lines.length < rows) lines.push("");
    return lines;
  }

  /** Shows a bounded, sanitized error near the pane's footer. */
  showError(message: string): void {
    this.noticeError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
  }

  /** Replaces or clears one {@link showError} notice, only while it is still the one shown. */
  updateError(shown: string, next: string | undefined): void {
    if (this.noticeError !== sanitizeBounded(shown, ERROR_TEXT_MAX_CODEPOINTS)) return;
    this.noticeError = next === undefined ? undefined : sanitizeBounded(next, ERROR_TEXT_MAX_CODEPOINTS);
  }

  /**
   * Capture the immutable draw-derived hit maps for one render. Main retains
   * this token beside the composed frame until the frame writer settles it;
   * later renders replace the controller's current maps without mutating this
   * presentation.
   */
  captureMousePresentation(): SidebarMousePresentation {
    const displayedRoster = this.displayedRoster;
    const displayedSavedRows = this.displayedSavedRows;
    const displayedPeerRows = this.peerDisplay;
    const peerOptInPointerEpoch = this.peerOptInPointerEpoch;
    const displayedPeerConsent = this.peerConsentDisplay;
    const displayedFormHost = this.formHostDisplay;
    const displayedFormProvider = this.formProviderDisplay;
    const displayedMode = this.formModeDisplay;
    const displayedSettingsRows = this.settingsDisplay;
    const displayedThemeRows = this.themePane.displayed;
    const displayedFormTextFields = this.formTextFieldDisplays;
    const displayedSavedQuery = this.savedQueryDisplay;
    const displayedReviewSettingsScreen = this.reviewSettingsScreenDisplay;
    const displayedFormCreate = this.formCreateDisplay;
    const displayedFormHostPicker = this.formHostPickerDisplay;
    const displayedLogging = this.loggingPane.displayed;
    return Object.freeze({
      authorizationKey: mouseAuthorizationKey(
        displayedRoster,
        displayedSavedRows,
        displayedPeerRows,
        displayedPeerConsent,
        this.peerConsentRendered,
        displayedFormHost,
        displayedFormProvider,
        displayedSettingsRows,
        displayedThemeRows,
        displayedMode,
        displayedFormTextFields,
        displayedSavedQuery,
        displayedReviewSettingsScreen,
        displayedFormCreate,
        displayedFormHostPicker,
        displayedLogging,
      ),
      remoteClose: this.remoteCloseRowFrom(displayedRoster),
      remoteEdit: this.remoteEditRowFrom(displayedRoster),
      remoteNativeEdit: this.remoteNativeNameRowFrom(displayedRoster),
      activateRosterAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateRosterAtFrom(displayedRoster, column, row, cols, rows, false),
      scrollRosterAt: (column: number, row: number, cols: number, rows: number, direction: SidebarScrollDirection): boolean =>
        this.scrollRosterViewFrom(displayedRoster, column, row, cols, rows, direction),
      // The drawn scrollbar lane (#613). Every callback is bound to the roster
      // THIS render painted, so Main drives them with the presentation whose
      // frame it actually wrote, and a packet can never press a lane that was
      // never on screen. The lane moves only the one `listTop` viewport the
      // wheel already moves; nothing else in this module changes.
      beginScrollbarAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.beginScrollbarDragFrom(displayedRoster, column, row, cols, rows),
      jumpScrollbarAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.jumpScrollbarViewFrom(displayedRoster, column, row, cols, rows),
      moveScrollbarAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.moveScrollbarViewFrom(displayedRoster, column, row, cols, rows),
      endScrollbarAt: (): boolean => this.endScrollbarDragFrom(),
      activateSavedAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateSavedAtFrom(displayedSavedRows, column, row, cols, rows),
      activatePeerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activatePeerAtFrom(displayedPeerRows, column, row, cols, rows, peerOptInPointerEpoch),
      activateFormHostAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateFormHostAtFrom(displayedFormHost, column, row, cols, rows),
      activateFormProviderAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateFormProviderAtFrom(displayedFormProvider, column, row, cols, rows),
      activateFormWorkspaceAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateFormWorkspaceAtFrom(displayedMode, column, row, cols, rows),
      // Session-card pointer reorder. Each callback stays bound to the roster
      // maps THIS render drew, so Main drives them with the presentation whose
      // frame it actually wrote and no packet can resolve against a newer order.
      beginSessionPointerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.beginSessionPointerFrom(displayedRoster, column, row, cols, rows),
      updateSessionPointerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.updateSessionPointerFrom(displayedRoster, column, row, cols, rows),
      finishSessionPointerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.finishSessionPointerFrom(displayedRoster, column, row, cols, rows),
      tickSessionPointerEdge: (): boolean =>
        this.tickSessionPointerEdgeFrom(displayedRoster),
      // Only one form-slot pane is ever drawn by one render, so the captured
      // maps dispatch to exactly the surface the operator saw (or to neither).
      activateFormRowAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateFormHostPickerAtFrom(displayedFormHostPicker, column, row, cols, rows)
          || this.activateFormCreateAtFrom(displayedFormCreate, column, row, cols, rows)
          || this.activateFormHostAtFrom(displayedFormHost, column, row, cols, rows)
          || this.activateFormProviderAtFrom(displayedFormProvider, column, row, cols, rows)
          || this.activateFormWorkspaceAtFrom(displayedMode, column, row, cols, rows)
          || (displayedSavedRows !== undefined
            ? this.activateSavedAtFrom(displayedSavedRows, column, row, cols, rows)
            : this.activatePeerAtFrom(displayedPeerRows, column, row, cols, rows, peerOptInPointerEpoch))
          || this.activateSettingsAtFrom(displayedSettingsRows, column, row, cols, rows)
          || this.themePane.activateAt(displayedThemeRows, column, row, cols, rows)
          || this.loggingPane.activateAt(displayedLogging, column, row, cols, rows)
          // A press on the drawn editable text places the native caret (#714)
          // through the same written-frame press route; it activates nothing.
          || displayedFormTextFields.some((field) => this.placeFormFieldCaretFrom(field, column, row, cols, rows))
          || this.placeSavedQueryCaretFrom(displayedSavedQuery, column, row, cols, rows)
          || this.placeReviewSettingsQueryCaretFrom(displayedReviewSettingsScreen, column, row, cols, rows),
      // Review-settings list rows (#723). Each callback stays bound to the
      // screen THIS render drew, so Main drives them with the presentation
      // whose frame it actually wrote and no packet can reach a screen the
      // operator never saw. The press is held to completion by Main, exactly
      // like a session-card gesture.
      beginReviewPointerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.beginReviewPointerFrom(displayedReviewSettingsScreen, column, row, cols, rows),
      // The motion packet only marks the press as moved, so its coordinate is
      // deliberately not read: ANY motion retires activation eligibility.
      updateReviewPointerAt: (_column: number, _row: number, cols: number, rows: number): boolean =>
        this.updateReviewPointerFrom(displayedReviewSettingsScreen, cols, rows),
      finishReviewPointerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.finishReviewPointerFrom(displayedReviewSettingsScreen, column, row, cols, rows),
      scrollReviewSettingsAt: (
        column: number,
        row: number,
        cols: number,
        rows: number,
        direction: SidebarScrollDirection,
      ): boolean => this.scrollReviewSettingsFrom(displayedReviewSettingsScreen, column, row, cols, rows, direction),
      cancelReviewPointer: (): void => this.cancelReviewPointer(),
      scrollFormHostPickerAt: (
        column: number,
        row: number,
        cols: number,
        rows: number,
        direction: SidebarScrollDirection,
      ): boolean => this.scrollFormHostPickerFrom(displayedFormHostPicker, column, row, cols, rows, direction),
    });
  }

  /** Which editor slot the open form's single field currently holds. */
  private formTextFieldSlot(): string {
    if (this.formKind === "new") {
      return this.newFormActiveSlot === "workspace" ? "new" : `new:${this.newFormActiveSlot}`;
    }
    if (this.formKind === "shortcuts") return this.shortcutPane.fieldSlot;
    if (this.formKind === "logging") return this.loggingPane.fieldSlot;
    if (this.formKind === "peer-field") return `peer:${this.peerFieldTarget?.purpose ?? ""}`;
    if (this.formKind === "host-resources" && this.hostResourcesTransaction) {
      return `host-resources:${this.reviewSettingsSession?.id ?? ""}`;
    }
    if (this.formKind === "review-settings") return `review-settings:${this.reviewSettingsSession?.id ?? ""}`;
    return this.formKind ?? "";
  }

  /**
   * Retain the region one complete form render wrote for the active field. A
   * label wider than its reserved gutter (clipped by the row writer) leaves no
   * trustworthy column origin, so no region is retained for it.
   */
  private captureFormTextFieldDisplay(
    field: SessionHostTextField,
    frame: SessionHostFieldRender,
    prefix: string,
    prefixWidth: number,
    top: number,
    drawnRows: number,
    cols: number,
    rows: number,
    firstRow = 0,
    slot = this.formTextFieldSlot(),
  ): void {
    const formKind = this.formKind;
    // One written pointer target per drawn editable row (#857 review): the
    // New form captures every field row it actually drew — Workspace, Git URL,
    // and branch-or-tag — each with its own slot, so a press on any visible
    // row can place the caret and take the keyboard. Forms outside the New
    // form keep their single-slot behavior: each capture replaces the list.
    if (formKind !== "new") this.formTextFieldDisplays = [];
    if (formKind !== "new" && formKind !== "edit" && formKind !== "shortcuts" && formKind !== "logging"
      && formKind !== "peer-field" && formKind !== "review-settings") return;
    if (visibleWidth(prefix) !== prefixWidth || drawnRows < 1 || frame.lines.length < drawnRows) return;
    // The mouse methods are optional: a field without them stays keyboard-only.
    if (typeof field.mouseFrameKey !== "function" || typeof field.handleMouse !== "function") return;
    const frameKey = field.mouseFrameKey();
    if (frameKey === undefined) return;
    this.formTextFieldDisplays = [...this.formTextFieldDisplays, Object.freeze({
      formKind,
      formGeneration: this.formGeneration,
      ...(formKind === "review-settings" ? { reviewSettingsViewRevision: this.reviewSettingsViewRevision } : {}),
      slot,
      field,
      cols,
      rows,
      region: Object.freeze({
        left: prefixWidth,
        top,
        width: Math.max(1, cols - prefixWidth),
        rows: drawnRows,
        firstRow,
        height: frame.lines.length,
      }),
      frameKey,
    })];
  }

  /**
   * Places the native caret for a press on the editable text of the field the
   * captured, WRITTEN render drew (#714). The press is host-owned and already
   * authorized by Main; it becomes the pinned Editor's own completed click, so
   * every caret rule stays native. Refused (false, nothing changes) for any
   * other target, a stale or replaced field, a different form or slot, a
   * pending save/create/rename, a bracketed paste in flight, or a field whose
   * last render is no longer that written frame.
   *
   * A sibling New-form control (Host, Provider, or the workspace-creation
   * selector) holding the form's focus does not refuse: the drawn editable text
   * is part of the same visible form, so an accepted press hands the form's one
   * focus back to the field — exactly the state Escape/Tab leave behind — and
   * changes no Host, Provider, or create choice and runs no control action.
   */
  private placeFormFieldCaretFrom(
    shown: DisplayedFormTextField | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (shown === undefined || !this._visible || this._focus !== "form"
      || !validHitGeometry(column, row, cols, rows) || shown.cols !== cols || shown.rows !== rows) return false;
    // A New form draws one field live at a time (#857): the press names the
    // slot it was drawn for, and the slot's CURRENT field must be that very
    // instance. Every other form keeps its single-slot comparison unchanged.
    const cloneSlot = CLONE_SLOTS.find((slot) => shown.slot === `new:${slot}`);
    const field = cloneSlot === undefined ? this.formField : this.cloneInputs[cloneSlot].field;
    if (field === undefined || field !== shown.field || this.formKind !== shown.formKind
      || this.formGeneration !== shown.formGeneration
      || (shown.formKind !== "new" && this.formTextFieldSlot() !== shown.slot)) return false;
    if (this.pendingCreate !== undefined || this.pendingRename !== undefined
      || this.pendingShortcutSave !== undefined || this.formHostPicker !== undefined
      || (this.formKind === "logging" && this.loggingPane.savePending)) return false;
    // A review-settings value (#653) is a caret target only while its own open
    // edit still owns this exact field generation.
    if (shown.formKind === "review-settings" && (!this.reviewSettingsTextOwnsField()
      || shown.reviewSettingsViewRevision !== this.reviewSettingsViewRevision)) return false;
    if (this.formPasteActive || this.formPasteCarry.length > 0) return false;
    if (this.peerConsentConfirmationActive || this.peerRepairConfirmationActive) return false;
    if (typeof field.mouseFrameKey !== "function" || field.mouseFrameKey() !== shown.frameKey) return false;
    // A Git clone slot the CURRENT render reports hidden refuses even if its
    // stale region was captured while drawn (#857 review).
    if (cloneSlot !== undefined && !this.cloneSlotDrawn(cloneSlot)) return false;
    const result = routeNativeTextFieldMouse(field, hostCaretEvent("editor", column, row, cols, rows), shown.region);
    if (!nativeMouseHandled(result)) return false;
    // Focus only: the same mutual exclusion the keyboard ring keeps, with every
    // selection and intent left exactly as it was. The pressed row's slot takes
    // the keyboard, exactly as Tab would (#857).
    this.focusNewForm(cloneSlot ?? "workspace");
    this.onInvalidate?.();
    return true;
  }

  /**
   * Places the native Input caret for a press on the Saved query row the
   * captured, WRITTEN picker render drew (#714): the pinned Input's own press
   * convention and horizontal scroll window, nothing else. Refused during a
   * pending open/delete, during a bracketed paste, or when the Input's current
   * render is not the written row. While the picker's Host line owns focus an
   * accepted press returns that focus to the query (as Tab/Escape do) without
   * cycling or otherwise changing the Host choice.
   */
  private placeSavedQueryCaretFrom(
    shown: DisplayedSavedQuery | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (shown === undefined || !this._visible || this._focus !== "form" || this.formKind !== "saved"
      || !validHitGeometry(column, row, cols, rows) || shown.cols !== cols || shown.rows !== rows) return false;
    const input = this.savedQueryInput;
    if (input === undefined || input !== shown.input || this.savedPickerId !== shown.pickerId
      || typeof input.handleMouse !== "function") return false;
    if (this.formPasteActive || this.formPasteCarry.length > 0) return false;
    if (this.peerConsentConfirmationActive || this.peerRepairConfirmationActive) return false;
    if (this.pendingSavedOpen !== undefined || this.pendingSavedDeleteCheck !== undefined
      || this.savedDeleteTarget !== undefined || this.savedDeleteOperation !== undefined
      || this.pendingRemoteSavedResume !== undefined || this.pendingRemoteSavedDeleteCheck !== undefined
      || this.remoteSavedDeleteTarget !== undefined || this.remoteSavedDeleteOperation !== undefined) return false;
    if (!this.placeQueryInputCaret(input, shown.source, shown.region, column, row, cols, rows)) return false;
    this.savedHostFocused = false;
    this.onInvalidate?.();
    return true;
  }

  /** Native caret placement in a query Input whose current render is still the drawn row. */
  private placeQueryInputCaret(
    input: SidebarSavedQueryInput,
    source: string,
    region: NativeTextFieldRegion,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (typeof input.handleMouse !== "function") return false;
    let current: string | undefined;
    try { current = input.render(cols)[0]; } catch { return false; }
    if (current !== source) return false;
    return nativeMouseHandled(routeNativeTextFieldMouse(
      { handleMouse: (event) => input.handleMouse?.(event) },
      hostCaretEvent("input", column, row, cols, rows), region,
    ));
  }

  /** The shared screen machinery serves Review settings and Host resources. */
  private reviewSettingsSurfaceActive(): boolean {
    return this.formKind === "review-settings"
      || (this.formKind === "host-resources" && this.hostResourcesTransaction);
  }

  /** True while the open review-settings text edit (#653) still owns the current form field generation. */
  private reviewSettingsTextOwnsField(): boolean {
    const session = this.reviewSettingsSession;
    return session !== undefined && !session.closed && this.formKind === "review-settings"
      && session.text !== undefined && session.text.fieldGeneration === this.formGeneration;
  }

  /**
   * Places the native caret in a review-settings screen's editable query
   * (#653: the shared deny picker's query Input) for a press on the rows the
   * captured, WRITTEN review-settings render drew. The press is delivered
   * through the shared #714 route to the screen component's own optional
   * `handleMouse`, in the pinned Input's press convention; the component
   * itself forwards only presses on its written query row to that Input, so a
   * press on a list row, title, or hint selects, toggles, confirms, or saves
   * nothing. Refused (false, nothing changes) unless the same open and screen
   * are still current, Main's writer receipt covers exactly that frame with no
   * view change since, no text edit or bracketed paste is in progress, and
   * the component reports the press handled.
   */
  private placeReviewSettingsQueryCaretFrom(
    shown: DisplayedReviewSettingsScreen | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (shown === undefined || !this._visible || this._focus !== "form" || !this.reviewSettingsSurfaceActive()
      || !validHitGeometry(column, row, cols, rows) || shown.cols !== cols || shown.rows !== rows) return false;
    const session = this.reviewSettingsSession;
    if (session === undefined || session.closed || session.id !== shown.sessionId || session.text !== undefined) return false;
    const screen = session.screen;
    if (screen === undefined || screen.id !== shown.screenId || typeof screen.component.handleMouse !== "function") return false;
    if (this.reviewSettingsCandidate?.token !== shown.renderToken
      || this.reviewSettingsViewRevision !== shown.viewRevision
      || !this.reviewSettingsScreenDrawn(session, screen.id)) return false;
    if (this.peerConsentConfirmationActive || this.peerRepairConfirmationActive) return false;
    // A press this pane's own WRITTEN screen claims resolves a parked lone-ESC
    // prefix (#789): the press belongs to Review settings, no byte preceded it to
    // continue the opener, and a pointer report never can. Entering this route at
    // all proves nothing, so it happens only here, and the paste check below stays
    // in front of the routing exactly as before.
    this.resolveLoneEscapePasteCarry();
    if (this.formPasteActive || this.formPasteCarry.length > 0) return false;
    // The caret route owns the QUERY row only. Now that a screen reports the
    // rows its list actually drew, a coordinate inside them belongs to the held
    // list gesture (#723) and is refused here, so this route can never highlight
    // a row and the two routes stay disjoint by construction.
    if (this.reviewListRowFrom(shown, screen.component, column, row)) return false;
    let result: ReturnType<typeof routeNativeTextFieldMouse>;
    try {
      result = session.keybindings.run(() => routeNativeTextFieldMouse(
        screen.component,
        hostCaretEvent("input", column, row, cols, rows),
        shown.region,
      ));
    } catch {
      return false;
    }
    if (!nativeMouseHandled(result)) return false;
    // The screen's own view changed (its caret moved): no confirm or save may
    // use a frame drawn before this press.
    this.reviewSettingsPointer = undefined;
    this.reviewSettingsViewRevision += 1;
    this.onInvalidate?.();
    return true;
  }

  /**
   * True while a Review-settings list press is held and could still activate
   * (#723). Main reconciles its own ownership against this so a press this
   * module has already retired cannot be completed from a stale frame.
   */
  get reviewPointerActive(): boolean {
    return this.reviewSettingsPointer !== undefined;
  }

  /** Retire a held Review-settings list press with no action of any kind. */
  cancelReviewPointer(): void {
    this.reviewSettingsPointer = undefined;
  }

  /**
   * Resolves the paste fence's lone-ESC carry for one fresh host pointer press
   * that THIS pane's own written Review-settings screen already claimed (#789).
   * The fence parks an ESC byte because a bracketed-paste opener can be split
   * across reads, and the pinned decoder can hand the host that ESC on its own:
   * StdinBuffer holds a buffered lone ESC only up to its escape timeout and then
   * flushes it as its own sequence, which is what left the byte parked after the
   * operator's Escape and refused their FIRST press on the screen that replaced
   * the settled one. A press of a proven Review-settings screen resolves that
   * hypothesis, because no byte preceded it to continue the opener and a pointer
   * report never can.
   *
   * Callers hold the contract: never from an entry point that has not yet tied
   * the press to a current written Review-settings screen — Main routes a press
   * in ANY form slot through this pane's entry, and an unrelated form's press
   * must leave the shared fence (and that form's own caret refusal) untouched.
   * Only the exact one-byte ESC carry is resolved: an active or streaming paste,
   * and any longer partial opener, keep their fence and their continuation
   * unchanged, and the paste check itself stays in front of every routing.
   */
  private resolveLoneEscapePasteCarry(): void {
    if (this.formPasteActive) return;
    if (this.formPasteCarry === "\x1b") this.formPasteCarry = "";
  }

  /**
   * The one authorization a Review-settings pointer event needs (#723): the
   * same open, screen, geometry, and WRITTEN frame the caret route requires,
   * with no text edit, bracketed paste, or pane-blocking confirmation in
   * progress. A confirming screen keeps its full-disclosure gate for a pointer
   * too: a disclosure that is not shown whole authorizes no press.
   */
  private reviewPointerAuthorizedScreen(
    shown: DisplayedReviewSettingsScreen | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
    options: { readonly wheelDrift?: boolean; readonly press?: boolean } = {},
  ): { session: ReviewSettingsSession; screen: NonNullable<ReviewSettingsSession["screen"]> } | undefined {
    if (shown === undefined || !this._visible || this._focus !== "form" || !this.reviewSettingsSurfaceActive()
      || !validHitGeometry(column, row, cols, rows) || shown.cols !== cols || shown.rows !== rows) return undefined;
    const session = this.reviewSettingsSession;
    if (session === undefined || session.closed || session.id !== shown.sessionId || session.text !== undefined) {
      return undefined;
    }
    const screen = session.screen;
    if (screen === undefined || screen.id !== shown.screenId) return undefined;
    if (typeof screen.component.handleMouse !== "function"
      || typeof screen.component.listMouseRegion !== "function") return undefined;
    const candidate = this.reviewSettingsCandidate;
    // A press, a release, and a motion need the exact written frame. Only a
    // wheel report may additionally run inside this route's own burst.
    const exact = candidate?.token === shown.renderToken && this.reviewSettingsScreenDrawn(session, screen.id);
    if (!exact
      && !(options.wheelDrift === true && this.reviewSettingsWheelContinues(shown, cols, rows, candidate))) {
      return undefined;
    }
    if (this.peerConsentConfirmationActive || this.peerRepairConfirmationActive) return undefined;
    if (screen.disclosure !== undefined
      && (!shown.disclosed || candidate?.disclosed !== true
        || screen.disclosureClipped === true || screen.disclosureOverflow === true)) return undefined;
    // Only a fresh PRESS whose screen, written frame, and ownership the checks
    // above already proved resolves the parked lone-ESC prefix (#789). A wheel
    // report, a release, or a motion never resolves it, an active paste keeps its
    // fence, and the paste check stays in front of every routing below.
    if (options.press === true) this.resolveLoneEscapePasteCarry();
    if (this.formPasteActive || this.formPasteCarry.length > 0) return undefined;
    return { session, screen };
  }

  /**
   * Whether a WHEEL report may still run against `shown` (#723).
   *
   * A notch advances the screen's view revision, and the pane composes a new
   * candidate for it at once, while the writer may still be throttled or
   * blocked: the frame the operator is actually looking at is the one the burst
   * started from. So the burst is a revision span rooted in that WRITTEN frame
   * and extended only by the notches this route accepted, which keeps the burst
   * of reports a real terminal delivers working until a frame is written. Any
   * other change — a notice, a key, a filter, a resize — moves the revision
   * outside the span and revokes the old frame, and a fresh written receipt is
   * always required again for a press, a caret, a confirmation, or a save.
   */
  private reviewSettingsWheelContinues(
    shown: DisplayedReviewSettingsScreen,
    cols: number,
    rows: number,
    candidate: ReviewSettingsCandidate | undefined,
  ): boolean {
    const burst = this.reviewSettingsWheelBurst;
    if (burst === undefined) return false;
    // The live view is exactly where this burst's own notches left it.
    if (burst.through !== this.reviewSettingsViewRevision) return false;
    // The burst belongs to this open, this screen, and this pane geometry.
    if (burst.origin.sessionId !== shown.sessionId || burst.origin.screenId !== shown.screenId
      || burst.origin.cols !== cols || burst.origin.rows !== rows) return false;
    // `shown` is the frame still on screen: either that written frame itself or
    // a later composition of the same screen, never one ahead of the burst.
    if (shown.renderToken !== burst.origin.renderToken && shown.viewRevision <= burst.origin.viewRevision) {
      return false;
    }
    if (shown.viewRevision > burst.through) return false;
    // The newest composition still belongs to this screen at this geometry.
    return candidate !== undefined
      && candidate.sessionId === shown.sessionId && candidate.screenId === shown.screenId
      && candidate.cols === cols && candidate.rows === rows;
  }

  /**
   * The component-local row the given pane row maps onto inside the screen's
   * drawn LIST rows, or undefined when the coordinate is not on one. The
   * bounds are the ones the screen recorded from its own last render, so a
   * query row, a title, a hint, a border, or a since-reflowed list is never
   * read as a row.
   */
  private reviewListRowFrom(
    shown: DisplayedReviewSettingsScreen,
    screen: ReviewSettingsComponent,
    column: number,
    row: number,
  ): boolean {
    const list = screen.listMouseRegion?.();
    if (list === undefined) return false;
    const local = translateTextFieldMouse(
      hostListPointerEvent("press", column, row, shown.cols, shown.rows),
      shown.region,
    );
    if (local === undefined) return false;
    return local.x >= list.left && local.x < list.left + list.width
      && local.y >= list.top && local.y < list.top + list.rows;
  }

  /** Deliver one host-owned Review-settings list phase to the screen's list. */
  private routeReviewListPointer(
    session: ReviewSettingsSession,
    screen: NonNullable<ReviewSettingsSession["screen"]>,
    region: NativeTextFieldRegion,
    kind: "press" | "click" | "wheel",
    column: number,
    row: number,
    cols: number,
    rows: number,
    wheelDelta?: number,
  ): TextFieldMouseResult | undefined {
    let result: TextFieldMouseResult | undefined;
    try {
      result = session.keybindings.run(() => routeNativeTextFieldMouse(
        screen.component,
        hostListPointerEvent(kind, column, row, cols, rows, wheelDelta),
        region,
      ));
    } catch {
      return undefined;
    }
    return typeof result === "object" && result !== null ? result : undefined;
  }

  /**
   * Begins one Review-settings list press (#723). The press goes to the pinned
   * list's own handler in its own press convention, so the list highlights the
   * drawn row under the pointer; nothing is activated here, and nothing is
   * forwarded at all unless the whole written-frame authorization holds.
   */
  private beginReviewPointerFrom(
    shown: DisplayedReviewSettingsScreen | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (this.reviewSettingsPointer !== undefined) return false;
    const current = this.reviewPointerAuthorizedScreen(shown, column, row, cols, rows, { press: true });
    if (current === undefined || shown === undefined) return false;
    if (!this.reviewListRowFrom(shown, current.screen.component, column, row)) return false;
    if (!nativeMouseHandled(this.routeReviewListPointer(
      current.session, current.screen, shown.region, "press", column, row, cols, rows,
    ))) {
      return false;
    }
    // Recorded AFTER the press: the press's own highlight is allowed to have
    // moved the view exactly once, and any further move retires the press. The
    // receipt the press was authorized against is recorded too, because a real
    // terminal can deliver the release before the highlight's own repaint has
    // been composed, and that press's own redraw is not an unrelated change.
    this.reviewSettingsPointer = {
      sessionId: current.session.id,
      screenId: current.screen.id,
      component: current.screen.component,
      cols,
      rows,
      region: shown.region,
      column,
      row,
      renderToken: shown.renderToken,
      authorizedViewRevision: shown.viewRevision,
      viewRevision: this.reviewSettingsViewRevision,
      dragged: false,
    };
    this.onInvalidate?.();
    return true;
  }

  /** Mark a held Review-settings press as moved: its release can never activate. */
  private updateReviewPointerFrom(
    shown: DisplayedReviewSettingsScreen | undefined,
    cols: number,
    rows: number,
  ): boolean {
    const press = this.reviewSettingsPointer;
    if (press === undefined) return false;
    if (!this.reviewPointerStillLive(press, shown, cols, rows)) {
      this.reviewSettingsPointer = undefined;
      return false;
    }
    press.dragged = true;
    return true;
  }

  /**
   * Ends a held Review-settings press exactly once: only a stationary release
   * over the row the press highlighted, with nothing unrelated changed, becomes
   * the native click that activates it.
   */
  private finishReviewPointerFrom(
    shown: DisplayedReviewSettingsScreen | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    const press = this.reviewSettingsPointer;
    this.reviewSettingsPointer = undefined;
    if (press === undefined || press.dragged) return false;
    if (press.column !== column || press.row !== row) return false;
    if (!this.reviewPointerStillLive(press, shown, cols, rows)) return false;
    const session = this.reviewSettingsSession;
    const screen = session?.screen;
    if (session === undefined || screen === undefined || shown === undefined) return false;
    // The disclosure gate is re-checked against the frame the release is
    // evaluated on: a pointer can never answer a confirmation whose disclosure
    // the operator was not shown whole.
    if (screen.disclosure !== undefined
      && (this.reviewSettingsCandidate?.disclosed !== true
        || screen.disclosureClipped === true || screen.disclosureOverflow === true)) return false;
    if (!nativeMouseHandled(this.routeReviewListPointer(
      session, screen, press.region, "click", column, row, cols, rows,
    ))) {
      return false;
    }
    this.reviewSettingsViewRevision += 1;
    this.onInvalidate?.();
    return true;
  }

  /** One vertical wheel report over the drawn Review-settings list rows. */
  private scrollReviewSettingsFrom(
    shown: DisplayedReviewSettingsScreen | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
    direction: SidebarScrollDirection,
  ): boolean {
    // A wheel is unrelated input for any press still held.
    this.reviewSettingsPointer = undefined;
    const current = this.reviewPointerAuthorizedScreen(shown, column, row, cols, rows, { wheelDrift: true });
    if (current === undefined || shown === undefined) return false;
    if (!this.reviewListRowFrom(shown, current.screen.component, column, row)) return false;
    const before = this.reviewSettingsViewRevision;
    const result = this.routeReviewListPointer(
      current.session, current.screen, shown.region, "wheel", column, row, cols, rows, direction,
    );
    if (!nativeMouseHandled(result)) return false;
    // Only a notch that actually moved the highlight extends the burst, and only
    // by the one revision the screen's own repaint request accounts for: a
    // clamped report changed nothing, and any other change to the revision is
    // not this route's work, so the span stops here (#723).
    if (result?.render !== false && this.reviewSettingsViewRevision === before + 1) {
      const previous = this.reviewSettingsWheelBurst;
      const origin = previous !== undefined && previous.through === before
        && previous.origin.sessionId === shown.sessionId && previous.origin.screenId === shown.screenId
        ? previous.origin
        : shown;
      this.reviewSettingsWheelBurst = { origin, through: this.reviewSettingsViewRevision };
    }
    this.onInvalidate?.();
    return true;
  }

  /**
   * True while a held Review-settings press still describes what is on screen:
   * the same open, screen, and component instance, the same pane geometry, and
   * a view the press itself is responsible for. Every other change — a notice,
   * a forwarded key, a filter, a hidden or refocused pane, another host's saved
   * values loaded into the same UI — retires it.
   */
  private reviewPointerStillLive(
    press: ReviewListPress,
    shown: DisplayedReviewSettingsScreen | undefined,
    cols: number,
    rows: number,
  ): boolean {
    if (!this._visible || this._focus !== "form" || !this.reviewSettingsSurfaceActive()) return false;
    if (shown !== undefined && (shown.cols !== cols || shown.rows !== rows)) return false;
    if (press.cols !== cols || press.rows !== rows) return false;
    const session = this.reviewSettingsSession;
    if (session === undefined || session.closed || session.id !== press.sessionId) return false;
    if (session.text !== undefined) return false;
    const screen = session.screen;
    if (screen === undefined || screen.id !== press.screenId || screen.component !== press.component) return false;
    // Only the press's own highlight may have moved the view. The candidate may
    // have been redrawn (a new receipt for the same screen and revision), but a
    // notice, an edit, or a filter always moves the revision and retires it.
    const candidate = this.reviewSettingsCandidate;
    if (candidate === undefined || candidate.sessionId !== press.sessionId || candidate.screenId !== press.screenId) {
      return false;
    }
    // The only permitted move is the press's own highlight. Its repaint may not
    // have been composed yet when a real terminal delivers the release in the
    // same input turn, so the receipt still standing may be the very one the
    // press was authorized against; anything else fails both alternatives.
    if (this.reviewSettingsViewRevision !== press.viewRevision) return false;
    return candidate.viewRevision === press.viewRevision || candidate.token === press.renderToken;
  }

  /**
   * The written remote-close highlight of one roster render record, or
   * undefined when that render did not draw a complete remote card as its
   * highlight. Only the drawn region's own entry is used, never a newer
   * projection or the logical selection alone.
   */
  private remoteCloseRowFrom(shown: DisplayedRoster | undefined): SidebarRemoteCloseRow | undefined {
    // The DRAWN highlight decides, never the logical selection: a capture from
    // an older record must describe the row that record actually marked.
    const key = shown?.selectedKey;
    if (shown === undefined || key === undefined) return undefined;
    if (shown.focus !== "sidebar" || shown.signature !== this.rosterSignature()) return undefined;
    const region = shown.regions.get(key);
    const entry = region?.entry;
    if (region === undefined || entry === undefined) return undefined;
    if (entry.kind !== "remote" || entry.remote === undefined) return undefined;
    if (region.height !== this.entryHeight(entry)) return undefined;
    const remote = entry.remote;
    return Object.freeze({
      hostId: remote.hostId,
      hostRunId: remote.hostRunId,
      rowId: remote.row.id,
      row: region.row,
      height: region.height,
      cols: shown.cols,
      rows: shown.rows,
      focus: shown.focus,
      lifecycle: remote.row.lifecycle,
      hasLiveProcess: remote.row.hasLiveProcess,
      idle: isCompleteIdle(remote.row),
      title: remoteCardTitle(remote),
      hostLabel: sanitizeBounded(remote.hostLabel, PEER_LABEL_MAX_CODEPOINTS),
    });
  }

  /**
   * The remote-close target this sidebar's last complete roster render drew as
   * its highlight. Undefined when that card is not a fully drawn remote row, or
   * when the projection carried no owner run (a Close is never guessed).
   */
  private drawnRemoteCloseTarget(): FrozenRemoteCloseTarget | undefined {
    const shown = this.displayedRoster;
    if (shown === undefined || shown.selectedKey === undefined
      || shown.selectedKey !== this.selectedEntryKey) return undefined;
    const drawn = this.remoteCloseRowFrom(shown);
    if (drawn === undefined || drawn.hostRunId === null || drawn.hostRunId.length === 0) return undefined;
    return Object.freeze({
      hostId: drawn.hostId,
      hostRunId: drawn.hostRunId,
      rowId: drawn.rowId,
      title: drawn.title,
      hostLabel: drawn.hostLabel,
    });
  }

  /**
   * Activates the exact roster entry whose complete row/card was drawn at this
   * pane-relative coordinate. Main consumes all other gestures in the visible
   * pane; this method never derives row positions independently of rendering.
   * While a right-hand host UI is open beside that written roster, a click on a
   * different row closes the UI through its own cancellation route and then
   * performs the clicked row's ordinary action once; a click on the
   * currently highlighted row is a pure no-op.
   */
  activateRosterAt(column: number, row: number, cols: number, rows: number): boolean {
    return this.activateRosterAtFrom(this.displayedRoster, column, row, cols, rows, true);
  }

  private activateRosterAtFrom(
    shown: DisplayedRoster | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
    requireCurrentSignature: boolean,
  ): boolean {
    // A right-hand host UI is only in play when it actually owns the wide
    // layout's right pane slot; the written-roster proof below is what shows
    // the clicked picker is the one on screen beside it.
    const rightPaneOpen = this.rightHandPaneIsOpen();
    if (!this._visible
      || (this._focus !== "main" && this._focus !== "sidebar" && !rightPaneOpen)
      || !validHitGeometry(column, row, cols, rows)) return false;
    if (shown === undefined || (requireCurrentSignature
      && (shown.signature !== this.rosterSignature() || shown.focus !== this._focus))
      || shown.cols !== cols || shown.rows !== rows) return false;
    const region = [...shown.regions.values()].find((candidate) => row >= candidate.row
      && row < candidate.row + candidate.height);
    if (region === undefined || region.height !== this.entryHeight(region.entry)) return false;
    // The clicked target is the drawn entry's immutable key and activation
    // identity — never a row index — so a later reorder, state change, or
    // cancellation can only refuse it, never retarget it.
    const clicked = region.entry;
    // A captured remote presentation is a coordinate + structured target from
    // one written roster. Even when the caller's capture token is not the
    // uncaptured controller path, a reordered/replaced projection must refuse
    // it instead of resolving that coordinate against a newer order. Local
    // rows keep their existing capture semantics unchanged.
    if (clicked.kind === "remote" && shown.signature !== this.rosterSignature()) return false;
    let target = this.entries.find((entry) => entry.key === clicked.key);
    if (target === undefined || !sameSidebarEntry(target, clicked)) return false;
    if (rightPaneOpen) {
      // Same-row semantics belong to the drawn highlight, not a newer backend
      // selection. A stale captured presentation cannot cancel or swallow a click.
      if (shown.selectedKey !== this.selectedEntryKey) return false;
      // Review settings (#723) decide by the Settings row this pane belongs to,
      // not by the drawn highlight, and confirm before discarding a dirty draft.
      if (this._focus === "form" && this.formKind === "review-settings") {
        return this.leaveReviewSettingsForRosterClick(clicked);
      }
      // Clicking the row that already holds the LEFT highlight while a
      // right-hand UI is open changes nothing at all: the pane, its draft,
      // focus, selection, notices, and any pending operation stay exactly as
      // they were, and no cancellation or activation action is emitted. The
      // left highlight decides, not the native Main owner, an edit target, or
      // whichever row originally opened the pane.
      if (target.key === shown.selectedKey) return true;
      // A different row first closes that UI through its own existing
      // cancellation route, then performs the clicked row's ordinary action
      // once. Nothing is confirmed, approved, denied, submitted, or deleted by
      // the cancellation itself.
      if (!this.cancelRightHandPaneForRosterClick()) return false;
      // Re-prove the clicked target after the cancellation: a vanished or
      // changed entry is refused silently, exactly as a stale draw already is.
      target = this.entries.find((entry) => entry.key === clicked.key);
      if (target === undefined || !sameSidebarEntry(target, clicked)) return false;
    }
    return this.activateClickedRosterEntry(clicked);
  }

  /**
   * Performs the clicked roster entry's ordinary action once, against the
   * entry as it is NOW: a vanished or changed entry is refused silently, and
   * the drawn entry (never a row index) is what activates.
   */
  private activateClickedRosterEntry(clicked: SidebarEntry): boolean {
    const target = this.entries.find((entry) => entry.key === clicked.key);
    if (target === undefined || !sameSidebarEntry(target, clicked)) return false;
    const clickedItem = target.kind === "item" ? target.item : undefined;
    // A click on a DIFFERENT card supersedes an outstanding Retry even when the
    // clicked card activates nothing at all — an unavailable placeholder only
    // draws a refusal — because that refusal leaves no other trace of the newer
    // choice. The retired request can never settle over the operator's pointer.
    // The Pi exited-row resume path is deliberately untouched.
    if (this.pendingRowResume?.kind === "retry" && this.pendingRowResume.id !== clickedItem?.id) {
      this.cancelRowResume();
    }
    // #922: so does a click elsewhere while a paired host's recovery is outstanding.
    const paired = this.pendingRemoteRecovery;
    if (paired !== undefined && (target.remote?.hostId !== paired.hostId
      || target.remote.hostRunId !== paired.hostRunId || target.remote.row.id !== paired.rowId)) {
      this.pendingRemoteRecovery = undefined;
    }
    this.selectedEntryKey = target.key;
    this.desiredSelectionId = undefined;
    this.noticeError = undefined;
    // A mouse activation can originate while Main owns input. Exited-row
    // recovery is a sidebar-owned intent: move focus there before invoking the
    // existing resume guard so completeRowResume can validate the same request.
    // #912 excludes every row that offers the dedicated Retry from that legacy
    // elevation: a pointer-started Retry must not take input away from the
    // active conversation before admission, and ownership transfers only on a
    // still-current successful settlement.
    if (target.kind === "item" && target.item?.lifecycle === "exited"
      && !offersNativeRowRetry(target.item)
      && target.item.unavailable !== true && this.pendingRowResume === undefined
      && this._focus === "main") {
      this._focus = "sidebar";
    }
    this.activateEntry(clicked);
    return true;
  }

  // --- Session-card pointer interaction (press, drag, drop). ---

  /** True while a session-card press/drag is in flight. */
  get sessionPointerActive(): boolean {
    return this.sessionPointer !== undefined;
  }

  /** True while the keyboard move mode or any unfinished move preview is live. */
  get sessionMoveActive(): boolean {
    return this.sessionMoveMode || this.sessionMove !== undefined;
  }

  /**
   * Abandons the in-flight session-card pointer interaction (pane resize, TTY
   * handoff, hide, shutdown). Nothing is committed, activated, or emitted; an
   * unfinished pointer preview is dropped, and the list window returns to the
   * ordinary selection-driven scrolling.
   */
  cancelSessionPointer(): void {
    if (this.sessionPointer === undefined && !this.sessionPointerScroll) return;
    this.sessionPointer = undefined;
    this.sessionPointerScroll = false;
    this.clearPointerPreview();
    this.onInvalidate?.();
  }

  /**
   * One pointer-edge step bound to the captured map Main presented as written.
   * It never falls back to the latest render, so an unwritten frame cannot
   * advance the window.
   */
  private tickSessionPointerEdgeFrom(shown: DisplayedRoster | undefined): boolean {
    const pointer = this.sessionPointer;
    if (pointer === undefined || !pointer.dragging) return false;
    if (shown === undefined || !this._visible) return false;
    if (shown.signature !== this.rosterSignature() || shown.focus !== this._focus) return false;
    return this.scrollRosterForPointerEdge(shown, pointer.row);
  }

  /**
   * Holds one press that landed on a completely drawn session card. Nothing is
   * activated or emitted: Main keeps the gesture pending for a click or a drag,
   * and returns false for every other target so its unchanged activation path
   * keeps acting on host action rows exactly as before.
   *
   * The gate is exactly the gate of the drawn-roster click it will end as: a
   * roster that is still drawn beside a right-hand form, picker, Network review,
   * or right-pane confirmation holds the press, because that visible left
   * column keeps its ordinary click-on-release semantics (the UI's own
   * cancellation route first, then the clicked row's own action once, and a pure
   * no-op on the already-highlighted row). Falling back to a press-time
   * activation for those cards would replace that approved release semantics.
   * A confirmation that REPLACES the roster, an overlay that draws no roster at
   * this geometry, a hidden roster, a tiny or clipped map with no complete card,
   * and any map that no longer matches this pane's geometry or projection all
   * still refuse.
   */
  private beginSessionPointerFrom(
    shown: DisplayedRoster | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    // One interaction at a time, and never while the roster is hidden, covered
    // by an overlay that does not draw it, or owned by a pane that replaces it.
    if (this.sessionPointer !== undefined) return false;
    // The same right-hand-UI test the ordinary roster click uses: only a UI that
    // actually owns the wide layout's right pane slot counts, and the written
    // roster proof below is what shows the roster is really on screen beside it.
    const rightPaneOpen = this.rightHandPaneIsOpen();
    if (!this._visible
      || (this._focus !== "main" && this._focus !== "sidebar" && !rightPaneOpen)) return false;
    if (!this.sessionPointerMapCurrent(shown, column, row, cols, rows)) return false;
    const region = this.sessionRegionAt(shown, row);
    if (region === undefined) return false;
    const owner = ownerKeyForSessionEntry(region.entry);
    if (owner === undefined) return false;
    if (this.liveSessionEntryForKey(region.entry.key, sessionOrderKey(owner)) === undefined) return false;
    // A pointer press abandons an unfinished keyboard move instead of stacking
    // two interactions on one card; nothing is emitted for the abandoned one.
    this.endSessionMoveMode();
    this.sessionPointer = {
      sourceKey: region.entry.key,
      sourceOrderKey: sessionOrderKey(owner),
      membershipBaseline: this.sessionMembershipSignature(),
      dragging: false,
      row,
    };
    return true;
  }

  /**
   * Applies one motion packet: any motion makes this a DRAG (a later release can
   * then never activate a card), previews the drop position over the drawn card
   * under the pointer, and scrolls an overflowing list at its edges. Nothing is
   * committed here.
   */
  private updateSessionPointerFrom(
    shown: DisplayedRoster | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    const pointer = this.sessionPointer;
    if (pointer === undefined) return false;
    // Any update packet is motion, even one that cannot be resolved against the
    // currently drawn map. It must therefore retire click semantics permanently
    // for this gesture: a later release can never activate a card.
    pointer.dragging = true;
    if (!this.sessionPointerMapCurrent(shown, column, row, cols, rows)) {
      // Motion against a map that no longer describes the drawn roster keeps the
      // drag alive but retargets nothing: it can neither commit nor activate.
      return true;
    }
    pointer.row = row;
    if (this.scrollRosterForPointerEdge(shown, row)) {
      // The window moved; the drop position is re-previewed against the frame
      // Main writes next, never against the map that just went stale.
      return true;
    }
    if (shown.listTop !== this.listTop) {
      // A previous edge step already advanced the pending window. Until Main
      // writes and presents that frame, this map cannot retarget a drop.
      return true;
    }
    const region = this.sessionRegionAt(shown, row);
    const owner = region === undefined ? undefined : ownerKeyForSessionEntry(region.entry);
    if (region === undefined || owner === undefined
      || this.liveSessionEntryForKey(region.entry.key, sessionOrderKey(owner)) === undefined) {
      // Blank space inside the list window previews the END of the session list
      // when the session cards this map drew already include the list's last
      // session card: the append lands after that card and therefore before the
      // unchanged host action rows. Every row an entry itself occupies — a host
      // action or diagnostic row — stays a no-drop position, and so does a blank
      // remainder under a clipped non-final card of an overflowing window.
      const end = region === undefined ? this.sessionPointerEndTarget(shown, row) : undefined;
      // An established end drop has already moved the source card to the session
      // list's tail, so on the next captured frame the tail this map draws IS
      // the source. Keep that move's frozen target/placement while the pointer
      // stays inside the same valid blank end position, instead of cancelling
      // the append the operator is still pointing at.
      const established = this.sessionMove;
      if (end !== undefined && established !== undefined
        && established.via === "pointer" && established.endDrop
        && established.sourceKey === pointer.sourceKey
        && established.targetKey !== undefined && established.placement === "after"
        && (end.key === established.targetKey || end.key === pointer.sourceKey)) {
        return true;
      }
      const endOwner = end === undefined ? undefined : ownerKeyForSessionEntry(end);
      if (end !== undefined && endOwner !== undefined && end.key !== pointer.sourceKey) {
        this.sessionMove = {
          via: "pointer",
          sourceKey: pointer.sourceKey,
          sourceOrderKey: pointer.sourceOrderKey,
          membershipBaseline: pointer.membershipBaseline,
          targetKey: end.key,
          targetOrderKey: sessionOrderKey(endOwner),
          placement: "after",
          endDrop: true,
        };
        this.onInvalidate?.();
        return true;
      }
      // Nothing droppable under the pointer right now: the preview is dropped,
      // the drag stays alive, and a later packet over a real card re-previews it.
      this.clearPointerPreview();
      this.onInvalidate?.();
      return true;
    }
    if (region.entry.key === pointer.sourceKey) {
      // Once a preview has moved the source card under the pointer, the captured
      // map draws that source at its previewed drop slot. Keep the established
      // target/placement stable across that redraw instead of cancelling merely
      // because the source is now what the unchanged pointer coordinate hits.
      const current = this.sessionMove;
      if (current !== undefined && current.via === "pointer"
        && current.targetKey !== undefined
        && this.displayedRosterMatchesEntries(shown, this.previewRosterEntries())) {
        return true;
      }
      // Over the source in the committed order: there is no drop intent to keep.
      this.clearPointerPreview();
      this.onInvalidate?.();
      return true;
    }
    const previousProjection = this.previewRosterEntries();
    const sourceIndex = previousProjection.findIndex((entry) => entry.key === pointer.sourceKey);
    // Removing an offscreen source from above a scrolled window shifts a
    // different card to the old numeric top, which would move the destination
    // out from under the pointer. Anchor the first visible written entry so the
    // preview preserves the operator's viewport and drop coordinate.
    const viewportAnchor = this.sessionPointerScroll
      && sourceIndex >= 0 && sourceIndex < shown.listTop
      ? [...shown.regions.values()][0]?.entry.key
      : undefined;
    this.sessionMove = {
      via: "pointer",
      sourceKey: pointer.sourceKey,
      sourceOrderKey: pointer.sourceOrderKey,
      membershipBaseline: pointer.membershipBaseline,
      targetKey: region.entry.key,
      targetOrderKey: sessionOrderKey(owner),
      // The pointer's position INSIDE the destination card chooses the side.
      placement: row < region.row + region.height / 2 ? "before" : "after",
      endDrop: false,
    };
    if (viewportAnchor !== undefined) {
      const top = this.previewRosterEntries().findIndex((entry) => entry.key === viewportAnchor);
      if (top >= 0) this.listTop = top;
    }
    this.onInvalidate?.();
    return true;
  }

  /**
   * Ends the interaction exactly once. A press-and-release with no motion in
   * between runs the ordinary captured activation only for the very card the
   * press hit, still drawn whole on this map; a drag commits exactly one
   * `reorder-session` action when the release lands on the previewed
   * destination, and otherwise cancels with no action, no activation, and no
   * replay.
   */
  private finishSessionPointerFrom(
    shown: DisplayedRoster | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    const pointer = this.sessionPointer;
    if (pointer === undefined) return false;
    const move = this.sessionMove?.via === "pointer" ? this.sessionMove : undefined;
    const hadScrolled = this.sessionPointerScroll;
    this.sessionPointer = undefined;
    this.sessionPointerScroll = false;
    if (!pointer.dragging) {
      this.clearPointerPreview();
      if (!this.sessionPointerMapCurrent(shown, column, row, cols, rows)) return false;
      const region = this.sessionRegionAt(shown, row);
      if (region === undefined || region.entry.key !== pointer.sourceKey) return false;
      if (this.liveSessionEntryForKey(region.entry.key, pointer.sourceOrderKey) === undefined) return false;
      return this.activateRosterAtFrom(shown, column, row, cols, rows, true);
    }
    if (move === undefined || move.targetKey === undefined) {
      // A drag that scrolled the list but ended without a preview still needs
      // the ordinary selection-driven window redrawn.
      if (hadScrolled) this.onInvalidate?.();
      return false;
    }
    if (!this.sessionPointerMapCurrent(shown, column, row, cols, rows)) {
      this.clearPointerPreview();
      this.onInvalidate?.();
      return false;
    }
    const region = this.sessionRegionAt(shown, row);
    const overTarget = region !== undefined && region.entry.key === move.targetKey;
    const overPreviewedSource = region !== undefined
      && region.entry.key === move.sourceKey
      && this.displayedRosterMatchesEntries(shown, this.previewRosterEntries());
    // A previewed end-of-list drop stays a drop while the release is still in
    // the same captured end position: the blank rows directly below the last
    // drawn session card of the preview, where the moved card now sits. The
    // committed action is the ordinary `after`-the-last-session-card reorder.
    const overEndPosition = move.endDrop
      && this.sessionPointerEndTarget(shown, row) !== undefined;
    if (!overTarget && !overPreviewedSource && !overEndPosition) {
      // Released outside the session cards and outside the session list's end
      // position (a host action row, a blank remainder under a clipped
      // non-final card, a clipped/tiny map), or over the source before a preview
      // redraw: cancel, with no reorder and no activation.
      this.clearPointerPreview();
      this.onInvalidate?.();
      return false;
    }
    const committed = this.commitSessionMove(move);
    if (!committed) {
      this.clearPointerPreview();
      this.onInvalidate?.();
    }
    return committed;
  }

  /**
   * The SESSION card whose end-of-list drop position this captured map drew
   * under this blank row, or undefined when the row is not one.
   *
   * The position is bounded to the real session-list end: the row must be blank
   * (no drawn entry covers it, so a host action or diagnostic row is never one),
   * inside the list window this render drew, and the LAST session card that
   * render drew must be the last session card of the projection the map drew. A
   * blank remainder under a clipped non-final card of an overflowing window, a
   * too-small map with no drawn entry, a card drawn at a height that no longer
   * matches its entry, and any map that did not draw the current projection are
   * all refused, so an unfinished or scrolled window is never read as an end.
   */
  private sessionPointerEndTarget(
    shown: DisplayedRoster,
    row: number,
  ): SidebarEntry | undefined {
    if (shown.listRows < 1 || shown.regions.size === 0) return undefined;
    const windowEnd = shown.listStart + shown.listRows - 1;
    if (row < shown.listStart || row > windowEnd) return undefined;
    let lastSession: DisplayedRosterRegion | undefined;
    for (const region of shown.regions.values()) {
      // A row an entry occupies is that entry's own target, never blank space:
      // a host action or diagnostic row cancels instead of ending the list.
      if (row >= region.row && row < region.row + region.height) return undefined;
      // A card drawn at a height that no longer matches its entry is a stale or
      // clipped map: it authorizes no drop position at all.
      if (region.height !== this.entryHeight(region.entry)) return undefined;
      if (isSessionRosterEntry(region.entry)
        && (lastSession === undefined || region.row > lastSession.row)) {
        lastSession = region;
      }
    }
    if (lastSession === undefined || row < lastSession.row + lastSession.height) return undefined;
    // The map must have drawn exactly the projection this controller draws now,
    // from its own window, so a preview cannot be committed against a frame of
    // a different one.
    if (!this.displayedRosterMatchesEntries(shown, this.previewRosterEntries())) return undefined;
    // The real session-list end, not a blank remainder under a clipped
    // non-final card of an overflowing window.
    const tailKey = sessionListTailKey(this.previewRosterEntries());
    if (tailKey === undefined || tailKey !== lastSession.entry.key) return undefined;
    return lastSession.entry;
  }

  /** True only when the captured map still describes the roster being drawn. */
  private sessionPointerMapCurrent(
    shown: DisplayedRoster | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): shown is DisplayedRoster {
    if (shown === undefined || !this._visible) return false;
    if (!validHitGeometry(column, row, cols, rows)) return false;
    // The packet's pane geometry is this map's geometry or nothing applies.
    if (shown.cols !== cols || shown.rows !== rows) return false;
    // And the map still describes the roster the controller draws: a reordered,
    // replaced, hidden, or re-focused roster refuses rather than resolving a
    // coordinate against a newer order. Tiny/clipped maps hold no regions at all.
    if (shown.signature !== this.rosterSignature() || shown.focus !== this._focus) return false;
    return true;
  }

  /** The completely drawn SESSION card covering this drawn row, or undefined. */
  private sessionRegionAt(shown: DisplayedRoster, row: number): DisplayedRosterRegion | undefined {
    const region = [...shown.regions.values()].find((candidate) => row >= candidate.row
      && row < candidate.row + candidate.height);
    if (region === undefined) return undefined;
    // A clipped card, a card whose expansion changed since the draw, a blank
    // row, and every host action/diagnostic row are never reorder targets.
    if (region.height !== this.entryHeight(region.entry)) return undefined;
    if (!isSessionRosterEntry(region.entry)) return undefined;
    return region;
  }

  /**
   * True only when this captured map drew exactly the given projection from its
   * own list window. It is how a pointer gesture recognizes that a frame already
   * shows its transient preview (the moved card now occupies the drop slot), so
   * a release or motion can keep that drop intent stable. It never reads or
   * changes the committed roster order.
   */
  private displayedRosterMatchesEntries(
    shown: DisplayedRoster,
    entries: readonly SidebarEntry[],
  ): boolean {
    const regions = [...shown.regions.values()];
    if (regions.length === 0 || shown.listRows < 1) return false;
    for (let index = 0; index < regions.length; index += 1) {
      const expected = entries[shown.listTop + index];
      if (expected === undefined || expected.key !== regions[index].entry.key) return false;
    }
    return true;
  }

  /**
   * The selected entry's exact index in the projection the RETAINED render drew
   * (its own render receipt), or `undefined` when that render highlighted a
   * different entry. A partial window cannot identify which full permutation
   * produced it — after a previewed `B,A,C,D,…` a window starting at `C` matches
   * both the committed and the previewed order — so the index is recorded at
   * render time instead of guessed from the drawn regions. This is how a step of
   * an in-progress move is recognized even when a wheel scroll had already moved
   * the window past the card being moved, while a further wheel notch (same
   * projected index) is never mistaken for one.
   */
  private drawnIndexOfKey(
    shown: DisplayedRoster,
    key: string | undefined,
  ): number | undefined {
    return key !== undefined && shown.selectedKey === key ? shown.selectedIndex : undefined;
  }

  /**
   * The whole-card window bounds this projection can be drawn inside: the total
   * entry height, and the largest `listTop` whose COMPLETE tail still fits the
   * available rows (the topmost window the renderer's own tail rule lands on).
   * The wheel notch (#439) and a session-drag edge step (#477) clamp with these
   * same values, because the renderer draws only whole entries and stops at the
   * first one that does not fit: a window outside this bound would be drawn
   * empty, and (with no drawn region) would disable every later mover until
   * something else rescued the pane.
   */
  private rosterUsableTopBound(
    entries: readonly SidebarEntry[],
    listRows: number,
  ): { totalHeight: number; lastTop: number } {
    let totalHeight = 0;
    for (const entry of entries) totalHeight += this.entryHeight(entry);
    let lastTop = 0;
    let tail = 0;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const height = this.entryHeight(entries[index]);
      if (tail + height > listRows) break;
      tail += height;
      lastTop = index;
    }
    return { totalHeight, lastTop };
  }

  /**
   * One entry of edge scrolling for a session drag, so a position that is
   * currently offscreen becomes reachable. Only a map that still describes the
   * window the controller draws may move it, so a held, refused, or superseded
   * frame can never scroll against geometry that was never written. This is
   * motion-driven; a stationary hold is Main's scheduling decision through the
   * captured presentation's `tickSessionPointerEdge`, because this module owns
   * no timer.
   *
   * The step moves the SAME single viewport the wheel moves and is bounded by
   * the SAME whole-card rule (#439): it may only land on an entry index inside
   * the usable window bound, and the entry it lands on must fit the available
   * rows completely, in BOTH directions. Without that bound a step onto a card
   * taller than the list window (a 6-row remote card under a 5-row window) draws
   * no entry at all, which leaves the pane blank, strands the drag over no card
   * and no end position, and survives the release. A refused step keeps the
   * usable window that is actually on screen; `listTop` stays the one viewport
   * position.
   */
  private scrollRosterForPointerEdge(shown: DisplayedRoster, row: number): boolean {
    const current = this.displayedRoster;
    if (current === undefined
      || shown.cols !== current.cols
      || shown.rows !== current.rows
      || shown.listTop !== this.listTop
      || shown.listTop !== current.listTop
      || shown.listRows !== current.listRows
      || shown.listStart !== current.listStart) {
      return false;
    }
    if (shown.listRows < 1) return false;
    const entries = this.previewRosterEntries();
    const bound = this.rosterUsableTopBound(entries, shown.listRows);
    // A list whose every entry already fits the available rows has nothing
    // off-screen to reveal, exactly as in the wheel path.
    if (bound.totalHeight <= shown.listRows) return false;
    // The very last row of the list window (usually the blank remainder under a
    // clipped card) scrolls the window down; the very first row scrolls it up.
    // Every interior row stays a drop target, so edge scrolling cannot steal a
    // deliberate drop on a drawn card.
    const down = row >= shown.listStart + shown.listRows - 1;
    if (!down && row > shown.listStart) return false;
    const next = down
      ? Math.min(shown.listTop + 1, bound.lastTop)
      : shown.listTop - 1;
    const nextEntry = entries[next];
    if (next < 0 || next === shown.listTop
      || nextEntry === undefined
      || this.entryHeight(nextEntry) > shown.listRows) {
      return false;
    }
    this.sessionPointerScroll = true;
    this.listTop = next;
    this.onInvalidate?.();
    return true;
  }

  /** Drops an unfinished pointer preview only; the interaction itself is untouched. */
  private clearPointerPreview(): void {
    if (this.sessionMove?.via === "pointer") this.sessionMove = undefined;
  }

  /**
   * One wheel notch over the roster pane a written frame actually drew (#439).
   * The current implementation steps the viewport by one entry index; that unit
   * is internal, not a documented rows-per-notch value.
   * The same drawn-pane fence as roster activation decides the target: the
   * roster must still be visible, still carry the current projection, and
   * still be the pane drawn at exactly this geometry, so a hidden, replaced,
   * too-small, or since-changed roster is refused rather than scrolled blind.
   * `listTop` remains the only viewport position (an entry index), and the
   * clamp mirrors what the render's own tail rule lands on, so a wheel at the
   * first/last page or over a list that fits one page changes nothing at all.
   * A destination whose first entry cannot fit the available list rows is
   * refused too: the renderer draws only whole entries, so committing it would
   * leave a usable window blank and (with no drawn region) disable every later
   * wheel report until some other change rescued the pane.
   * The highlighted entry, focus, visibility, and every activation target stay
   * exactly as they were.
   */
  private scrollRosterViewFrom(
    shown: DisplayedRoster | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
    direction: SidebarScrollDirection,
  ): boolean {
    if (direction !== -1 && direction !== 1) return false;
    if (!this._visible || !validHitGeometry(column, row, cols, rows)) return false;
    if (shown === undefined || shown.signature !== this.rosterSignature()) return false;
    if (shown.cols !== cols || shown.rows !== rows) return false;
    // The too-small fallback drew no entry, and a list whose every entry
    // already fits the available rows has nothing off-screen to reveal.
    if (shown.regions.size === 0) return false;
    // The notch clamps against the SAME projection this render draws: the
    // committed order, or the committed order with at most one unfinished move
    // applied (#477). A move preview is a permutation of the same cards, so a
    // clamp taken from the committed order alone could aim the window at a card
    // the drawn preview would not fit, and the renderer (whole cards only) would
    // then draw an empty window and refuse every later notch.
    const entries = this.previewRosterEntries();
    const bound = this.rosterUsableTopBound(entries, shown.listRows);
    if (bound.totalHeight <= shown.listRows) return false;
    const next = Math.min(Math.max(this.listTop + direction, 0), bound.lastTop);
    if (next === this.listTop) return false;
    // The renderer stops at the first entry that does not fit, so a destination
    // entry taller than the available list rows would draw nothing at all. Stay
    // on the current usable window instead of blanking it.
    const nextEntry = entries[next];
    if (nextEntry === undefined || this.entryHeight(nextEntry) > shown.listRows) return false;
    this.listTop = next;
    return true;
  }

  // --- #613: the drawn scrollbar lane, driven through the SAME viewport. ---

  /** True while the operator holds one scrollbar thumb this controller began. */
  get scrollbarDragActive(): boolean {
    return this.scrollbarDrag !== undefined;
  }

  /**
   * Ends a held scrollbar drag without moving anything: the roster left the
   * screen, was replaced by an overlay or a confirmation, stopped overflowing,
   * or Main abandoned its geometry-bound gesture. No action is emitted, no entry
   * is activated, and the viewport stays where it is. Main keeps fencing the
   * pressed button; that fence is Main's, not this module's.
   */
  cancelScrollbarDrag(): void {
    if (this.scrollbarDrag === undefined) return;
    this.scrollbarDrag = undefined;
  }

  /**
   * The track this captured render painted, only while that render is still the
   * roster being drawn at exactly this pane geometry: the roster visible, the
   * current projection, a map that actually drew entries, and a track that
   * exists. A hidden, overlaid, replaced, too-small, reflowed, or since-changed
   * roster authorizes nothing, exactly like every other draw-derived hit map
   * here, and a coordinate outside the painted track column/rows is refused
   * rather than resolved against an invented lane.
   */
  private scrollbarTrackFrom(
    shown: DisplayedRoster | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): SidebarScrollbarGeometry | undefined {
    if (shown === undefined || !this._visible) return undefined;
    if (!validHitGeometry(column, row, cols, rows)) return undefined;
    if (shown.cols !== cols || shown.rows !== rows) return undefined;
    if (shown.signature !== this.rosterSignature() || shown.focus !== this._focus) return undefined;
    if (shown.regions.size === 0 || shown.listRows < 1) return undefined;
    const bar = shown.scrollbar;
    if (bar === undefined) return undefined;
    if (column !== bar.column) return undefined;
    if (row < bar.trackTop || row >= bar.trackTop + bar.trackHeight) return undefined;
    return bar;
  }

  /**
   * A press on the thumb of the scrollbar this written render drew: the drag
   * begins and nothing else happens. No entry is activated, no highlight,
   * focus, visibility, or Main content owner moves, and an open right-hand
   * form, picker, or popup is neither cancelled nor touched — the press is
   * consumed here. The grab offset is where inside the thumb the press landed,
   * so a held drag never jumps the viewport under the operator's pointer.
   */
  private beginScrollbarDragFrom(
    shown: DisplayedRoster | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    const bar = this.scrollbarTrackFrom(shown, column, row, cols, rows);
    if (bar === undefined) return false;
    if (row < bar.thumbTop || row >= bar.thumbTop + bar.thumbHeight) return false;
    this.scrollbarDrag = {
      grabOffset: row - bar.thumbTop,
      baseline: this.scrollbarDragBaseline(this.previewRosterEntries(), bar),
    };
    return true;
  }

  /**
   * A press on the bare track (NOT the thumb): the same viewport jumps so the
   * thumb centres under the pointer, using the half-thumb grab Pi's own track
   * press uses. The destination is the nearest entry index inside the roster's
   * own usable whole-card range whose complete card fits the drawn rows, so a
   * jump can never land on the blank window the renderer refuses to draw. This
   * press is not held: its later motion and release change nothing, and no
   * activation, highlight, focus, or owner state is involved.
   *
   * The return value reports whether the PAINTED TRACK consumed this press, not
   * whether the window happened to move. A mapped destination can be the window
   * already on screen — the inverse rounds to an entry index, and entries taller
   * than the drawn rows are skipped, so a press a row or two from the thumb can
   * land where the window already sits. Consuming it is what keeps the press,
   * and therefore its motion and release, out of the session-card activation
   * path underneath the lane; returning false there would hand a scrollbar click
   * to the card the lane is painted over.
   */
  private jumpScrollbarViewFrom(
    shown: DisplayedRoster | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    const bar = this.scrollbarTrackFrom(shown, column, row, cols, rows);
    if (bar === undefined) return false;
    if (row >= bar.thumbTop && row < bar.thumbTop + bar.thumbHeight) return false;
    this.setListTopFromScrollbarOffset(
      bar,
      sidebarScrollbarOffsetAt(bar, row, Math.floor(bar.thumbHeight / 2)),
    );
    return true;
  }

  /**
   * One motion packet of a held scrollbar drag. The pointer may be ANYWHERE —
   * outside the roster pane, over the native pane, or past either track end —
   * and still drives the SAME viewport: Main fences the packet against the frame
   * it actually wrote, and the inverse clamps to the ends of the drawn range
   * instead of extrapolating. True while the drag is live even when this packet
   * could not move the window (a boundary, or a destination card taller than the
   * drawn rows); false only when no drag is live or the map stopped describing
   * the drawn roster, which retires the gesture here.
   */
  private moveScrollbarViewFrom(
    shown: DisplayedRoster | undefined,
    _column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (this.scrollbarDrag === undefined) return false;
    const current = this.displayedRoster;
    const live = current !== undefined
      && this._visible
      && shown !== undefined
      && shown.cols === cols
      && shown.rows === rows
      && shown.signature === this.rosterSignature()
      && shown.focus === this._focus
      && current.listRows >= 1
      && sameScrollbarTrack(shown?.scrollbar, current.scrollbar);
    if (!live || current.scrollbar === undefined) {
      this.scrollbarDrag = undefined;
      return false;
    }
    const bar = current.scrollbar;
    if (this.scrollbarDrag.baseline !== this.scrollbarDragBaseline(this.previewRosterEntries(), bar)) {
      // The content or usable range this grab was pressed against is gone: retire
      // the drag rather than drive the new range with the old grab. Main keeps
      // fencing the pressed button and restores the ordinary mouse reporting.
      this.scrollbarDrag = undefined;
      return false;
    }
    // A pointer outside the pane is the nearest END of the drawn track, never an
    // offset outside the range this render painted.
    const pointerRow = Math.min(Math.max(row, 0), current.rows - 1);
    this.setListTopFromScrollbarOffset(
      bar,
      sidebarScrollbarOffsetAt(bar, pointerRow, this.scrollbarDrag.grabOffset),
    );
    return true;
  }

  /**
   * Ends the held drag exactly once. The release moves nothing by itself: the
   * viewport keeps whatever the last motion packet set, and the pressed button's
   * terminal ownership stays Main's single record. True only when a drag was
   * actually live for this token.
   */
  private endScrollbarDragFrom(): boolean {
    if (this.scrollbarDrag === undefined) return false;
    this.scrollbarDrag = undefined;
    return true;
  }

  /**
   * The identity of the range one render painted, for the held-drag retirement
   * rule (#613): every entry's composite key and drawn height, plus the track the
   * geometry helper produced for this pane. Membership, entry height, usable
   * range, and pane geometry all appear; colours, the highlight, and the current
   * window position deliberately do not, so a theme change or an ordinary repaint
   * cannot retire a gesture the operator is still holding.
   */
  private scrollbarDragBaseline(
    entries: readonly SidebarEntry[],
    bar: SidebarScrollbarGeometry,
  ): string {
    return JSON.stringify([
      bar.column,
      bar.trackTop,
      bar.trackHeight,
      bar.thumbHeight,
      bar.maxOffset,
      entries.map((entry) => `${entry.key}:${this.entryHeight(entry)}`),
    ]);
  }

  /**
   * Moves the ONE viewport (`listTop`, an entry index) to the entry nearest the
   * given row offset inside the whole-card range this render drew. The range is
   * the renderer's own: `lastTop` is the largest index whose complete tail fits,
   * and a destination card taller than the drawn rows is never a target, because
   * the renderer stops at the first entry that does not fit and a window starting
   * there would be drawn blank. The highlighted entry, focus, visibility, order,
   * and every activation target stay exactly as they were.
   */
  private setListTopFromScrollbarOffset(bar: SidebarScrollbarGeometry, offset: number): boolean {
    if (!Number.isSafeInteger(offset) || offset < 0) return false;
    const entries = this.previewRosterEntries();
    const bound = this.rosterUsableTopBound(entries, bar.trackHeight);
    if (bound.totalHeight <= bar.trackHeight) return false;
    let target: { index: number; distance: number } | undefined;
    let cumulative = 0;
    for (let index = 0; index <= bound.lastTop && index < entries.length; index += 1) {
      const height = this.entryHeight(entries[index]);
      if (height <= bar.trackHeight) {
        const distance = Math.abs(cumulative - offset);
        if (target === undefined || distance < target.distance) target = { index, distance };
      }
      cumulative += height;
    }
    if (target === undefined) return false;
    if (target.index === this.listTop) return false;
    this.listTop = target.index;
    return true;
  }

  /**
   * True only while a host UI occupies the wide layout's right-hand pane slot
   * next to the still-visible roster: any host form, or exactly the
   * confirmation the compositor places there (the same rule as the layout's
   * form slot). Confirmations that replace the roster instead — Quit, stop or
   * remove, peer remove and revoke — are never reported here, and the
   * written-roster check in the activation path still refuses any frame whose
   * roster was not actually drawn at this geometry.
   */
  private rightHandPaneIsOpen(): boolean {
    if (!this._visible) return false;
    if (this._focus === "form") return this.formKind !== undefined;
    if (this._focus === "confirm") {
      return this.savedDeleteConfirmationActive || this.peerConsentConfirmationActive
        || this.peerRepairConfirmationActive;
    }
    return false;
  }

  /**
   * Closes the whole right-hand host UI so a left-roster click can activate
   * its own row against a closed pane. Every branch is the UI's own keyboard
   * cancellation route minus the held-Escape claim, which is keyboard
   * provenance only and is never set from a pointer gesture. Each route keeps
   * its existing draft retention or discard semantics and clears its own
   * pending UI ownership; nested UI is dismissed completely (the Saved-delete
   * confirmation returns to its picker, then the picker's own dismissal closes
   * the containing pane) so no hidden pane, query, or pending UI ownership
   * survives. Backend work keeps its existing cancellation and request-id
   * fences; dismissing a pane does not guarantee that a submitted operation
   * stops. Returns false when the current focus holds no closable right-hand
   * UI, in which case the click activates nothing.
   */
  private cancelRightHandPaneForRosterClick(): boolean {
    if (this._focus === "confirm") {
      if (this.confirmPurpose === "saved-delete") {
        this.cancelSavedDeleteConfirmation();
        this.dismissSavedPane();
        return true;
      }
      // Only a dismissal, never a decision: the pending request stays in
      // Main's snapshot and its alert band.
      if (this.confirmPurpose === "peer-consent") {
        this.dismissPeerConsentReview();
        return true;
      }
      // Cancelling, never requesting: the whole Network pane closes with it.
      if (this.confirmPurpose === "peer-repair") {
        this.dismissPeerRepairReview(false, undefined);
        return true;
      }
      return false;
    }
    if (this._focus !== "form") return false;
    switch (this.formKind) {
      case "saved":
        this.dismissSavedPane();
        return true;
      case "peer":
        if (this.peerAddMenuOpen) this.closePeerAddMenu();
        if (this.peerEditMenuOpen) this.closePeerEditMenu();
        this.closePeerPane();
        this._focus = "sidebar";
        this.onInvalidate?.();
        return true;
      case "peer-field":
        // The field editor returns to its Add menu/network pane; the whole
        // containing pane closes after it, so nothing stays open underneath.
        this.closePeerFieldForm();
        if (this.peerAddMenuOpen) this.closePeerAddMenu();
        if (this.peerEditMenuOpen) this.closePeerEditMenu();
        this.closePeerPane();
        this._focus = "sidebar";
        this.onInvalidate?.();
        return true;
      case "settings":
        this.closeSettingsMenu();
        this._focus = "sidebar";
        this.onInvalidate?.();
        return true;
      case "theme":
        // Nested UI is dismissed completely: the Theme pane returns to the
        // Settings submenu, and the submenu then closes to the roster.
        this.closeThemePane();
        this.closeSettingsMenu();
        this.settingsPaneReturn = false;
        this._focus = "sidebar";
        this.onInvalidate?.();
        return true;
      case "host-resources": {
        this.dismissHostResourcesPane();
        this.closeSettingsMenu();
        this._focus = "sidebar";
        this.onInvalidate?.();
        return true;
      }
      case "new":
      case "edit":
      case "shortcuts":
      case "logging":
        this.abandonForm();
        this._focus = "sidebar";
        this.onInvalidate?.();
        return true;
      default:
        return false;
    }
  }

  /** Activates a fully drawn saved row in the currently owned Saved pane. */
  activateSavedAt(column: number, row: number, cols: number, rows: number): boolean {
    return this.activateSavedAtFrom(this.displayedSavedRows, column, row, cols, rows);
  }

  /**
   * Activates a fully drawn network-menu row in the currently owned Network
   * pane: the click selects that exact row and performs its ordinary Enter
   * action once, exactly like a Saved-picker click and like the Enter key.
   */
  activatePeerAt(column: number, row: number, cols: number, rows: number): boolean {
    return this.activatePeerAtFrom(this.peerDisplay, column, row, cols, rows);
  }

  /**
   * Activates only the New form's Host line that the captured render drew: the
   * drawn value span opens the searchable Host list, and any other column on that
   * same drawn row only focuses the control. A different row, pane geometry, form
   * generation, or option list refuses, so no invisible field can be clicked.
   */
  private activateFormHostAtFrom(
    shown: DisplayedFormHostRow | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (shown === undefined) return false;
    if (shown.pane === "saved") return this.activateSavedHostAtFrom(shown, column, row, cols, rows);
    if (!this._visible || this._focus !== "form" || this.formKind !== "new"
      || this.pendingCreate !== undefined) return false;
    if (!validHitGeometry(column, row, cols, rows)) return false;
    if (shown.cols !== cols || shown.rows !== rows || shown.row !== row) return false;
    if (this.formGeneration !== shown.formGeneration) return false;
    if (this.formHostPicker !== undefined) return false;
    if (shown.optionKey !== this.newFormHostOptionsKey()) return false;
    if (column >= shown.valueStart && column < shown.valueEnd) {
      return this.openFormHostPicker();
    }
    // A label click hands the form's one focus to the Host line: the Provider
    // line's focus is cleared in the same act, so the two controls are never
    // both focused and the drawn marker always matches the control the keys act
    // on (the same mutual exclusion the keyboard focus ring keeps).
    this.focusNewForm("host");
    this.onInvalidate?.();
    return true;
  }

  /**
   * Activates only the New form's Provider line that the captured render drew,
   * with the Host line's exact written-geometry discipline: the drawn value span
   * cycles the provider, any other column on that drawn row only focuses it, and
   * a different row, pane geometry, form generation, or provider option list
   * refuses. A form that drew no Provider line has no record and always refuses.
   */
  private activateFormProviderAtFrom(
    shown: DisplayedFormProviderRow | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (shown === undefined) return false;
    if (!this._visible || this._focus !== "form" || !this.newFormProviderAvailable()
      || this.formHostPicker !== undefined || this.pendingCreate !== undefined) return false;
    if (!validHitGeometry(column, row, cols, rows)) return false;
    if (shown.cols !== cols || shown.rows !== rows || shown.row !== row) return false;
    if (this.formGeneration !== shown.formGeneration) return false;
    if (shown.optionKey !== this.newFormProviderOptionsKey()) return false;
    if (column >= shown.valueStart && column < shown.valueEnd) {
      this.cycleNewFormProvider(1);
      return true;
    }
    // Symmetric with the Host line: one drawn label click focuses exactly one
    // control and clears the other, so the visible focus and the key routing
    // cannot disagree.
    this.focusNewForm("provider");
    this.onInvalidate?.();
    return true;
  }

  private activateFormWorkspaceAtFrom(
    shown: DisplayedWorkspaceMode | undefined, column: number, row: number, cols: number, rows: number,
  ): boolean {
    const live = this.formModeDisplay;
    if (!shown || !live || !this._visible || this._focus !== "form" || this.formKind !== "new"
      || this.formHostPicker !== undefined || this.pendingCreate !== undefined || !validHitGeometry(column, row, cols, rows)
      || shown.cols !== cols || shown.rows !== rows || shown.row !== row
      || live.cols !== cols || live.rows !== rows || live.row !== row
      || this.formGeneration !== shown.formGeneration || shown.hostKey !== this.newFormHostKey()
      || shown.optionKey !== this.workspaceOptionsKey() || !this.workspaceModeDrawn()) return false;
    if (this.clonePaste === undefined && (this.formPasteActive || this.formPasteCarry.length > 0)) return false;
    if (column >= shown.valueStart && column < shown.valueEnd) {
      this.cycleWorkspaceMode(1);
      this.focusNewForm(this.newFormCloneWorkspace ? "cloneUrl" : "workspace");
    } else {
      this.focusNewForm("mode");
    }
    this.onInvalidate?.();
    return true;
  }

  private activateSavedAtFrom(
    shown: DisplayedSavedRows | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (!this._visible || this._focus !== "form" || this.formKind !== "saved"
      || !validHitGeometry(column, row, cols, rows)) return false;
    if (shown === undefined || shown.cols !== cols || shown.rows !== rows) return false;
    const displayed = shown.entries.find((candidate) => candidate.paneRow === row);
    if (displayed === undefined) return false;
    if (shown.renderToken !== undefined || displayed.remote !== undefined) {
      // A REMOTE drawn row acts only through the exact written picker frame that
      // drew it, and only on the same opaque owner entry: never by matching a
      // display id, file, or caption, and never through a local route.
      const remote = displayed.remote;
      const candidate = this.savedPickerCandidate;
      if (remote === undefined || shown.renderToken === undefined || this.savedHost.kind !== "remote"
        || candidate === undefined || candidate.token !== shown.renderToken || !candidate.written
        || !this.remoteSavedCandidateCurrent(candidate)) return false;
      if (this.remoteSavedRowAt(displayed.index)?.entryId !== remote.entryId) return false;
      if (this.savedHostFocused) {
        this.savedHostFocused = false;
        this.onInvalidate?.();
      }
      // The press acts on the drawn row of the written frame WITHOUT moving the
      // selection, so the frame it came from stays the current written receipt
      // that Main's last-instant re-proof requires.
      this.activateRemoteSavedRow(displayed.index);
      return true;
    }
    if (this.savedHost.kind !== "local") return false;
    const currentIndex = this.savedRows.findIndex((candidate) => candidate.id === displayed.entry.id
      && candidate.file === displayed.entry.file);
    if (currentIndex < 0) return false;
    this.savedSelectedIndex = currentIndex;
    this.activateSavedRow();
    return true;
  }

  /**
   * Selects the exact network row this captured render actually drew at the
   * pressed pane coordinate and performs its ordinary Enter action once through
   * the pane's single activation routine — the same action the Enter key runs,
   * so no second copy of any menu action exists.
   *
   * The target is the written row's immutable identity, never its index: a
   * snapshot that reordered, changed, or removed that row refuses the press
   * instead of retargeting it, and a hidden, replaced, superseded, or
   * differently sized pane authorizes nothing. Selecting a destination, opening
   * the Add-destination menu, or opening a pending request's review decides
   * nothing: consent, removal, and revoke keep their existing separately
   * confirmed written-confirmation paths, and no field value is touched.
   */
  private activatePeerAtFrom(
    shown: DisplayedPeerRows | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
    optInPointerEpoch = this.peerOptInPointerEpoch,
  ): boolean {
    if (!this._visible || this._focus !== "form" || this.formKind !== "peer"
      || !validHitGeometry(column, row, cols, rows)) return false;
    if (shown === undefined || shown.cols !== cols || shown.rows !== rows) return false;
    // The captured map must still be the map the pane currently draws: same
    // geometry, same drawn ordering, and each written row still on the pane row
    // it was written on. A reordered, scrolled, or re-flowed pane refuses rather
    // than letting an old coordinate activate whatever now sits there.
    const live = this.peerDisplay;
    if (live === undefined || !sameDisplayedPeerRows(shown, live)) return false;
    const clicked = shown.entries.find((candidate) => candidate.paneRow === row);
    if (clicked === undefined) return false;
    // The row now drawn on that written pane row must still be the same target,
    // and the current complete render must still draw it with the same semantic
    // intent it was drawn with. Stale targets refuse rather than reinterpret.
    const drawn = live.entries.find((candidate) => candidate.paneRow === row);
    if (drawn === undefined || !samePeerPaneRow(drawn.row, clicked.row)) return false;
    const current = this.drawnPeerPaneRow(drawn.row.key);
    if (current === undefined || !samePeerPaneRow(current, drawn.row)) return false;
    // A Network opt-in (#788) map captured before its authority was revoked
    // (a reflow) never toggles; other Network rows keep their existing behavior.
    if (isPeerOptInRowKind(current.kind) && optInPointerEpoch !== this.peerOptInPointerEpoch) return false;
    this.peerSelectedKey = current.key;
    this.performPeerPaneAction(current);
    return true;
  }

  /** Dispatches one input chunk by current focus area. */
  handleInput(data: string): void {
    if (typeof data !== "string" || data.length === 0) {
      return;
    }
    // Any keyboard chunk is unrelated to the pointer input in progress (#723),
    // INCLUDING one the held-action fence below consumes before this pane ever
    // sees it: a held Enter's release or repeat retires a Review-settings row
    // press and revokes the frame a wheel burst was rooted in, so a later mouse
    // release can never activate the row that press highlighted. Retiring here
    // also lets Main lower its temporary drag claim at once, instead of waiting
    // for a frame this blocked or throttled writer may never deliver.
    this.reviewSettingsWheelBurst = undefined;
    if (this.reviewSettingsPointer !== undefined) {
      this.cancelReviewPointer();
      this.onInvalidate?.();
    }
    // #653: a held confirm/save key whose press a review-settings screen acted
    // on never replays, in any focus domain; a pasted body is never consulted.
    if (this.clonePaste !== undefined) {
      // An open clone-paste stream keeps ownership of every byte until its
      // closing marker, BEFORE focus dispatch: a mode change, a form
      // close, or a settled owner request must never let the tail reach an
      // ordinary editor or the newly focused child (#857 review).
      if (this.routeBracketedPaste(data)) this.routeClonePaste(data);
      else this.clonePaste = undefined;
      return;
    }
    if (!this.formPasteActive && this.formPasteCarry.length === 0
      && this.reviewSettingsHeldActions.consume(data)) return;
    switch (this._focus) {
      case "main":
        this.handleMainInput(data);
        break;
      case "sidebar":
        this.handleSidebarInput(data);
        break;
      case "form":
        this.handleFormInput(data);
        break;
      case "confirm":
        this.handleConfirmInput(data);
        break;
    }
  }

  /**
   * Renders only this pane at the supplied geometry. Hidden panes render
   * nothing; too-small panes get a bounded graceful message instead of a
   * broken layout. No resize is ever propagated to any backend.
   */
  render(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    assertPaneDimension(cols, PANE_MAX_COLS, "cols");
    assertPaneDimension(rows, PANE_MAX_ROWS, "rows");
    // A fresh frame starts with no settled consent-dialog authority; only a
    // complete render of the exact dialog can re-establish a candidate token.
    this.peerConsentRendered = false;
    this.peerRepairRendered = false;
    // The remote-close dialog's written proof is re-established the same way:
    // only a complete render of the exact frozen target can mint/keep its token.
    this.remoteCloseRendered = false;
    if (!this._visible) {
      // A hidden pane draws no form, so nothing of the drawn New form survives it.
      this.invalidateFormPanePresentations();
      this.invalidateSavedPickerPresentation();
      this.invalidateSavedDeleteConfirmationDisplay();
      this.invalidateRemoteCloseConfirmationDisplay();
      return { lines: [] };
    }
    return this.paneWithCanvas(this.renderForFocus(cols, rows), cols);
  }

  /**
   * One rendered pane with the appearance's explicit foreground/default canvas
   * applied to every row it drew (see `withPaneCanvas`). The cursor is carried
   * through untouched.
   */
  private paneWithCanvas(
    pane: { lines: string[]; cursor?: { column: number; row: number } },
    cols: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    return {
      lines: this.withPaneCanvas(pane.lines, cols),
      ...(pane.cursor === undefined ? {} : { cursor: pane.cursor }),
    };
  }

  /**
   * Renders the roster picker pane at the supplied geometry regardless of
   * focus. The wide layout shows it beside the New session form; hidden
   * visibility is decided by the compositor, not here.
   */
  renderRoster(cols: number, rows: number): { lines: string[] } {
    assertPaneDimension(cols, PANE_MAX_COLS, "cols");
    assertPaneDimension(rows, PANE_MAX_ROWS, "rows");
    this.peerConsentRendered = false;
    this.peerRepairRendered = false;
    this.remoteCloseRendered = false;
    this.invalidateSavedDeleteConfirmationDisplay();
    // A standalone roster render draws no form pane. The wide layout renders the
    // roster and then the form in one pass, so only a render that is NOT part of
    // a form pass may retire the drawn New form.
    if (this._focus !== "form") {
      this.invalidateFormPanePresentations();
      this.invalidateSavedPickerPresentation();
    }
    if (cols < ROSTER_MIN_COLS || rows < ROSTER_MIN_ROWS) {
      return { lines: this.withPaneCanvas(this.renderRosterTooSmall(cols, rows).lines, cols) };
    }
    return { lines: this.withPaneCanvas(this.renderRosterPane(cols, rows).lines, cols) };
  }

  /**
   * Renders the New session form pane at the supplied geometry regardless of
   * focus. On wide terminals the compositor places it in the native pane's
   * rect; on narrow terminals it becomes the full-content overlay.
   */
  renderForm(cols: number, rows: number): { lines: string[]; cursor?: { column: number; row: number } } {
    return this.paneWithCanvas(this.renderFormSlot(cols, rows), cols);
  }

  /**
   * The form-slot pane exactly as its own state and geometry decide it, before
   * the appearance ground is applied. `renderForm` is the public entry that
   * applies it once; the narrow-overlay path reaches this directly through
   * `renderForFocus`, which applies it once itself.
   */
  private renderHostResourcesPane(cols: number, rows: number): { lines: string[] } {
    const view = this.hostResourcesView;
    if (view === undefined || this.formKind !== "host-resources") return this.renderTooSmall(cols, rows);
    const footerLines = wrapHintLines(view.retired === true
      ? ["up/down scroll", "esc back"]
      : ["up/down scroll", "r refresh", "esc back"], cols);
    const identityLines = wrapHostResourceRow(`Host: ${view.label}`, cols);
    if (footerLines === undefined || identityLines === undefined || visibleWidth(" Host resources ") > cols) {
      return this.renderTooSmall(cols, rows);
    }
    const wrapped = this.hostResourceWrappedRows(view, cols);
    if (wrapped === undefined) return this.renderTooSmall(cols, rows);
    const listRows = rows - 1 - identityLines.length - footerLines.length;
    if (listRows < 1) return this.renderTooSmall(cols, rows);
    const maxTop = Math.max(0, wrapped.length - listRows);
    view.scroll = Math.min(Math.max(0, view.scroll), maxTop);
    const visible = wrapped.slice(view.scroll, view.scroll + listRows);
    const lines: string[] = [wrapRow(" Host resources ", cols, this.paint("header"))];
    for (const line of identityLines) lines.push(wrapRow(line, cols, this.paint("secondary")));
    for (const line of visible) {
      lines.push(wrapRow(line, cols, line.startsWith("! ") ? this.paint("notice") : this.paint("secondary")));
    }
    lines.push(...blankLines(Math.max(0, listRows - visible.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.paint("hint")));
    return { lines };
  }

  private renderFormSlot(cols: number, rows: number): { lines: string[]; cursor?: { column: number; row: number } } {
    assertPaneDimension(cols, PANE_MAX_COLS, "cols");
    assertPaneDimension(rows, PANE_MAX_ROWS, "rows");
    this.peerConsentRendered = false;
    this.peerRepairRendered = false;
    this.remoteCloseRendered = false;
    this.invalidateSavedDeleteConfirmationDisplay();
    this.displayedSavedRows = undefined;
    this.savedQueryDisplay = undefined;
    // Only the network pane owns the displayed peer-row mapping; every other
    // form-slot pane forgets it so a stale map can never authorize an action.
    if (this.formKind !== "peer") this.peerDisplay = undefined;
    // The same rule for the grouped Settings submenu and the Theme pane.
    if (this.formKind !== "settings") this.settingsDisplay = undefined;
    if (this.formKind !== "theme") this.themePane.forgetDisplay();
    // Only a complete review-settings render may keep its drawn frame (#653),
    // and only a complete settings render that clipped a notice offers its reader.
    this.noticeReaderOffer = undefined;
    // Only this render, if complete, may offer the returned pane's frame for a receipt.
    if (this.noticeReaderReturn?.frame !== undefined) this.noticeReaderReturn.frame.drawn = false;
    const previousReviewSettings = this.reviewSettingsCandidate;
    this.reviewSettingsCandidate = undefined;
    this.reviewSettingsScreenDisplay = undefined;
    // A confirmation draws no choices unless this render draws its list (only
    // renderReviewSettingsPane clears this), so even the geometry fallback
    // below leaves its hidden list unreachable and Escape answering No.
    const disclosureScreen = this.formKind === "review-settings"
      || (this.formKind === "host-resources" && this.hostResourcesTransaction)
      ? this.reviewSettingsSession?.screen : undefined;
    if (disclosureScreen?.disclosure !== undefined) {
      disclosureScreen.disclosureClipped = true;
      disclosureScreen.disclosureOverflow = true;
    }
    // Likewise only an uncovered Saved picker render may keep its drawn frame.
    if (this.formKind !== "saved" || this.peerConsentConfirmationActive || this.peerRepairConfirmationActive) {
      this.invalidateSavedPickerPresentation();
    }
    if (cols < FORM_MIN_COLS || rows < FORM_MIN_ROWS) {
      this.invalidateSavedPickerPresentation();
      // An unshowable form-slot frame forgets the drawn network rows and
      // revokes any consent candidate/proof: nothing off-screen may act, and no
      // earlier receipt may be restored by a later render at the old geometry.
      this.peerDisplay = undefined;
      // The Network opt-in candidate and its written receipt (#788) go too, so a
      // pane restored to its old size needs a fresh written highlight.
      this.invalidatePeerOptInDisplay();
      this.invalidatePeerConsentDisplay();
      this.invalidatePeerRepairDisplay();
      // An unshowable grouped menu or Theme pane is not on screen either: its
      // drawn rows may not keep authorizing Enter or a captured press.
      this.settingsDisplay = undefined;
      this.themePane.forgetDisplay();
      // An unshowable New form is not on screen at all, and neither is its
      // selector: it never keeps the keyboard behind the fallback (#493).
      this.invalidateFormPanePresentations();
      this.releaseHiddenNewFormFocus();
      return this.offerNoticeReaderReturnFallback(this.renderTooSmall(cols, rows), cols, rows);
    }
    if (this.peerConsentConfirmationActive) {
      // Wide hostConfirmation slot: the security-sensitive consent dialog is
      // placed in the right-hand pane while confirm focus is unchanged. The
      // roster render stays independent for the left-hand notice/rows.
      // A covering dialog means the New form is not the displayed pane.
      this.invalidateFormPanePresentations();
      return this.renderPeerConsentPane(cols, rows);
    }
    if (this.peerRepairConfirmationActive) {
      // The same wide hostConfirmation slot holds the storage-repair dialog.
      this.invalidateFormPanePresentations();
      return this.renderPeerRepairPane(cols, rows);
    }
    if (this.formKind === "host-resources") {
      this.invalidateFormPanePresentations();
      return this.hostResourcesTransaction
        ? this.offerNoticeReaderReturnFallback(
          this.renderReviewSettingsPane(cols, rows, previousReviewSettings), cols, rows,
        )
        : this.renderHostResourcesPane(cols, rows);
    }
    if (this.formKind === "peer") {
      this.invalidateFormPanePresentations();
      return this.renderPeerPane(cols, rows);
    }
    if (this.formKind === "peer-field") {
      this.invalidateFormPanePresentations();
      return this.renderPeerFieldPane(cols, rows);
    }
    if (this.formKind === "saved") {
      this.invalidateFormPanePresentations();
      return this.renderSavedPane(cols, rows);
    }
    if (this.formKind === "shortcuts") {
      this.invalidateFormPanePresentations();
      return this.shortcutPane.render(cols, rows);
    }
    if (this.formKind === "logging") {
      this.invalidateFormPanePresentations();
      return this.loggingPane.render(cols, rows);
    }
    if (this.formKind === "settings") {
      this.invalidateFormPanePresentations();
      return this.offerNoticeReaderReturnFallback(this.renderSettingsMenuPane(cols, rows), cols, rows);
    }
    if (this.formKind === "theme") {
      this.invalidateFormPanePresentations();
      return this.themePane.render(cols, rows);
    }
    if (this.formKind === "review-settings") {
      this.invalidateFormPanePresentations();
      return this.offerNoticeReaderReturnFallback(this.renderReviewSettingsPane(cols, rows, previousReviewSettings), cols, rows);
    }
    // The New/Edit pane is the only render that re-establishes (or, for an
    // absent/covered/Edit/Local form, retires) the drawn New-form candidate.
    return this.renderFormPane(cols, rows);
  }

  /**
   * Renders only the Saved-file warning into Main's right-pane slot. The
   * roster render remains independent, and only a complete exact warning
   * produces the usual writer-settled confirmation token.
   */
  renderSavedDeleteConfirmation(cols: number, rows: number): { lines: string[] } {
    assertPaneDimension(cols, PANE_MAX_COLS, "cols");
    assertPaneDimension(rows, PANE_MAX_ROWS, "rows");
    this.peerConsentRendered = false;
    this.peerRepairRendered = false;
    this.remoteCloseRendered = false;
    this.invalidateSavedDeleteConfirmationDisplay();
    this.invalidateFormPanePresentations();
    // The confirmation covers the picker: its drawn frame is not on screen.
    this.invalidateSavedPickerPresentation();
    if (!this.savedDeleteConfirmationActive) return { lines: [] };
    if (cols < ROSTER_MIN_COLS || rows < ROSTER_MIN_ROWS) {
      return { lines: this.withPaneCanvas(this.renderTooSmall(cols, rows).lines, cols) };
    }
    return { lines: this.withPaneCanvas(this.renderSavedDeleteConfirmPane(cols, rows).lines, cols) };
  }

  private renderForFocus(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    // In this focused-pane (narrow) path the form/picker/confirmation
    // replaces the roster on screen, even if a wide-layout renderRoster()
    // drew it earlier; standalone renderForm() keeps the wide roster record.
    if (this._focus === "form") {
      this.forgetDisplayedRoster();
      return this.renderFormSlot(cols, rows);
    }
    if (this._focus === "confirm") {
      this.forgetDisplayedRoster();
      // A confirmation replaces the content pane: the New form is not drawn.
      this.invalidateFormPanePresentations();
      this.invalidateSavedPickerPresentation();
      if (cols < ROSTER_MIN_COLS || rows < ROSTER_MIN_ROWS) {
        this.stopConfirmDisplayed = false;
        this.peerConfirmDisplayed = false;
        this.invalidateSavedDeleteConfirmationDisplay();
        this.invalidatePeerConsentDisplay();
        this.invalidatePeerRepairDisplay();
        // An unshowable confirmation proves nothing: no pending remote close
        // keeps a written receipt or a confirmable token at this geometry.
        this.invalidateRemoteCloseConfirmationDisplay();
        return this.renderTooSmall(cols, rows);
      }
      return this.renderConfirmPane(cols, rows);
    }
    this.invalidateSavedDeleteConfirmationDisplay();
    // Roster-only focus draws no content pane, so nothing of a drawn New form
    // (or Saved picker frame) can be submitted from it.
    this.invalidateFormPanePresentations();
    this.invalidateSavedPickerPresentation();
    if (cols < ROSTER_MIN_COLS || rows < ROSTER_MIN_ROWS) {
      return this.renderRosterTooSmall(cols, rows);
    }
    return this.renderRosterPane(cols, rows);
  }

  /** Consumes every matcher-recognized toggle event; only initial presses act. */
  private handleReservedToggle(data: string, beforePress?: () => void): boolean {
    let consumedClaim = false;
    for (const key of [...this.claimedToggleKeys]) {
      const event = hostKeyEventType(data, key);
      if (event === undefined) continue;
      if (event !== "repeat") this.claimedToggleKeys.delete(key);
      if (event === "repeat" || event === "release") consumedClaim = true;
    }
    if (consumedClaim) return true;

    const eventType = hostKeyEventType(data, this.toggleKey);
    if (eventType === undefined) return false;
    if (eventType === "press") {
      this.claimedToggleKeys.add(this.toggleKey);
      beforePress?.();
      this.toggle();
    }
    return true;
  }

  private emitForward(data: string): void {
    this.emit({ type: "forward", data });
  }

  /**
   * Fences the held Escape key that canceled only a host-owned form (New or
   * Edit) — or that the field consumed to dismiss its completion list —
   * across every focus domain until its release or a fresh Escape press.
   * Unrelated input does NOT clear the claim, so a later repeat/release of the
   * still-held key is consumed (never a roster hide or child input) wherever
   * focus lands. Returns true when the event was consumed by the fence.
   */
  private consumeFormEscapeClaim(data: string): boolean {
    if (!this.formEscapeClaimed) return false;
    if (matchesKey(data, "escape")) {
      if (isKeyRelease(data)) { this.formEscapeClaimed = false; return true; }
      if (isKeyRepeat(data)) return true; // consume the held-key repeat
      // A fresh Escape press ends the fence; let it proceed to the normal handler.
      this.formEscapeClaimed = false;
      return false;
    }
    // Unrelated input does not clear the claim; only the Escape release or a
    // fresh Escape press ends the fence.
    return false;
  }

  /**
   * Fences the held submit key whose fresh press submitted the New form or
   * opened a saved conversation. Once that success transferred ownership to
   * the new child, the same key's repeat/release is consumed instead of being
   * replayed into the child; a later fresh press of that key in Main is
   * ordinary native input and is forwarded. The matcher follows the native
   * field's configured submit binding. Returns true when the event was
   * consumed.
   */
  private consumeFormSubmitClaim(data: string): boolean {
    const claimed = this.formSubmitClaim;
    if (claimed === undefined || !claimed(data)) return false;
    if (isKeyRelease(data)) { this.formSubmitClaim = undefined; return true; }
    if (isKeyRepeat(data)) return true; // consume the held-key repeat
    this.formSubmitClaim = undefined; // a fresh press is ordinary native input
    return false;
  }

  /** Consume repeats/releases for host-claimed return chords across rebinding. */
  private consumeClaimedReturnChord(data: string): boolean {
    let consumed = false;
    for (const key of [...this.claimedReturnToMainKeys]) {
      const event = hostKeyEventType(data, key);
      if (event === undefined) continue;
      if (event === "repeat") consumed = true;
      else this.claimedReturnToMainKeys.delete(key); // release or fresh press
      if (event === "release") consumed = true;
    }
    return consumed;
  }

  private claimReturnToMainChord(): void {
    this.claimedReturnToMainKeys.add(this.returnToMainKey);
  }

  // --- Main focus: everything is forwarded unchanged except the toggle. ---

  private handleMainInput(data: string): void {
    if (this.consumeClaimedReturnChord(data)) return;
    if (this.handleReservedToggle(data)) {
      return;
    }
    // A held Escape that canceled only a host-owned form must not leak into
    // the child as input, even after a focus change; its repeat/release is
    // consumed here until the key is released or freshly pressed again.
    if (this.consumeFormEscapeClaim(data)) {
      return;
    }
    if (this.consumeSavedActionClaim(data)) return;
    // The held Enter that submitted the New form or opened a saved
    // conversation must not replay its repeat/release into the newly focused
    // child after that success transferred ownership.
    if (this.consumeFormSubmitClaim(data)) {
      return;
    }
    // A fresh return chord in Main is ordinary native input; a claimed held
    // repeat or release was consumed by its original chord identity above.
    // Nonreserved releases and repeats are forwarded verbatim for the child
    // adapter to interpret under its own Kitty-protocol state.
    this.emitForward(data);
  }

  // --- Sidebar focus: roster navigation, New session, Quit host. ---

  private handleSidebarInput(data: string): void {
    // Bracketed paste is opaque in roster focus: a streamed body that merely
    // equals a host chord must not change focus or leak the remaining pasted
    // content into Main.
    if (this.routeBracketedPaste(data)) return;
    // Fence the held Escape that canceled only a host-owned form across focus
    // domains until its release or a fresh Escape press.
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    // The reserved toggle takes precedence over the separate return chord.
    if (this.handleReservedToggle(data)) {
      return;
    }
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "release" || returnEvent === "repeat") return;
      this.claimReturnToMainChord();
      // An explicit return to the current conversation is a newer choice than
      // an outstanding Retry, so it retires that request immediately. Retiring
      // it acts on no drawn card, so it happens BEFORE the complete-draw guard:
      // a stale draw may legitimately stop the focus transition, but it must
      // never leave a request outstanding that can later select over the
      // operator's return command. The Pi exited-row resume path is unchanged.
      if (this.pendingRowResume?.kind === "retry" || this.pendingRemoteRecovery !== undefined) this.cancelRowResume();
      // A roster-only return never activates a row and is fenced by the exact
      // complete draw just like the existing Alt+Right action.
      if (!this.selectionFitsLastRoster()) return;
      this.endSessionMoveMode();
      this._focus = "main";
      this.onInvalidate?.();
      return;
    }
    if (this.consumeSavedActionClaim(data)) return;
    if (isKeyRelease(data)) {
      return;
    }
    // While the move mode owns the roster its own keys act and every other key
    // is consumed: a mid-move `d`, `e`, `q`, Space, or Enter-on-a-row can never
    // stop, edit, quit, re-flow, or activate the card being moved.
    if (this.sessionMoveMode) {
      this.handleSessionMoveInput(data);
      return;
    }
    if (matchesKey(data, "up")) {
      this.moveSelection(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.moveSelection(1);
      return;
    }
    if (matchesKey(data, "enter")) {
      // A held Enter never activates a roster entry — including a row that a
      // just-completed saved-open highlighted; only a fresh press does.
      if (isKeyRepeat(data)) return;
      // Never activate a target the last roster render could not show whole.
      if (!this.selectionFitsLastRoster()) return;
      this.activateEntry(this.selectedEntryKey === undefined
        ? undefined
        : this.displayedRoster?.regions.get(this.selectedEntryKey)?.entry);
      return;
    }
    if (matchesKey(data, "space") || printableOf(data) === " ") {
      // Space toggles only the highlighted card's own expansion; a held
      // Space does not flap it.
      if (!isKeyRepeat(data)) this.toggleSelectedExpansion();
      return;
    }
    if (matchesKey(data, "delete")) {
      // A held Delete/x never stops; only a deliberate initial press does.
      if (isKeyRepeat(data)) return;
      if (!this.selectionFitsLastRoster()) return;
      this.stopRemoveSelectedEntry();
      return;
    }
    if (matchesKey(data, "escape")) {
      this.hide();
      return;
    }
    const printable = printableOf(data);
    if (printable === "d" || printable === "D") {
      // A held d never stops; only a deliberate initial press does.
      if (isKeyRepeat(data)) return;
      if (!this.selectionFitsLastRoster()) return;
      this.stopRemoveSelectedEntry();
      return;
    }
    if (printable === "e" || printable === "E") {
      if (!this.selectionFitsLastRoster()) return;
      this.editSelectedEntry();
      return;
    }
    if (printable === "m" || printable === "M") {
      // `m`/`M` starts a session reorder of the highlighted card. A held key
      // never re-fires, and the start is fenced by the same complete draw every
      // other selection-targeted key uses.
      if (isKeyRepeat(data)) return;
      if (!this.selectionFitsLastRoster()) return;
      this.beginSessionMoveMode();
      return;
    }
    if (printable === "n" || printable === "N") {
      // Explicit "no session displayed": a fresh press only, and it targets no
      // highlighted row, so it needs no draw fence. A held n never re-fires.
      if (isKeyRepeat(data)) return;
      this.detachLocalView();
      return;
    }
    if (printable === "q" || printable === "Q") {
      // Menu `q` is the same explicit Quit action as the Quit host row.
      this.activateQuit();
    }
  }

  private moveSelection(delta: number): void {
    this.cancelRowResume();
    if (this.entries.length === 0) {
      return;
    }
    const current = this.entries.findIndex((entry) => entry.key === this.selectedEntryKey);
    const nextIndex =
      current === -1
        ? delta > 0
          ? 0
          : this.entries.length - 1
        : (current + delta + this.entries.length) % this.entries.length;
    this.selectedEntryKey = this.entries[nextIndex]?.key;
    this.desiredSelectionId = undefined;
    this.noticeError = undefined;
  }

  private currentEntry(): SidebarEntry | undefined {
    return this.entries.find((entry) => entry.key === this.selectedEntryKey);
  }

  // --- Session reorder: transient preview, one committed action. ---

  /**
   * `m`/`M` on the highlighted card. Only a SESSION card can move (host action,
   * Network, and diagnostic rows never do), and an unavailable/exited/error
   * placeholder moves exactly like a live card. No preview exists yet at this
   * point, so nothing has changed beyond the pane's own hints.
   */
  private beginSessionMoveMode(): void {
    if (this.sessionPointer !== undefined) return;
    const entry = this.currentEntry();
    const owner = ownerKeyForSessionEntry(entry);
    if (entry === undefined || owner === undefined) {
      this.noticeError = "Select a session row to move it";
      return;
    }
    this.sessionMoveMode = true;
    this.sessionMove = {
      via: "keyboard",
      sourceKey: entry.key,
      sourceOrderKey: sessionOrderKey(owner),
      membershipBaseline: this.sessionMembershipSignature(),
      targetKey: undefined,
      targetOrderKey: undefined,
      placement: undefined,
      endDrop: false,
    };
    this.noticeError = undefined;
    this.onInvalidate?.();
  }

  /**
   * Keys owned by the move mode: Up/Down preview one adjacent session position
   * (no wrap, and a non-session row is never a destination), Enter commits the
   * preview WITHOUT activating anything, and Escape cancels and restores the
   * committed order. Every other key is a no-op while the mode is active.
   */
  private handleSessionMoveInput(data: string): void {
    if (matchesKey(data, "up")) {
      this.stepSessionMove(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.stepSessionMove(1);
      return;
    }
    if (matchesKey(data, "enter")) {
      // A held Enter never commits twice; a fresh press with nothing previewed
      // is a deliberate no-op that simply leaves the mode.
      if (!isKeyRepeat(data)) this.commitKeyboardSessionMove();
      return;
    }
    if (matchesKey(data, "escape")) {
      this.endSessionMoveMode();
      return;
    }
  }

  /**
   * Previews one position of the move. The preview is recomputed from the
   * committed order on every render from this single source/target/placement
   * record, so stepping repeatedly walks the card one position at a time and no
   * second order list ever exists. The highlight stays on the moved card.
   */
  private stepSessionMove(delta: -1 | 1): void {
    const move = this.sessionMove;
    if (move === undefined) return;
    const entries = this.previewRosterEntries();
    const index = entries.findIndex((entry) => entry.key === move.sourceKey);
    if (index < 0) return;
    const nextIndex = index + delta;
    // No wrap: the first and last positions are the first and last positions.
    if (nextIndex < 0 || nextIndex >= entries.length) return;
    const neighbour = entries[nextIndex];
    const neighbourOwner = ownerKeyForSessionEntry(neighbour);
    if (neighbourOwner === undefined) return;
    move.targetKey = neighbour.key;
    move.targetOrderKey = sessionOrderKey(neighbourOwner);
    move.placement = delta < 0 ? "before" : "after";
    // A keyboard step always names its destination card explicitly; the blank
    // end position is a pointer affordance only.
    move.endDrop = false;
    this.noticeError = undefined;
    this.onInvalidate?.();
  }

  /** Enter in move mode: commit exactly one reorder, or abandon with nothing emitted. */
  private commitKeyboardSessionMove(): void {
    const move = this.sessionMove;
    const committed = move !== undefined && this.commitSessionMove(move);
    this.endSessionMoveMode();
    if (!committed) this.onInvalidate?.();
  }

  /**
   * Leaves move mode and drops any unfinished keyboard preview. Nothing is
   * emitted, no selection or focus changes, and the committed order (re-derived
   * from Main's read-only view) stands exactly as it was.
   */
  private endSessionMoveMode(): void {
    if (!this.sessionMoveMode && this.sessionMove?.via !== "keyboard") return;
    this.sessionMoveMode = false;
    if (this.sessionMove?.via === "keyboard") this.sessionMove = undefined;
    this.onInvalidate?.();
  }

  /** Drops every unfinished move state without emitting anything. */
  private clearSessionMoveState(): void {
    this.sessionMove = undefined;
    this.sessionMoveMode = false;
  }

  /**
   * Commits one finished preview as exactly one `reorder-session` DTO naming
   * both frozen runtime identities. The preview is dropped first so no unfinished
   * state can survive the host's own refresh, the highlight stays on the moved
   * card, and nothing else is emitted: no select, activation, stop, removal,
   * lifecycle, or IO of any kind.
   */
  private commitSessionMove(move: SessionMoveState): boolean {
    const placement = move.placement;
    if (placement === undefined || move.sourceKey === move.targetKey) return false;
    const source = this.liveSessionEntryForKey(move.sourceKey, move.sourceOrderKey);
    const target = this.liveSessionEntryForKey(move.targetKey, move.targetOrderKey);
    if (source === undefined || target === undefined) return false;
    const sourceOwner = ownerKeyForSessionEntry(source);
    const targetOwner = ownerKeyForSessionEntry(target);
    if (sourceOwner === undefined || targetOwner === undefined) return false;
    this.sessionMove = undefined;
    this.selectedEntryKey = source.key;
    this.desiredSelectionId = undefined;
    this.emit({ type: "reorder-session", source: sourceOwner, target: targetOwner, placement });
    return true;
  }

  /**
   * The session cards in the order THIS render draws: the committed entries with
   * at most one unfinished move applied as a pure projection. It is derived on
   * every call, never stored, and never touches the committed list, so a cancel
   * or a retired preview restores the committed order unchanged.
   */
  private previewRosterEntries(): SidebarEntry[] {
    const move = this.sessionMove;
    if (move === undefined || move.targetKey === undefined || move.placement === undefined) {
      return this.entries;
    }
    const sourceIndex = this.entries.findIndex((entry) => entry.key === move.sourceKey);
    const targetIndex = this.entries.findIndex((entry) => entry.key === move.targetKey);
    if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return this.entries;
    // A destination outside the session cards is never drawn: host action,
    // Network, and diagnostic rows always keep their own relative order after
    // every session card.
    if (!isSessionRosterEntry(this.entries[sourceIndex])
      || !isSessionRosterEntry(this.entries[targetIndex])) {
      return this.entries;
    }
    const ordered = this.entries.filter((_, index) => index !== sourceIndex);
    let insertAt = move.placement === "before" ? targetIndex : targetIndex + 1;
    if (sourceIndex < targetIndex) insertAt -= 1;
    insertAt = Math.max(0, Math.min(ordered.length, insertAt));
    ordered.splice(insertAt, 0, this.entries[sourceIndex]);
    return ordered;
  }

  /** Flips the highlighted card between 5-line expanded and 3-line collapsed. */
  private toggleSelectedExpansion(): void {
    const entry = this.currentEntry();
    if (entry === undefined) {
      return;
    }
    if (entry.kind === "remote") {
      // Composite entry key: two hosts exposing the same opaque row id keep
      // independent expansion state.
      if (this.collapsedRemoteEntryKeys.has(entry.key)) {
        this.collapsedRemoteEntryKeys.delete(entry.key);
      } else {
        this.collapsedRemoteEntryKeys.add(entry.key);
      }
      return;
    }
    if (entry.kind !== "item" || entry.item === undefined) {
      return;
    }
    const id = entry.item.id;
    if (this.collapsedItemIds.has(id)) {
      this.collapsedItemIds.delete(id);
    } else {
      this.collapsedItemIds.add(id);
    }
  }

  /**
   * Rendered height of one entry: local cards are 3/5 rows, remote cards 4/6,
   * actions 1. A card whose row reports callbacks down or paused (#822) is one row
   * taller, expanded or collapsed.
   */
  private entryHeight(entry: SidebarEntry | undefined): number {
    if (entry?.kind === "diagnostics") return DIAGNOSTICS_ENTRY_ROWS;
    if (entry?.kind === "remote") {
      const callback = entry.remote !== undefined && callbackDeliveryOf(entry.remote.row.callbackDelivery) !== undefined ? 1 : 0;
      return (this.collapsedRemoteEntryKeys.has(entry.key)
        ? REMOTE_CARD_COLLAPSED_ROWS
        : REMOTE_CARD_EXPANDED_ROWS) + callback
        + (entry.remote !== undefined && remoteRecoveryOffer(entry.remote) !== undefined ? 1 : 0);
    }
    if (entry?.kind !== "item" || entry.item === undefined) {
      return 1;
    }
    const callback = callbackDeliveryOf(entry.item.callbackDelivery) !== undefined ? 1 : 0;
    // #912: a flagged row draws its dedicated affordance row, and a collapsed
    // flagged row draws the failure reason as a second row of its own (an
    // expanded card already draws that reason in its activity rows). This count
    // is exactly what the renderer emits, so the hit map and height fence stay
    // in step.
    const retryRows = offersNativeRowRetry(entry.item)
      ? (this.collapsedItemIds.has(entry.item.id) && rowFailureReason(entry.item) !== undefined ? 2 : 1)
      : 0;
    // #953: a row Main is waiting to restore draws its one fixed explanation row,
    // collapsed or expanded. Exactly what the renderer emits, so the hit map and
    // the height fence stay in step.
    const waitingRows = offersClaudeRestoreWait(entry.item) ? 1 : 0;
    return (this.collapsedItemIds.has(entry.item.id) ? CARD_COLLAPSED_ROWS : CARD_EXPANDED_ROWS)
      + callback + retryRows + waitingRows;
  }

  /**
   * True only when the highlighted entry was completely drawn by the last
   * roster render, at its current height (expansion state), with the same
   * entry order. With no highlighted entry there is nothing to activate (the
   * keys only produce a bounded notice), so that case is allowed.
   */
  private selectionFitsLastRoster(): boolean {
    const entry = this.currentEntry();
    if (entry === undefined) {
      return true;
    }
    const shown = this.displayedRoster;
    if (shown === undefined || shown.signature !== this.rosterSignature()) {
      return false;
    }
    return shown.heights.get(entry.key) === this.entryHeight(entry);
  }

  private rosterSignature(): string {
    return JSON.stringify(this.entries.map((entry) => entry.key));
  }

  /** The roster is no longer on screen (hidden or replaced by another pane). */
  private forgetDisplayedRoster(): void {
    this.cancelRowResume();
    // The roster is not on screen: no unfinished move, press, or drag may
    // survive it, and none of them is committed or emitted on the way out.
    this.cancelSessionPointer();
    this.cancelScrollbarDrag();
    this.endSessionMoveMode();
    this.displayedRoster = undefined;
  }

  /**
   * Activate the highlighted entry. `displayed` is the entry exactly as the
   * emitted roster drew it; display-fenced actions (the diagnostics clear) use
   * that snapshot so they act only on what the user saw.
   */
  private activateEntry(displayed?: SidebarEntry): void {
    const entry = this.currentEntry();
    if (entry === undefined) {
      return;
    }
    if (entry.kind === "diagnostics") {
      const shown = displayed?.kind === "diagnostics" ? displayed.warning : undefined;
      if (shown === undefined) return;
      this.cancelRowResume();
      this.noticeError = DIAGNOSTICS_CLEARED_NOTICE;
      this.emit({
        type: "terminal-diagnostics-clear",
        throughCount: shown.throughCount,
        failureShown: shown.failureNotice,
      });
      return;
    }
    if (entry.kind === "remote") {
      // The emitted target is the structure of the card that was actually
      // drawn. A vanished, replaced, stale, reordered, or otherwise changed
      // card refuses instead of retargeting whatever now holds its key.
      const shown = displayed?.kind === "remote" ? displayed : undefined;
      const remote = shown?.remote;
      if (shown === undefined || remote === undefined || !sameSidebarEntry(entry, shown)) return;
      const recovery = remoteRecoveryOffer(remote);
      if (recovery !== undefined && remote.hostRunId !== null) {
        const pending = this.pendingRemoteRecovery;
        if (pending?.hostId === remote.hostId && pending.rowId === remote.row.id) {
          this.noticeError = "This conversation is already starting";
          return;
        }
        this.cancelRowResume();
        this.selectedEntryKey = entry.key;
        this.desiredSelectionId = undefined;
        const requestId = this.nextRequestId++;
        this.pendingRemoteRecovery = { requestId, hostId: remote.hostId, hostRunId: remote.hostRunId, rowId: remote.row.id };
        this.noticeError = recoveryWords(recovery).notice;
        this.emit({ type: "recover-remote", ...this.pendingRemoteRecovery });
        return;
      }
      this.cancelRowResume();
      this.selectedEntryKey = entry.key;
      this.desiredSelectionId = undefined;
      this.noticeError = undefined;
      // Same existing selection convention as a local row: the sidebar stays
      // visible and focus returns to Main. Main resolves the actual remote
      // content owner separately; no local action, connect, pair, or fallback
      // is emitted here.
      this._focus = "main";
      this.emit({
        type: "select-remote",
        hostId: remote.hostId,
        hostRunId: remote.hostRunId,
        rowId: remote.row.id,
      });
      return;
    }
    if (entry.kind === "item" && entry.item !== undefined) {
      // #912: activation is bound to the offer the operator actually SAW. Equal
      // height is not proof of an equal card — a callback line can be
      // replaced by the Retry line at the same expanded height — so whenever
      // either snapshot offers Retry, the drawn entry must still be the current
      // one. A withdrawn offer never falls through to ordinary activation, and
      // an offer that appeared after the draw never acts unseen.
      const offersRetry = offersNativeRowRetry(entry.item);
      const showedRetry = displayed?.item !== undefined && offersNativeRowRetry(displayed.item);
      if ((offersRetry || showedRetry)
        && (displayed === undefined || !sameSidebarEntry(entry, displayed))) return;
      // #912: an outstanding Retry owns its row for the whole replacement
      // window, including an interim snapshot (the id briefly returning as
      // `starting`) that no longer offers Retry. Until Main settles the request
      // that row activates nothing at all: no second request, and above all no
      // ordinary select of an interim card. Any other row keeps its existing
      // activation, and the Pi exited-row resume path keeps its own guard below.
      const pendingRecovery = this.pendingRowResume;
      if (pendingRecovery !== undefined && (offersRetry
        || (pendingRecovery.kind === "retry" && pendingRecovery.id === entry.item.id))) {
        this.noticeError = "This conversation is already starting";
        return;
      }
      if (offersRetry) {
        // #912: Main offered a dedicated Retry for this exact flagged Claude
        // restore. The row keeps its place, this pane keeps input ownership, and
        // exactly one dedicated action is emitted; the guard above is what keeps
        // a second deliberate Enter from stacking a second request.
        const requestId = this.nextRequestId++;
        this.pendingRowResume = { requestId, id: entry.item.id, kind: "retry" };
        this.noticeError = nativeRowRecoveryWords(entry.item).notice;
        this.emit({ type: "retry-native-row", requestId, id: entry.item.id });
        return;
      }
      if (entry.item.unavailable === true) {
        // A remembered conversation that owns no process never becomes the Main
        // input owner: refusing here leaves focus and input ownership exactly
        // where they were instead of handing the child input to a sibling.
        this.noticeError = isNativeCliBackend(entry.item.backend)
          // An unavailable native row (#277) owns no process this host could
          // hand input to; its own activity line states why it did not restore.
          ? `This ${sessionBackendDisplayLabel(entry.item.backend)} conversation is unavailable; remove it to forget it`
          : "This remembered conversation is unavailable; remove it to forget it";
        return;
      }
      if (entry.item.lifecycle === "exited") {
        if (isNativeCliBackend(entry.item.backend)) {
          // An exited native row has no Pi saved conversation to restart, so no
          // resume request is emitted and no Pi catalog is ever consulted.
          this.noticeError = `A ${sessionBackendDisplayLabel(entry.item.backend)} row cannot be resumed; open New to start one`;
          return;
        }
        if (this.pendingRowResume) { this.noticeError = "This conversation is already starting"; return; }
        const requestId = this.nextRequestId++;
        this.pendingRowResume = { requestId, id: entry.item.id, kind: "resume" };
        this.noticeError = "Opening this conversation";
        this.emit({ type: "resume-row", requestId, id: entry.item.id });
        return;
      }
      this.cancelRowResume();
      this.selectedEntryKey = entry.key;
      this.desiredSelectionId = undefined;
      // The sidebar stays visible; the typing room stays narrower until a
      // later hide. Only the select action is emitted.
      this._focus = "main";
      this.emit({ type: "select", id: entry.item.id });
      return;
    }
    if (entry.kind === "saved") {
      this.openSavedPane();
      return;
    }
    if (entry.kind === "new") {
      this.openNewForm();
      return;
    }
    if (entry.kind === "settings") {
      this.openSettingsMenu();
      return;
    }
    this.activateQuit();
  }

  /**
   * `n`: display no session. Emits the local view detach, which retires only
   * this sidebar's content/input participation — no stop, removal, quit, roster
   * purge, or saved-conversation change — and cancels an in-flight exited-row
   * restart so its completion cannot display itself over the operator's choice.
   */
  private detachLocalView(): void {
    this.cancelRowResume();
    this.noticeError = undefined;
    this.emit({ type: "detach-view" });
  }

  private editSelectedEntry(): void {
    const entry = this.currentEntry();
    if (entry?.kind === "remote") {
      // A remote card is never a local row: this asks about the OWNER's session
      // through its own typed intent, and no local id is ever emitted.
      this.requestRemoteEdit();
      return;
    }
    if (entry?.kind !== "item" || !entry.item) {
      this.noticeError = "Select a session row to edit its native name";
      return;
    }
    const nativeSession = entry.item.nativeSession;
    if (isNativeCliBackend(entry.item.backend)) {
      if (entry.item.unavailable === true) {
        // A remembered placeholder owns no live row to edit; refusing
        // here keeps a stale slot from being renamed into something live.
        this.noticeError = "A remembered native row is not a live session to name";
        return;
      }
      if (entry.item.backend === "codex") {
        // Main asks the manager for fresh exact-conversation proof now, not on Enter.
        this.emit({ type: "edit-owned-codex", id: entry.item.id });
        return;
      }
      this.openEditForm({
        kind: "claude-read-only",
        currentName: entry.item.label.trim() || sessionBackendDisplayLabel(entry.item.backend),
      });
      return;
    }
    if (!nativeSession) {
      this.noticeError = "Native conversation name is unavailable until status is observed";
      return;
    }
    this.noticeError = undefined;
    this.emit({ type: "edit", id: entry.item.id, nativeSession: { ...nativeSession } });
  }

  /**
   * d / Delete: an exited row removes immediately; a settled error row without
   * a live process requests the same
   * deliberate removal (the manager stays authoritative and may still refuse);
   * a live owned process requests a stop — directly only when complete
   * idleness is positively observed, otherwise after explicit confirmation.
   * A row with no owned process and no confirmed exit is refused with a
   * bounded notice; nothing is faked or cancelled.
   */
  private stopRemoveSelectedEntry(): void {
    this.cancelRowResume();
    const entry = this.currentEntry();
    if (entry?.kind === "remote") {
      // A remote card is never a local row: this asks the OWNER host about its
      // own session through Main's independent written-highlight gate. Nothing
      // is stopped, removed, or confirmed here.
      this.requestRemoteClose();
      return;
    }
    if (entry === undefined || entry.kind !== "item" || entry.item === undefined) {
      this.noticeError = "Select a session row to stop or remove";
      return;
    }
    const item = entry.item;
    if (item.lifecycle === "exited") {
      // Confirmed exit: plain removal; the backend stays authoritative.
      this.noticeError = undefined;
      this.emit({ type: "remove", id: item.id });
      return;
    }
    if (item.lifecycle === "error" && item.hasLiveProcess === false) {
      // Settled error row with no live process: the same deliberate removal
      // flow as an exited row. The error badge is not exit or force authority;
      // the manager decides whether it may actually be closed.
      this.noticeError = undefined;
      this.emit({ type: "remove", id: item.id });
      return;
    }
    if (item.hasLiveProcess !== true) {
      // No owned process to stop and no confirmed exit (starting, unspawned
      // error, or a live row without an observed handle): refuse truthfully.
      this.noticeError = "No owned process to stop";
      return;
    }
    if (isCompleteIdle(item)) {
      // Positively observed complete idleness: request the stop directly;
      // the parent revalidates fresh idle before acting.
      this.noticeError = undefined;
      this.emit({ type: "stop-remove", id: item.id, confirmed: false });
      return;
    }
    // Active or unknown: explicit confirmation with a frozen target id.
    this.openStopRemoveConfirmation(item.id);
  }

  private openStopRemoveConfirmation(id: string): void {
    this.forgetDisplayedRoster(); // the confirmation replaces the roster
    this.confirmPurpose = "stop-remove";
    this.stopRemoveTargetId = id; // frozen: later navigation never retargets
    this.stopConfirmDisplayed = false; // the warning must be drawn before a stop
    this._focus = "confirm";
  }

  /**
   * Cancel the stop confirmation: preserve the highlighted row and sidebar
   * input ownership, reset the purpose, send no native input, keep visible.
   */
  private cancelStopRemove(): void {
    this.confirmPurpose = "quit";
    this.stopRemoveTargetId = undefined;
    this.stopConfirmDisplayed = false;
    this._focus = "sidebar";
  }

  /**
   * Confirms the frozen stop target only while it still exists and is live
   * owned; a vanished or no-longer-live target is refused, never a sibling.
   */
  private confirmStopRemove(): void {
    const id = this.stopRemoveTargetId;
    this.confirmPurpose = "quit";
    this.stopRemoveTargetId = undefined;
    this.stopConfirmDisplayed = false;
    this._focus = "sidebar";
    if (id === undefined) return;
    const entry = this.findItemEntry(id);
    if (entry === undefined || entry.item === undefined) {
      this.noticeError = "Session no longer exists";
      return;
    }
    if (entry.item.hasLiveProcess !== true) {
      this.noticeError = "Session is no longer live";
      return;
    }
    this.emit({ type: "stop-remove", id, confirmed: true });
  }

  // --- Remote Close: the owner's row, asked over the existing roster lane. ---

  /**
   * One deliberate `d`/Delete on a remote card. It emits the drawn target and
   * nothing else: no confirmation flag, no local removal, no guess. Main proves
   * the exact written highlight and decides whether an owner request may be
   * sent directly or needs this operator's written confirmation first.
   */
  private requestRemoteClose(): void {
    const shown = this.displayedRoster;
    const drawn = shown !== undefined && shown.selectedKey !== undefined
      && shown.selectedKey === this.selectedEntryKey
      ? this.remoteCloseRowFrom(shown)
      : undefined;
    if (drawn === undefined) {
      this.noticeError = "Highlight a completely displayed remote session row to close it";
      return;
    }
    if (drawn.hostRunId === null || drawn.hostRunId.length === 0) {
      // No observed owner run: a Close is never guessed against another run.
      this.noticeError = "That remote session's owner run was not observed; no close was requested";
      return;
    }
    this.noticeError = undefined;
    this.emit({
      type: "remote-close-request",
      hostId: drawn.hostId,
      hostRunId: drawn.hostRunId,
      rowId: drawn.rowId,
    });
  }

  /**
   * One deliberate `E` on a remote card. It emits the drawn exact owner target and
   * nothing else: no local id, no rename, no confirmation, no guess. The row's
   * owner-reported backend decides WHICH shared intent is emitted — a native CLI
   * row asks for a host-side row name, every other row asks about the OWNER's Pi
   * conversation with its observed tuple — and a row with no reported backend is
   * never guessed into either lane. Main independently proves the written highlight
   * and the owner revalidates its own row.
   */
  private requestRemoteEdit(): void {
    const shown = this.displayedRoster;
    const drawn = shown !== undefined && shown.selectedKey !== undefined
      && shown.selectedKey === this.selectedEntryKey
      ? this.remoteEditRowFrom(shown)
      : undefined;
    if (drawn !== undefined) {
      this.noticeError = undefined;
      this.emit({
        type: "edit-remote",
        hostId: drawn.hostId,
        hostRunId: drawn.hostRunId,
        rowId: drawn.rowId,
        nativeSessionId: drawn.nativeSessionId,
        nativeSessionEpoch: drawn.nativeSessionEpoch,
      });
      return;
    }
    const nativeDrawn = shown !== undefined && shown.selectedKey !== undefined
      && shown.selectedKey === this.selectedEntryKey
      ? this.remoteNativeNameRowFrom(shown)
      : undefined;
    if (nativeDrawn !== undefined) {
      this.noticeError = undefined;
      this.emit({
        type: "edit-remote-native",
        hostId: nativeDrawn.hostId,
        hostRunId: nativeDrawn.hostRunId,
        rowId: nativeDrawn.rowId,
        backend: nativeDrawn.backend,
        ...(nativeDrawn.nativeNameSelection === undefined ? {} : { nativeNameSelection: nativeDrawn.nativeNameSelection }),
      });
      return;
    }
    const entry = this.currentEntry();
    this.noticeError = this.remoteEditRefusalNotice(entry?.remote);
  }

  /**
   * The remote name-edit highlight of one roster render record, or undefined
   * when that render did not draw a complete eligible remote card as its
   * highlight. Eligibility reads the DRAWN card plus the CURRENT snapshot's
   * description of its owner: a stale observation, an absent or empty owner run,
   * an unobserved native tuple, a disconnected destination, a replaced owner run,
   * and an owner that does not report rename support each produce undefined.
   */
  private remoteEditRowFrom(shown: DisplayedRoster | undefined): SidebarRemoteEditRow | undefined {
    // The DRAWN highlight decides, never the logical selection alone.
    const key = shown?.selectedKey;
    if (shown === undefined || key === undefined) return undefined;
    if (shown.focus !== "sidebar" || shown.signature !== this.rosterSignature()) return undefined;
    const region = shown.regions.get(key);
    const entry = region?.entry;
    if (region === undefined || entry === undefined) return undefined;
    if (entry.kind !== "remote" || entry.remote === undefined) return undefined;
    if (region.height !== this.entryHeight(entry)) return undefined;
    const remote = entry.remote;
    if (remote.rosterState !== "current") return undefined;
    if (typeof remote.hostRunId !== "string" || remote.hostRunId.length === 0) return undefined;
    // Native CLI Edit is separate from Pi conversation rename. The backend is
    // the owner's typed fact, never inferred.
    if (isNativeCliBackend(remote.row.backend)) return undefined;
    const native = remote.row.nativeSession;
    if (native === null || !isValidNativeSessionId(native.sessionId)
      || !Number.isSafeInteger(native.epoch) || native.epoch < 1) return undefined;
    if (this.remoteRenameHost(remote.hostId, remote.hostRunId) === undefined) return undefined;
    return Object.freeze({
      hostId: remote.hostId,
      hostRunId: remote.hostRunId,
      rowId: remote.row.id,
      nativeSessionId: native.sessionId,
      nativeSessionEpoch: native.epoch,
      row: region.row,
      height: region.height,
      cols: shown.cols,
      rows: shown.rows,
      focus: shown.focus,
      title: remoteCardTitle(remote),
      hostLabel: sanitizeBounded(remote.hostLabel, PEER_LABEL_MAX_CODEPOINTS),
    });
  }

  /** The truthful bounded notice for a remote name edit this side refuses. */
  private remoteEditRefusalNotice(remote: SidebarRemoteEntry | undefined): string {
    if (remote === undefined) return REMOTE_EDIT_NOT_DRAWN_NOTICE;
    if (remote.rosterState !== "current") return REMOTE_EDIT_STALE_NOTICE;
    if (typeof remote.hostRunId !== "string" || remote.hostRunId.length === 0) {
      return REMOTE_EDIT_NO_RUN_NOTICE;
    }
    if (isNativeCliBackend(remote.row.backend)) return this.remoteNativeNameRefusalNotice(remote);
    if (remote.row.nativeSession === null) return REMOTE_EDIT_NO_NATIVE_NOTICE;
    const host = (this.peerUiSnapshot?.hosts ?? []).find((candidate) => candidate.id === remote.hostId);
    if (host === undefined || host.state !== "connected") return REMOTE_EDIT_TARGET_CHANGED_NOTICE;
    if (host.renameSupported !== true) return REMOTE_EDIT_UNSUPPORTED_NOTICE;
    if (host.roster.state !== "current" || host.roster.hostRunId !== remote.hostRunId) {
      return REMOTE_EDIT_TARGET_CHANGED_NOTICE;
    }
    return REMOTE_EDIT_NOT_DRAWN_NOTICE;
  }

  /** The current projection of one exact owner row, when it is still listed. */
  private findRemoteEntry(hostId: string, rowId: string): SidebarEntry | undefined {
    const key = remoteRosterEntryKey(hostId, rowId);
    return this.entries.find((entry) => entry.key === key);
  }

  /** Read the exact drawn native highlight; never replace its selection with a fresher one. */
  private remoteNativeNameRowFrom(shown: DisplayedRoster | undefined): SidebarRemoteNativeEditRow | undefined {
    const key = shown?.selectedKey;
    if (shown === undefined || key === undefined) return undefined;
    if (shown.focus !== "sidebar" || shown.signature !== this.rosterSignature()) return undefined;
    const region = shown.regions.get(key);
    const entry = region?.entry;
    if (region === undefined || entry === undefined) return undefined;
    if (entry.kind !== "remote" || entry.remote === undefined) return undefined;
    if (region.height !== this.entryHeight(entry)) return undefined;
    const remote = entry.remote;
    if (remote.rosterState !== "current") return undefined;
    if (typeof remote.hostRunId !== "string" || remote.hostRunId.length === 0) return undefined;
    if (!isNativeCliBackend(remote.row.backend)) return undefined;
    const target = {
      hostId: remote.hostId,
      hostRunId: remote.hostRunId,
      rowId: remote.row.id,
      backend: remote.row.backend,
      ...(remote.row.nativeNameSelection === undefined ? {} : { nativeNameSelection: remote.row.nativeNameSelection }),
    };
    if (!this.remoteNativeEditRowStillProjected(target)) return undefined;
    return Object.freeze({
      ...target,
      row: region.row,
      height: region.height,
      cols: shown.cols,
      rows: shown.rows,
      focus: shown.focus,
      title: remoteCardTitle(remote),
      hostLabel: sanitizeBounded(remote.hostLabel, PEER_LABEL_MAX_CODEPOINTS),
    });
  }

  /** The truthful bounded notice for a native Edit this side refuses. */
  private remoteNativeNameRefusalNotice(remote: SidebarRemoteEntry | undefined): string {
    if (remote === undefined) return REMOTE_EDIT_NOT_DRAWN_NOTICE;
    if (remote.rosterState !== "current") return REMOTE_EDIT_STALE_NOTICE;
    if (typeof remote.hostRunId !== "string" || remote.hostRunId.length === 0) {
      return REMOTE_EDIT_NO_RUN_NOTICE;
    }
    const host = (this.peerUiSnapshot?.hosts ?? []).find((candidate) => candidate.id === remote.hostId);
    if (host === undefined || host.state !== "connected") return REMOTE_EDIT_TARGET_CHANGED_NOTICE;
    if (host.roster.state !== "current" || host.roster.hostRunId !== remote.hostRunId) {
      return REMOTE_EDIT_TARGET_CHANGED_NOTICE;
    }
    if (remote.row.backend === "codex") {
      if (host.nativeNameSupported !== true) return REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE;
      if (!isNativeNameSelection(remote.row.nativeNameSelection)) return REMOTE_CODEX_NAME_NO_SELECTION_NOTICE;
    }
    return REMOTE_EDIT_NOT_DRAWN_NOTICE;
  }

  /**
   * The CURRENT snapshot's description of one owner host for a name edit. Only a
   * connected destination whose current complete observation carries this exact
   * run and reports rename support qualifies. An absent snapshot, an older DTO
   * that carries no run or no capability, and a `renameSupported: false` owner
   * never do: support is never inferred from a label, endpoint, or past success.
   */
  private remoteRenameHost(hostId: string, hostRunId: string): PeerUiHost | undefined {
    const host = (this.peerUiSnapshot?.hosts ?? []).find((candidate) => candidate.id === hostId);
    if (host === undefined || host.state !== "connected") return undefined;
    if (host.renameSupported !== true) return undefined;
    if (host.roster.state !== "current") return undefined;
    if (host.roster.hostRunId !== hostRunId) return undefined;
    return host;
  }

  /**
   * Whether the CURRENT projection still names this exact row, owner run, and
   * native conversation tuple. A removed or replaced row, a new owner run, a
   * stale observation, and a changed native tuple all refuse; the open form is
   * never silently retargeted to a sibling or a newer row of the same label.
   */
  private remoteEditRowStillProjected(
    target: Pick<Extract<EditFormTarget, { readonly kind: "remote" }>, "hostId" | "hostRunId" | "rowId" | "nativeSession">,
  ): boolean {
    const host = this.remoteRenameHost(target.hostId, target.hostRunId);
    if (host === undefined) return false;
    const rows = host.roster.rows;
    if (rows === null) return false;
    const row = rows.find((candidate) => candidate.id === target.rowId);
    if (row === undefined) return false;
    const native = row.nativeSession;
    return native !== null
      && native.sessionId === target.nativeSession.sessionId
      && native.epoch === target.nativeSession.epoch;
  }

  /** Claude needs a current typed row; Codex also needs the exact negotiated selection. */
  private remoteNativeEditRowStillProjected(target: Pick<SidebarRemoteNativeEditRow,
    "hostId" | "hostRunId" | "rowId" | "backend" | "nativeNameSelection">): boolean {
    const host = this.peerUiSnapshot?.hosts?.find((candidate) => candidate.id === target.hostId);
    if (host?.state !== "connected" || host.roster.state !== "current"
      || !target.hostRunId || host.roster.hostRunId !== target.hostRunId) return false;
    const row = host.roster.rows?.find((candidate) => candidate.id === target.rowId);
    if (target.backend === "claude") return row?.backend === "claude";
    return host.nativeNameSupported === true && isNativeNameSelection(target.nativeNameSelection)
      && isOwnerCodexRenameRowStillCurrent(row, { backend: target.backend, nativeNameSelection: target.nativeNameSelection });
  }

  /**
   * Opens the deliberate remote-close confirmation for the frozen target. The
   * generation advances on every open, so a re-opened dialog is a new decision
   * even when every drawn byte matches the previous one.
   */
  private openRemoteCloseConfirmation(target: FrozenRemoteCloseTarget): void {
    this.forgetDisplayedRoster(); // the confirmation replaces the roster
    this.remoteCloseTarget = target; // frozen: later navigation never retargets
    this.remoteCloseGeneration += 1;
    this.remoteCloseNotice = undefined;
    this.invalidateRemoteCloseConfirmationDisplay();
    this.confirmPurpose = "remote-close";
    this._focus = "confirm";
    this.onInvalidate?.();
  }

  /**
   * Cancel without any owner request: the highlighted row, focus ownership, and
   * every local session stay exactly as they were, and nothing is emitted.
   */
  private cancelRemoteCloseConfirmation(): void {
    this.remoteCloseTarget = undefined;
    this.remoteCloseNotice = undefined;
    this.invalidateRemoteCloseConfirmationDisplay();
    this.confirmPurpose = "quit";
    this._focus = "sidebar";
    this.onInvalidate?.();
  }

  /**
   * One deliberate confirmation of the frozen target, emitted only while this
   * exact dialog frame is current AND already settled by the actual writer.
   * Main rechecks the same receipt synchronously before it awaits anything, so a
   * cancelled, superseded, too-small, queued, held, or stale frame sends nothing.
   */
  private applyRemoteCloseConfirmation(data: string): void {
    const display = this.remoteCloseDisplay;
    const target = this.remoteCloseTarget;
    if (display === undefined || target === undefined
      || !this.isRemoteCloseConfirmationRenderCurrent(display.generation, display.token)) {
      this.remoteCloseNotice = "No current dialog frame; no close was requested";
      this.onInvalidate?.();
      return;
    }
    if (this.remoteCloseWrittenToken !== display.token) {
      this.remoteCloseNotice = "No written receipt for this dialog yet; no close was requested";
      this.onInvalidate?.();
      return;
    }
    const generation = display.generation;
    const renderToken = display.token;
    // Claim the held confirm key so its repeat/release cannot submit twice.
    this.claimHeldAction(this.peerConsentActionMatcher(data));
    // Dispatch while this exact dialog is still current: Main's synchronous
    // guard must observe a live, current, written dialog for this generation.
    this.emit({
      type: "remote-close-confirmed",
      hostId: target.hostId,
      hostRunId: target.hostRunId,
      rowId: target.rowId,
      generation,
      renderToken,
    });
    // Dismiss only the same dialog this intent came from, and only while its
    // written proof still stands: a refused submission keeps the frame (and its
    // notice) so the operator can review it again.
    if (this.remoteCloseTarget !== target || this.remoteCloseGeneration !== generation) return;
    if (this.remoteCloseDisplay === undefined || this.remoteCloseWrittenToken !== renderToken) {
      this.remoteCloseNotice = "No current written dialog frame; no close was requested";
      this.onInvalidate?.();
      return;
    }
    this.remoteCloseTarget = undefined;
    this.remoteCloseNotice = undefined;
    this.invalidateRemoteCloseConfirmationDisplay();
    this.confirmPurpose = "quit";
    this._focus = "sidebar";
    this.onInvalidate?.();
  }

  /**
   * Quit requires confirmation for starting/alive rows or any row whose
   * snapshot says the host still owns a live process. With none, the explicit
   * quit action is emitted immediately; no other key path quits the host.
   */
  private activateQuit(): void {
    this.cancelRowResume();
    const hasLive = this.rowStore.some(requiresQuitConfirmation);
    if (hasLive) {
      this.forgetDisplayedRoster(); // the confirmation replaces the roster
      this._focus = "confirm";
      return;
    }
    this.emit({ type: "quit" });
  }

  // --- Forms use the real public Editor adapter for every editable value. ---

  private handleHostResourcesInput(data: string): void {
    // This pane has no text target: pasted bodies cannot become refresh or
    // dismissal commands. Held refresh keys stay fenced across a dismissal.
    if (this.routeBracketedPaste(data)) return;
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    if (this.handleReservedToggle(data, () => this.dismissHostResourcesPane())) return;
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return;
    }
    if (this.consumeSavedActionClaim(data)) return;
    if (isKeyRelease(data)) return;
    if (matchesKey(data, "escape")) {
      if (isKeyRepeat(data)) return;
      this.formEscapeClaimed = true;
      this.dismissHostResourcesPane();
      return;
    }
    if (isKeyRepeat(data)) return;
    if (matchesKey(data, "up")) {
      this.scrollHostResources(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.scrollHostResources(1);
      return;
    }
    const printable = printableOf(data);
    if (printable === "r" || printable === "R") {
      this.claimHeldAction((candidate) => {
        const key = printableOf(candidate);
        return key === "r" || key === "R";
      });
      this.requestHostResourcesRefresh();
    }
  }

  private handleFormInput(data: string): void {
    if (this.formKind === "host-resources") {
      if (this.hostResourcesTransaction) this.handleReviewSettingsInput(data);
      else this.handleHostResourcesInput(data);
      return;
    }
    if (this.formKind === "saved") {
      this.handleSavedPaneInput(data);
      return;
    }
    if (this.formKind === "peer") {
      this.handlePeerPaneInput(data);
      return;
    }
    if (this.formKind === "settings") {
      this.handleSettingsMenuInput(data);
      return;
    }
    if (this.formKind === "theme") {
      this.themePane.handleInput(data);
      return;
    }
    if (this.formKind === "logging") {
      this.loggingPane.handleInput(data);
      return;
    }
    // #653: the review-settings screens own their input; its text edits use the
    // ordinary shared field path below.
    if (this.formKind === "review-settings" && this.handleReviewSettingsInput(data)) return;
    // Standard Shift+Tab is recognized BEFORE the bracketed-paste carry: the
    // canonical back-tab packet ends with a lone ESC[ prefix, which that fence
    // would otherwise park as a possible paste opener and consume. Nothing is
    // bypassed while a real paste is in progress or a carry is outstanding.
    if (!this.formPasteActive && this.formPasteCarry.length === 0
      && this.formKind === "new" && matchesShiftTab(data)
      && this.handleNewFormSelectionKey(data)) return;
    if (this.routeBracketedPaste(data)) {
      // A Git clone paste is buffered WHOLE before any of it reaches a field,
      // and while a clone request is pending it is consumed and dropped: a
      // paste must never move the proof of a dispatched request after a pending
      // redraw has moved focus (#857 review).
      if (this.formHostPicker !== undefined) {
        this.feedFormHostPicker(data);
        return;
      }
      if (this.newFormCloneSlotActive() || this.formModeFocused
        || typeof this.pendingCreate?.createWorkspace === "object") {
        this.routeClonePaste(data);
        return;
      }
      // A pasted body is opaque to host actions, and it can never edit a field
      // the operator is not typing in: while one of the New form's host-owned
      // selection controls owns the focus the chunk is consumed instead of
      // reaching the hidden editor.
      if (this.formKind !== "new" || (!this.formHostFocused && !this.formProviderFocused
        && !this.formModeFocused && !this.formCreateFocused)) {
        this.formField?.handleInput(data);
      }
      return;
    }
    // Fence the held Escape that canceled only a host-owned form across focus
    // domains until its release or a fresh Escape press.
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    if (this.handleReservedToggle(data, () => this.abandonForm())) return;
    // Host-owned form UI: the configured return chord never dismisses, submits, forwards to the
    // child, or steals ownership; it is consumed in every event form. An
    // initial press is claimed so its repeat/release stays fenced if a focus
    // change (e.g. the reserved toggle) happens while the key is still held;
    // the release clears the claim.
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return;
    }
    if (this.formHostPicker !== undefined) {
      this.handleFormHostPickerKey(data);
      return;
    }
    if (this.formKind === "shortcuts" && matchesKey(data, "tab")) {
      if (!isKeyRelease(data) && !isKeyRepeat(data)) this.switchShortcutField();
      return;
    }
    if (this.formKind === "peer-field" && matchesKey(data, "tab")) {
      // A network field editor holds exactly one field: Tab cycles nothing here
      // and is consumed rather than inserted into the value or forwarded.
      return;
    }
    if (isKeyRelease(data)) return;
    // A held Escape's repeat never cancels a form: the press may have just
    // dismissed the native completion list, and its repeat must not then cancel
    // New or Edit, hide the roster, or reach the child. Only a fresh press
    // cancels; the field's own completion-list Escape precedence is intact.
    if (matchesKey(data, "escape") && isKeyRepeat(data)) return;
    if (this.pendingCreate || this.pendingRename || this.pendingShortcutSave) {
      // The configured cancel binding still abandons a pending New/Edit form;
      // a held repeat never cancels a pending Edit rename (existing rule).
      if (this.formMatchesCancel(data)
        && (this.formKind !== "edit" || !isKeyRepeat(data))) this.escapeFromForm();
      return;
    }
    // Claim every fresh, non-pasted form Escape BEFORE the field sees it: the
    // field may consume this press to dismiss its own native completion list
    // without cancelling, and the still-held key's repeat/release can arrive
    // after a reserved toggle, a focus change, or a completed create. Without
    // an early claim those later events would hide the roster or become child
    // input. The field still receives the press first, so its completion-list
    // precedence and the reserved-toggle priority are unchanged.
    if (matchesKey(data, "escape")) this.formEscapeClaimed = true;
    if (this.handleNewFormSelectionKey(data)) return;
    if (this.formField) {
      // Capture the exact canonical key id while the field synchronously
      // handles this packet, so a multi-binding submit fences the binding that
      // actually fired rather than the whole action matcher.
      this.formInputSubmitKey = this.formMatchesSubmit(data)
        ? parseKey(data) as KeyId | undefined
        : undefined;
      try {
        this.formField.handleInput(data);
      } finally {
        this.formInputSubmitKey = undefined;
      }
    } else if (matchesKey(data, "escape")
      || (this.formKind === "edit" && this.editTarget?.kind === "claude-read-only" && this.formMatchesCancel(data))) {
      this.escapeFromForm();
    }
  }

  /** Keep bracketed-paste chunks opaque to host actions; the native Editor still owns their contents. */
  private routeBracketedPaste(data: string): boolean {
    let owned = this.formPasteActive;
    let combined = this.formPasteCarry + data;
    this.formPasteCarry = "";

    for (;;) {
      const marker = this.formPasteActive ? BRACKETED_PASTE_END : BRACKETED_PASTE_START;
      const index = combined.indexOf(marker);
      if (index < 0) {
        const suffixLength = markerSuffixLength(combined, marker);
        this.formPasteCarry = suffixLength === 0 ? "" : combined.slice(-suffixLength);
        if (combined === "\x1b" && !owned) return false;
        return owned || suffixLength > 0;
      }
      owned = true;
      this.formPasteActive = !this.formPasteActive;
      combined = combined.slice(index + marker.length);
    }
  }




  // --- Saved-conversation picker (issue 323): deliberate, read-only. ---

  /**
   * Opens the saved-conversation picker in the form pane slot and requests a
   * fresh listing of the shared native catalog. Highlighting rows never
   * touches any running session; only an explicit Enter on a row emits a
   * saved-open action.
   */
  private openSavedPane(): void {
    this.forgetDisplayedRoster(); // narrow layouts overlay the roster
    this.disposeSavedQueryInput();
    this.disposeFormField();
    this.formKind = "saved";
    this.editTarget = undefined;
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.pendingSavedOpen = undefined;
    this.pendingSavedDeleteCheck = undefined;
    this.savedDeleteTarget = undefined;
    this.savedDeleteOperation = undefined;
    this.invalidateSavedDeleteConfirmationDisplay();
    this.formError = undefined;
    this.noticeError = undefined;
    this.savedRows = [];
    this.savedIssueCount = 0;
    this.savedError = undefined;
    this.savedSelectedIndex = 0;
    this.savedListTop = 0;
    // Every opening shows LOCAL with a blank query; nothing of an earlier
    // remote choice, its results, or its pending UI ownership survives.
    this.resetRemoteSavedPicker();
    this._focus = "form";
    this.displayedSavedRows = undefined;
    const requestId = this.nextRequestId++;
    this.savedPickerId = requestId;
    this.savedQueryRevision = 0;
    this.openSavedQueryInput();
    this.pendingSavedList = { requestId };
    this.emit({ type: "saved-list", requestId });
  }

  /** A fresh native query Input (blank), with the same fallback notice as before. */
  private openSavedQueryInput(): void {
    this.disposeSavedQueryInput();
    const { input, notice } = this.createQueryInput();
    this.savedQueryInput = input;
    this.savedQueryNotice = notice;
  }

  private createQueryInput(): { readonly input: SidebarSavedQueryInput; readonly notice: string | undefined } {
    try {
      const input = this.createSavedQueryInput?.() ?? createDefaultSavedQueryInput();
      return { input, notice: input.notice };
    } catch {
      return {
        input: createDefaultSavedQueryInput(),
        notice: "Native query input is unavailable; using Pi's default keys",
      };
    }
  }

  /** Drop every remote Saved fact and UI ownership; accepted owner work is never cancelled. */
  private resetRemoteSavedPicker(): void {
    this.savedHost = { kind: "local" };
    this.savedHostFocused = false;
    this.remoteSaved = undefined;
    this.remoteSavedNotice = undefined;
    this.pendingRemoteSavedResume = undefined;
    this.pendingRemoteSavedDeleteCheck = undefined;
    this.remoteSavedDeleteTarget = undefined;
    this.remoteSavedDeleteOperation = undefined;
    this.remoteSavedPolicyOverlay = undefined;
    this.retireSavedViewAuthority();
  }

  /**
   * Advance the monotonic Saved view epoch: the drawn remote frame and every
   * frozen remote operation lose their UI authority for good (a later return to
   * identical values cannot revive them), and an unanswered Delete prepare is
   * dropped. A pending Resume keeps only its duplicate fence; its late reply can
   * no longer select anything. Accepted owner work is never cancelled.
   */
  private retireSavedViewAuthority(): void {
    this.savedViewEpoch += 1;
    this.invalidateSavedPickerPresentation();
    this.pendingRemoteSavedDeleteCheck = undefined;
  }

  /**
   * Dismisses the picker and restores the roster display. Cancelling an
   * outstanding listing only aborts that read; it never pauses, stops, or
   * rolls back any instance. A pending saved-open keeps running in the
   * backend; its late result is fenced by requestId.
   */
  private dismissSavedPane(): void {
    const pickerId = this.savedPickerId;
    if (pickerId !== undefined) {
      // Closed discriminator: a remote picker retires only through its own
      // remote intent and never reaches Main's local catalog route.
      if (this.savedHost.kind === "remote") {
        this.emit({ type: "saved-remote-dismiss", pickerId, hostId: this.savedHost.hostId });
      } else {
        this.emit({ type: "saved-dismiss", pickerId });
      }
    }
    if (this.pendingSavedList !== undefined) {
      this.emit({ type: "saved-cancel", requestId: this.pendingSavedList.requestId });
      this.pendingSavedList = undefined;
    }
    this.pendingSavedOpen = undefined; // UI ownership only; the backend op continues
    this.clearSavedPickerState();
    this.abandonForm();
    this.savedError = undefined;
    this.displayedSavedRows = undefined; // dismissal invalidates the display record
    this._focus = "sidebar";
  }

  private handleSavedPaneInput(data: string): void {
    // The Host line (shown only when a remote choice exists) is reached with
    // standard Shift+Tab, recognized before the bracketed-paste carry exactly as
    // the New form's Host line is. Nothing is bypassed during a real paste.
    if (!this.formPasteActive && this.formPasteCarry.length === 0
      && this.savedHostLineShown() && matchesShiftTab(data)
      && this.handleSavedHostKey(data)) return;
    // Bracketed paste is opaque in the picker and never activates a row; a
    // streamed body chunk that merely equals a host/native action must not
    // dismiss or delete. The native Input still owns paste insertion, except
    // while the Host line owns focus: a paste never edits a hidden query.
    if (this.routeBracketedPaste(data)) {
      if (!this.savedHostFocused) this.feedSavedQueryInput(data);
      return;
    }
    // Fence the held Escape that canceled only a host-owned form across focus
    // domains until its release or a fresh Escape press.
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    if (this.handleReservedToggle(data, () => this.dismissSavedPane())) return;
    // Host-owned picker UI: the configured return chord is consumed, never a row action. An
    // initial press is claimed so its repeat/release stays fenced across any
    // subsequent focus change while the key is still held; the release clears
    // the claim.
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return;
    }
    if (this.consumeSavedActionClaim(data)) return;
    // While the Host line owns focus only its own selection gestures act.
    if (this.savedHostFocused && this.handleSavedHostKey(data)) return;
    if (isKeyRelease(data)) return;
    if (this.savedMatches(data, "tui.select.up")) {
      this.moveSavedSelection(-1);
      this.onInvalidate?.();
      return;
    }
    if (this.savedMatches(data, "tui.select.down")) {
      this.moveSavedSelection(1);
      this.onInvalidate?.();
      return;
    }
    // Suppress repeats of host actions while preserving native Input editing repeats.
    if (isKeyRepeat(data)) {
      const actionRepeat = this.savedMatches(data, "app.session.delete")
        || this.savedMatches(data, "tui.select.confirm")
        || this.savedMatches(data, "tui.select.cancel")
        || (this.savedQuery.length === 0
          && this.savedMatches(data, "app.session.deleteNoninvasive"));
      if (!actionRepeat) this.feedSavedQueryInput(data);
      return;
    }
    // Local and remote rows take separate routes: a remote row can never reach a
    // local saved-open/delete action (or the reverse), whatever its id or file.
    if (this.savedMatches(data, "app.session.delete")) {
      if (this.savedHost.kind === "remote") this.beginRemoteSavedDeleteCheck("app.session.delete");
      else this.beginSavedDeleteCheck("app.session.delete");
      return;
    }
    if (this.savedMatches(data, "app.session.deleteNoninvasive")) {
      if (this.savedQuery.length !== 0) this.feedSavedQueryInput(data);
      else if (this.savedHost.kind === "remote") this.beginRemoteSavedDeleteCheck("app.session.deleteNoninvasive");
      else this.beginSavedDeleteCheck("app.session.deleteNoninvasive");
      return;
    }
    if (this.savedMatches(data, "tui.select.confirm")) {
      if (this.savedHost.kind === "remote") this.activateRemoteSavedRow(this.savedSelectedIndex);
      else this.activateSavedRow();
      return;
    }
    if (this.savedMatches(data, "tui.select.cancel")) {
      this.claimSavedAction(this.savedActionMatcher("tui.select.cancel"));
      if (matchesKey(data, "escape")) this.formEscapeClaimed = true;
      this.dismissSavedPane();
      return;
    }
    this.feedSavedQueryInput(data);
  }

  private savedMatches(data: string, action: SidebarSavedPickerAction): boolean {
    try {
      return this.savedQueryInput?.matches(data, action) ?? defaultSavedActionMatch(data, action);
    } catch {
      return false;
    }
  }

  private feedSavedQueryInput(data: string): void {
    const input = this.savedQueryInput;
    if (!input) return;
    const before = input.getValue();
    try { input.handleInput(data); } catch { return; }
    const after = input.getValue();
    if (after !== before) {
      this.displayedSavedRows = undefined;
      this.savedQueryRevision += 1;
      if (this.savedHost.kind === "remote") {
        // The OWNER matches the exact query text; this side never searches,
        // indexes, or filters anything itself.
        this.requestRemoteSavedResult(false);
      } else if (this.savedPickerId !== undefined) {
        this.emit({
          type: "saved-search",
          pickerId: this.savedPickerId,
          revision: this.savedQueryRevision,
          query: after,
        });
      }
    }
    this.onInvalidate?.();
  }

  private beginSavedDeleteCheck(action: "app.session.delete" | "app.session.deleteNoninvasive"): void {
    if (this.savedHost.kind !== "local") return;
    if (this.pendingSavedList !== undefined || this.pendingSavedOpen !== undefined
      || this.pendingSavedDeleteCheck !== undefined || this.savedDeleteTarget !== undefined) return;
    const row = this.savedRows[this.savedSelectedIndex];
    const shown = this.displayedSavedRows;
    const pickerId = this.savedPickerId;
    if (row === undefined || shown === undefined || pickerId === undefined
      || !shown.entries.some((entry) => entry.index === this.savedSelectedIndex && entry.entry === row)) return;
    const requestId = this.nextRequestId++;
    const context: SavedDeleteContext = Object.freeze({
      pickerId,
      requestId,
      id: row.id,
      file: row.file,
      revision: this.savedQueryRevision,
      row: Object.freeze({ ...row }),
    });
    this.pendingSavedDeleteCheck = context;
    this.displayedSavedRows = undefined;
    this.savedError = undefined;
    this.claimSavedAction(this.savedActionMatcher(action));
    this.emit({
      type: "saved-delete-prepare",
      pickerId,
      requestId,
      id: row.id,
      file: row.file,
      revision: this.savedQueryRevision,
    });
  }

  private claimSavedAction(matches: (data: string) => boolean): void {
    this.claimHeldAction(matches);
  }

  /** Bounded held-key fence shared by picker and network-consent actions. */
  private claimHeldAction(matches: (data: string) => boolean): void {
    this.savedActionClaims.push(matches);
    if (this.savedActionClaims.length > 8) this.savedActionClaims.splice(0, this.savedActionClaims.length - 8);
  }

  private savedActionMatcher(action: SidebarSavedPickerAction): (data: string) => boolean {
    const input = this.savedQueryInput;
    return input === undefined
      ? (data) => defaultSavedActionMatch(data, action)
      : (data) => input.matches(data, action);
  }

  private consumeSavedActionClaim(data: string): boolean {
    let consumed = false;
    for (const matches of [...this.savedActionClaims]) {
      let matched = false;
      try { matched = matches(data); } catch { /* malformed event is not a match */ }
      if (!matched) continue;
      if (isKeyRelease(data)) {
        this.savedActionClaims.splice(this.savedActionClaims.indexOf(matches), 1);
        consumed = true;
      } else if (isKeyRepeat(data)) {
        consumed = true;
      } else {
        this.savedActionClaims.splice(this.savedActionClaims.indexOf(matches), 1);
      }
    }
    return consumed;
  }

  private moveSavedSelection(delta: number): void {
    if (this.savedHost.kind === "remote") {
      // Absolute wrap over the FULL owner total (0 -> last and last -> 0); an
      // uncached target is reached through one bounded window read.
      const total = this.remoteSaved?.result?.total ?? 0;
      if (total === 0) return;
      const current = Math.min(this.savedSelectedIndex, total - 1);
      const next = delta > 0
        ? (current + 1 >= total ? 0 : current + 1)
        : (current === 0 ? total - 1 : current - 1);
      if (next !== this.savedSelectedIndex) {
        this.savedSelectedIndex = next;
        // An actual selection change permanently retires every written frame
        // and pending UI ownership; moving back never revives them.
        this.retireSavedViewAuthority();
      }
      this.requestRemoteSavedCoverage();
      return;
    }
    if (this.savedRows.length === 0) return;
    const current = this.savedSelectedIndex;
    this.savedSelectedIndex = (current + delta + this.savedRows.length) % this.savedRows.length;
  }

  /**
   * Deliberately opens the highlighted conversation. While a listing is still
   * in flight there is nothing to open; while an open is already pending the
   * row is not re-emitted.
   */
  private activateSavedRow(): void {
    if (this.savedHost.kind !== "local") return;
    if (this.pendingSavedList !== undefined) return;
    const row = this.savedRows[this.savedSelectedIndex];
    if (row === undefined) return;
    // Refuse to open a row the last valid picker render could not show whole:
    // a too-small fallback or an undrawn/hidden selection never opens.
    if (this.displayedSavedRows === undefined
      || !this.displayedSavedRows.entries.some((displayed) => displayed.index === this.savedSelectedIndex
        && displayed.entry === row)) return;
    if (this.pendingSavedOpen !== undefined) {
      this.savedError = "A saved conversation is already starting";
      return;
    }
    const requestId = this.nextRequestId++;
    this.pendingSavedOpen = { requestId };
    this.savedError = undefined;
    // Claim the fresh submit key that opened the saved conversation: its
    // repeat/release must not reach the newly focused native child after a
    // successful completion. The picker's open key is Enter.
    const confirmMatcher = this.savedActionMatcher("tui.select.confirm");
    this.formSubmitClaim = confirmMatcher;
    this.claimSavedAction(confirmMatcher);
    this.emit({ type: "saved-open", requestId, file: row.file, sessionId: row.id });
  }

  /**
   * Accepts one saved-conversation listing only while that request still owns
   * the pane. Stale completions (dismissed or superseded panes) are ignored
   * entirely and never seize a later-opened or dismissed UI.
   */
  completeSavedList(
    requestId: number,
    rows: readonly SidebarSavedRow[],
    issueCount: number,
    pickerId = requestId,
  ): boolean {
    if (this.pendingSavedList?.requestId !== requestId) return false; // stale: ignore
    if (this.savedHost.kind !== "local") return false;
    if (this.savedPickerId !== pickerId || (this.formKind !== "saved" && this.confirmPurpose !== "saved-delete")) return false;
    this.pendingSavedList = undefined;
    this.savedRows = sanitizeSavedRows(rows);
    this.displayedSavedRows = undefined; // catalog replacement invalidates the display record
    this.savedIssueCount = Number.isSafeInteger(issueCount) && issueCount > 0 ? issueCount : 0;
    this.savedError = this.savedError ?? this.savedQueryNotice;
    if (this.savedSelectedIndex >= this.savedRows.length) this.savedSelectedIndex = Math.max(0, this.savedRows.length - 1);
    return true;
  }

  /** Replace picker rows only for the exact current private-catalog query revision. */
  completeSavedSearch(pickerId: number, revision: number, rows: readonly SidebarSavedRow[]): boolean {
    if (this.savedPickerId !== pickerId || this.savedQueryRevision !== revision
      || this.formKind !== "saved" || this.pendingSavedList !== undefined
      || this.savedHost.kind !== "local") return false;
    const accepted = sanitizeSavedRows(rows);
    this.displayedSavedRows = undefined;
    this.savedRows = accepted;
    if (this.savedSelectedIndex >= this.savedRows.length) this.savedSelectedIndex = Math.max(0, this.savedRows.length - 1);
    this.onInvalidate?.();
    return true;
  }

  /** Shows a bounded, truthful unavailable notice for a failed listing. */
  failSavedList(requestId: number, message: string): void {
    if (this.pendingSavedList?.requestId !== requestId) return; // stale: ignore
    this.pendingSavedList = undefined;
    this.savedError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    this.displayedSavedRows = undefined;
  }

  /**
   * Completes a deliberate saved-open. A successful explicit Saved submission
   * activates the restored child as the Main input owner without a second
   * host-row Enter (the pane stays visible exactly as it was); the new row is
   * highlighted only while the request still owns the open pane. Late
   * completions never steal ownership or visibility.
   */
  completeSavedOpen(requestId: number, id: string): void {
    if (this.pendingSavedOpen?.requestId !== requestId) return; // stale: ignore
    this.pendingSavedOpen = undefined;
    if (this._focus === "form" && this.formKind === "saved") {
      this.savedError = undefined;
      if (this.savedPickerId !== undefined) this.emit({ type: "saved-dismiss", pickerId: this.savedPickerId });
      this.clearSavedPickerState();
      this.displayedSavedRows = undefined;
      this.disposeFormField();
      this.formKind = undefined;
      this.acceptCompletedRow(id);
      this._focus = "main";
      this.emit({ type: "select", id });
    }
  }

  /** Shows a bounded refusal/failure notice while the picker still owns the pane. */
  failSavedOpen(requestId: number, message: string): void {
    if (this.pendingSavedOpen?.requestId !== requestId) return; // stale: ignore
    this.pendingSavedOpen = undefined;
    if (this._focus === "form" && this.formKind === "saved") {
      this.savedError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    }
  }

  private clearSavedPickerState(): void {
    this.disposeSavedQueryInput();
    this.savedPickerId = undefined;
    this.savedQueryRevision = 0;
    this.savedQueryNotice = undefined;
    this.savedRows = [];
    this.savedIssueCount = 0;
    this.savedSelectedIndex = 0;
    this.savedListTop = 0;
    this.pendingSavedDeleteCheck = undefined;
    this.savedDeleteTarget = undefined;
    this.savedDeleteOperation = undefined;
    this.invalidateSavedDeleteConfirmationDisplay();
    this.confirmPurpose = "quit";
    // Remote picker state never outlives its pane. This releases UI ownership
    // only: accepted owner work is never cancelled, stopped, or replayed.
    this.resetRemoteSavedPicker();
  }

  private disposeSavedQueryInput(): void {
    const input = this.savedQueryInput;
    this.savedQueryInput = undefined;
    this.savedQueryDisplay = undefined;
    try { input?.dispose(); } catch { /* private query text is discarded even if UI cleanup fails */ }
  }

  // --- Saved picker Host line: Local by default, one host-owned selection. ---

  /**
   * The Host choices the Saved picker can name: Local first, then every
   * destination the attached DTO reports connected AND describes with the
   * optional Saved facts, with its exact observed owner run (an empty roster
   * still reports one) and the OWNER's descriptive Saved support and delete
   * exposure. A connected legacy owner described as unsupported stays an honest
   * unsupported choice; a destination whose DTO carries no Saved description at
   * all (an older coordinator) is not offered, so a Main without the Saved
   * provider exposes no remote Saved choice. A destination the operator already
   * chose stays listed after it disconnects or vanishes, so nothing silently
   * falls back to Local or retargets another host. This viewer's own network
   * settings are never consulted.
   */
  private savedHostOptions(): SavedHostOption[] {
    const options: SavedHostOption[] = [{
      kind: "local", hostId: "", label: NEW_FORM_LOCAL_HOST_LABEL, hostRunId: null,
      connected: true, supported: true, deleteExposed: null,
    }];
    const chosen = this.savedHost;
    const chosenHostId = chosen.kind === "remote" ? chosen.hostId : undefined;
    let chosenListed = false;
    for (const host of this.peerUiSnapshot?.hosts ?? []) {
      const chosenHere = chosenHostId !== undefined && host.id === chosenHostId;
      if (!chosenHere && (host.state !== "connected" || host.saved === undefined)) continue;
      if (chosenHere) chosenListed = true;
      const hostRunId = peerHostRosterRunId(host);
      const supported = host.saved?.supported === true;
      const overlay = this.remoteSavedPolicyOverlay;
      const exposure = chosenHere && overlay !== undefined && overlay.hostId === host.id
        && hostRunId !== null && overlay.hostRunId === hostRunId
        ? overlay.deleteExposed
        : host.saved?.deleteExposed ?? null;
      options.push({
        kind: "remote",
        hostId: host.id,
        label: sanitizeBounded(host.label, PEER_LABEL_MAX_CODEPOINTS),
        hostRunId,
        connected: host.state === "connected",
        supported,
        // An unsupported destination exposes nothing, whatever else it reports.
        deleteExposed: supported ? exposure : null,
      });
    }
    if (chosen.kind === "remote" && !chosenListed) {
      options.push({
        kind: "remote", hostId: chosen.hostId, label: chosen.label, hostRunId: null,
        connected: false, supported: false, deleteExposed: null,
      });
    }
    return options;
  }

  /** Stable identity of the Saved Host line's current choice. */
  private savedHostKey(): string {
    return newFormHostOptionKey(this.savedHost.kind === "local"
      ? { kind: "local", hostId: "" }
      : { kind: "remote", hostId: this.savedHost.hostId });
  }

  /** The drawn identity of the Saved option list plus its current choice. */
  private savedHostOptionsKey(): string {
    return JSON.stringify([
      this.savedHostOptions().map((option) => [
        newFormHostOptionKey(option), option.label, option.hostRunId, option.connected,
        option.supported, option.deleteExposed,
      ]),
      this.savedHostKey(),
    ]);
  }

  /** The current Saved choice as the fresh option list describes it. */
  private currentSavedHostOption(): SavedHostOption | undefined {
    const key = this.savedHostKey();
    return this.savedHostOptions().find((option) => newFormHostOptionKey(option) === key);
  }

  /**
   * The Host line exists only while a peer snapshot is attached AND at least one
   * connected destination is described as Saved-capable (or a remote choice is
   * already made); otherwise the picker is exactly the existing Local picker,
   * row for row, key for key.
   */
  private savedHostLineShown(): boolean {
    if (this.peerUiSnapshot === undefined || this.formKind !== "saved") return false;
    return this.savedHost.kind === "remote"
      || this.savedHostOptions().some((option) => option.kind === "remote" && option.supported);
  }

  /** True only for a connected, Saved-capable destination with an observed owner run. */
  private remoteSavedHostUsable(
    option: SavedHostOption | undefined,
  ): option is SavedHostOption & { readonly kind: "remote"; readonly hostRunId: string } {
    return option !== undefined && option.kind === "remote" && option.connected && option.supported
      && typeof option.hostRunId === "string" && option.hostRunId.length > 0;
  }

  /** Fixed body text for a remote choice that cannot be asked anything. */
  private remoteSavedUnusableText(option: SavedHostOption | undefined): string | undefined {
    if (option === undefined || option.kind !== "remote" || !option.connected) return REMOTE_SAVED_DISCONNECTED_NOTICE;
    if (!option.supported) return REMOTE_SAVED_UNSUPPORTED_NOTICE;
    if (option.hostRunId === null || option.hostRunId.length === 0) return REMOTE_SAVED_NO_RUN_NOTICE;
    return undefined;
  }

  /** A remote Saved picker currently owns the pane (its list or its delete dialog). */
  private remoteSavedPickerOpen(): boolean {
    return this.savedPickerId !== undefined && this.savedHost.kind === "remote" && this.remoteSaved !== undefined
      && (this.formKind === "saved" || this.confirmPurpose === "saved-delete");
  }

  /** Cycle the one Saved Host selection; never a connect, retry, or retarget. */
  private cycleSavedHost(direction: 1 | -1): void {
    if (this.formKind !== "saved") return;
    const options = this.savedHostOptions();
    if (options.length < 2) return;
    const key = this.savedHostKey();
    const index = options.findIndex((option) => newFormHostOptionKey(option) === key);
    const next = index < 0
      ? options[0]
      : options[((index + direction) % options.length + options.length) % options.length];
    if (next !== undefined) this.selectSavedHost(next);
  }

  /**
   * One ACTUAL Saved Host change. Selecting the same choice is a no-op. A
   * different choice retires the previous picker identity through its own
   * existing route (Local: `saved-dismiss` and any pending listing's
   * `saved-cancel`; remote: `saved-remote-dismiss`), clears the query and every
   * result, re-mints the picker identity, and lists the new choice: Local through
   * the unchanged `saved-list`, a remote owner through one `saved-remote-list`
   * when it can be asked at all. No per-host query history is kept.
   */
  private selectSavedHost(option: SavedHostOption): void {
    const previousPicker = this.savedPickerId;
    if (this.formKind !== "saved" || this._focus !== "form" || previousPicker === undefined) return;
    if (newFormHostOptionKey(option) === this.savedHostKey()) return;
    if (this.savedHost.kind === "local") {
      this.emit({ type: "saved-dismiss", pickerId: previousPicker });
      if (this.pendingSavedList !== undefined) {
        this.emit({ type: "saved-cancel", requestId: this.pendingSavedList.requestId });
        this.pendingSavedList = undefined;
      }
    } else {
      this.emit({ type: "saved-remote-dismiss", pickerId: previousPicker, hostId: this.savedHost.hostId });
    }
    const hostFocused = this.savedHostFocused;
    this.resetRemoteSavedPicker();
    this.savedHostFocused = hostFocused;
    this.savedRows = [];
    this.savedIssueCount = 0;
    this.savedError = undefined;
    this.savedSelectedIndex = 0;
    this.savedListTop = 0;
    // A changed Host retires every pending UI ownership of the old choice; the
    // backend work itself is never cancelled by this.
    this.pendingSavedOpen = undefined;
    this.pendingSavedDeleteCheck = undefined;
    this.savedDeleteTarget = undefined;
    this.savedDeleteOperation = undefined;
    this.invalidateSavedDeleteConfirmationDisplay();
    this.displayedSavedRows = undefined;
    this.openSavedQueryInput();
    const pickerId = this.nextRequestId++;
    this.savedPickerId = pickerId;
    this.savedQueryRevision = 0;
    if (option.kind === "local") {
      this.pendingSavedList = { requestId: pickerId };
      this.emit({ type: "saved-list", requestId: pickerId });
    } else {
      this.savedHost = { kind: "remote", hostId: option.hostId, label: option.label };
      this.remoteSaved = {
        catalog: undefined,
        result: undefined,
        windows: [],
        resultRead: undefined,
        windowReads: [],
      };
      this.requestRemoteSavedResult(true);
    }
    this.onInvalidate?.();
  }

  /**
   * One key while the Saved picker's Host line is reachable. Shift+Tab focuses
   * it; while it owns focus, Up/Left and Down/Right cycle the choice, Tab,
   * Shift+Tab, or one fresh Escape return to the query, and every other key is
   * consumed so it can never edit the query underneath. Mirrors the New form.
   */
  private handleSavedHostKey(data: string): boolean {
    if (this.formKind !== "saved" || !this.savedHostLineShown()) {
      this.savedHostFocused = false;
      return false;
    }
    if (!this.savedHostFocused) {
      if (!matchesShiftTab(data)) return false;
      if (!isKeyRelease(data) && !isKeyRepeat(data)) {
        this.savedHostFocused = true;
        this.onInvalidate?.();
      }
      return true;
    }
    if (matchesKey(data, "tab") || matchesShiftTab(data)) {
      if (!isKeyRelease(data) && !isKeyRepeat(data)) {
        this.savedHostFocused = false;
        this.onInvalidate?.();
      }
      return true;
    }
    if (isKeyRelease(data) || isKeyRepeat(data)) return true;
    if (matchesKey(data, "escape")) {
      // Leaving the control is the picker's own back gesture: no dismissal, and
      // the still-held Escape keeps its fence. The Escape was consumed as a key,
      // so it is not left behind as a possible paste-opener prefix either.
      this.formEscapeClaimed = true;
      this.formPasteCarry = "";
      this.savedHostFocused = false;
      this.onInvalidate?.();
      return true;
    }
    if (matchesKey(data, "up") || matchesKey(data, "left")) this.cycleSavedHost(-1);
    else if (matchesKey(data, "down") || matchesKey(data, "right")) this.cycleSavedHost(1);
    return true;
  }

  /** Activates only the Saved Host line the captured render actually drew. */
  private activateSavedHostAtFrom(
    shown: DisplayedFormHostRow,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (!this._visible || this._focus !== "form" || this.formKind !== "saved") return false;
    if (!validHitGeometry(column, row, cols, rows)) return false;
    if (shown.cols !== cols || shown.rows !== rows || shown.row !== row) return false;
    if (this.savedPickerId !== shown.formGeneration) return false;
    if (!this.savedHostLineShown() || shown.optionKey !== this.savedHostOptionsKey()) return false;
    if (column >= shown.valueStart && column < shown.valueEnd) {
      this.cycleSavedHost(1);
      return true;
    }
    this.savedHostFocused = true;
    this.onInvalidate?.();
    return true;
  }

  // --- Remote Saved windows: bounded reads over ONE owner result. ---

  /** One cached owner row at an absolute result index, or undefined (loading). */
  private remoteSavedRowAt(index: number): RemoteSavedRow | undefined {
    const state = this.remoteSaved;
    if (state === undefined) return undefined;
    for (const window of state.windows) {
      const relative = index - window.offset;
      if (relative >= 0 && relative < window.rows.length) return window.rows[relative];
    }
    return undefined;
  }

  /** Window request size: the drawn list height within the lane's existing bounds. */
  private remoteSavedWindowCount(): number {
    return Math.min(REMOTE_SAVED_MAX_WINDOW_ROWS, Math.max(REMOTE_SAVED_PAGE_ROWS, this.savedLastListRows));
  }

  /**
   * Ask the owner for a new result for the current query: `saved-remote-search`
   * inside the bound catalog of the same run, otherwise (or when `forceList`) a
   * fresh `saved-remote-list`. The previous result, its windows, and every
   * outstanding read are retired first; the newest intent is the first
   * submission of THAT query, never a retry. Nothing is asked of a destination
   * that is disconnected, unsupported, or has no observed run.
   */
  private requestRemoteSavedResult(forceList: boolean): void {
    const state = this.remoteSaved;
    const pickerId = this.savedPickerId;
    if (state === undefined || pickerId === undefined) return;
    this.retireSavedViewAuthority();
    state.result = undefined;
    state.windows = [];
    state.windowReads = [];
    state.resultRead = undefined;
    this.displayedSavedRows = undefined;
    const option = this.currentSavedHostOption();
    if (!this.remoteSavedHostUsable(option)) return;
    const hostRunId = option.hostRunId;
    const catalog = !forceList && state.catalog !== undefined && state.catalog.hostRunId === hostRunId
      ? state.catalog
      : undefined;
    if (catalog === undefined) state.catalog = undefined;
    const requestId = this.nextRequestId++;
    const count = this.remoteSavedWindowCount();
    const query = this.savedQuery;
    const revision = this.savedQueryRevision;
    state.resultRead = Object.freeze({
      requestId,
      kind: catalog === undefined ? "list" as const : "search" as const,
      revision,
      hostRunId,
      catalogId: catalog?.catalogId,
      resultId: undefined,
      offset: 0,
      count,
    });
    if (catalog === undefined) {
      this.emit({
        type: "saved-remote-list", pickerId, requestId, revision,
        hostId: option.hostId, hostRunId, query, offset: 0, count,
      });
    } else {
      this.emit({
        type: "saved-remote-search", pickerId, requestId, revision,
        hostId: option.hostId, hostRunId, catalogId: catalog.catalogId, query, offset: 0, count,
      });
    }
  }

  /**
   * Make the selected row (first) and the drawn rows reachable through at most
   * one new bounded window read. The window is aligned to the request size; if
   * that aligned start is already cached (an earlier honest prefix was shorter),
   * the read starts AT the wanted index, so a short prefix can never repeat the
   * same window forever. Drawn-row reads never evict retained windows and never
   * stack, so the follow-up chain is bounded; the selection is always reachable.
   */
  private requestRemoteSavedCoverage(): void {
    const state = this.remoteSaved;
    const pickerId = this.savedPickerId;
    const result = state?.result;
    const catalog = state?.catalog;
    if (state === undefined || pickerId === undefined || result === undefined || catalog === undefined
      || state.resultRead !== undefined || result.total === 0) return;
    const option = this.currentSavedHostOption();
    if (!this.remoteSavedHostUsable(option) || option.hostRunId !== catalog.hostRunId) return;
    const selected = Math.min(this.savedSelectedIndex, result.total - 1);
    let target: number | undefined;
    if (this.remoteSavedRowAt(selected) === undefined) {
      target = selected;
    } else if (state.windowReads.length === 0
      && (state.windows.length < REMOTE_SAVED_MAX_WINDOWS
        || state.windows.some((window) => !this.remoteSavedWindowDrawn(window)))) {
      // Drawn-row follow-ups may only displace an OFF-screen window, so the
      // chain ends once every retained window is on screen: it is bounded.
      const { first, end } = this.remoteSavedVisibleRange();
      for (let index = first; index < end; index += 1) {
        if (this.remoteSavedRowAt(index) === undefined) {
          target = index;
          break;
        }
      }
    }
    if (target === undefined) return;
    const count = this.remoteSavedWindowCount();
    const aligned = Math.floor(target / count) * count;
    const offset = this.remoteSavedRowAt(aligned) === undefined ? aligned : target;
    if (state.windowReads.some((read) => read.offset === offset)) return;
    const requestId = this.nextRequestId++;
    const revision = this.savedQueryRevision;
    state.windowReads.push(Object.freeze({
      requestId,
      kind: "window" as const,
      revision,
      hostRunId: catalog.hostRunId,
      catalogId: catalog.catalogId,
      resultId: result.resultId,
      offset,
      count,
    }));
    while (state.windowReads.length > REMOTE_SAVED_MAX_WINDOWS) state.windowReads.shift();
    this.emit({
      type: "saved-remote-window", pickerId, requestId, revision,
      hostId: option.hostId, hostRunId: catalog.hostRunId,
      catalogId: catalog.catalogId, resultId: result.resultId, offset, count,
    });
  }

  /**
   * The list rows the next render will draw: the last drawn height from the
   * scroll top `savedScrollWindow` will choose, which always contains the
   * selection (so a selection that moved since the last render is never treated
   * as off screen). Pure; it moves nothing.
   */
  private remoteSavedVisibleRange(): { readonly first: number; readonly end: number } {
    const total = this.remoteSaved?.result?.total ?? 0;
    const listRows = Math.max(1, this.savedLastListRows);
    let top = Math.min(Math.max(this.savedListTop, 0), Math.max(0, total - 1));
    const selected = this.savedSelectedIndex;
    if (selected < top) top = selected;
    else if (selected >= top + listRows) top = selected - listRows + 1;
    return { first: top, end: Math.min(total, top + listRows) };
  }

  /** True when a retained window intersects the rows the next render draws. */
  private remoteSavedWindowDrawn(window: RemoteSavedWindow): boolean {
    const { first, end } = this.remoteSavedVisibleRange();
    return window.offset < end && window.offset + window.rows.length > first;
  }

  /**
   * Retain the newest window plus at most two others: windows on screen first,
   * then those nearest the selection. A window at the same offset, or one the
   * newest window fully covers, is dropped. No full-catalog allocation is ever
   * made from the owner's total.
   */
  private addRemoteSavedWindow(state: RemoteSavedState, window: RemoteSavedWindow): void {
    const selected = this.savedSelectedIndex;
    const windowEnd = window.offset + window.rows.length;
    const distance = (candidate: RemoteSavedWindow): number => {
      const last = candidate.offset + candidate.rows.length - 1;
      if (selected < candidate.offset) return candidate.offset - selected;
      if (selected > last) return selected - last;
      return 0;
    };
    const rank = (candidate: RemoteSavedWindow): number => (this.remoteSavedWindowDrawn(candidate) ? 0 : 1);
    const selectedBefore = this.remoteSavedRowAt(selected)?.entryId;
    const others = state.windows
      .filter((candidate) => candidate.offset !== window.offset
        && !(candidate.offset >= window.offset && candidate.offset + candidate.rows.length <= windowEnd))
      .sort((left, right) => rank(left) - rank(right) || distance(left) - distance(right));
    state.windows = [window, ...others.slice(0, REMOTE_SAVED_MAX_WINDOWS - 1)];
    // Merely re-received data is never a grant: losing the selected cached row
    // retires the view for good, and a drawn frame whose rows were evicted is
    // dropped instead of becoming current again when they are refetched.
    if (selectedBefore !== undefined && this.remoteSavedRowAt(selected)?.entryId !== selectedBefore) {
      this.retireSavedViewAuthority();
    }
    const candidate = this.savedPickerCandidate;
    if (candidate !== undefined && !candidate.presentation.drawn.every((drawn) =>
      this.remoteSavedRowAt(drawn.index)?.entryId === drawn.entryId)) {
      this.invalidateSavedPickerPresentation();
    }
  }

  /** Forget one answered (or failed) read so it is never re-awaited. */
  private retireRemoteSavedRead(state: RemoteSavedState, intent: RemoteSavedReadIntent): void {
    if (state.resultRead === intent) {
      state.resultRead = undefined;
      return;
    }
    state.windowReads = state.windowReads.filter((candidate) => candidate !== intent);
  }

  /**
   * True while a captured remote picker frame still describes the current pane:
   * it is the newest candidate, the pane is the visible Saved picker, and the
   * view epoch, picker, query revision, destination, run, live delete exposure,
   * catalog, result, total, selection, and every drawn row's cached owner entry
   * are unchanged. Any new Host, query, window replacement, eviction, selection
   * change (even one later reversed), dismissal, or resize fails it for good.
   */
  private remoteSavedCandidateCurrent(candidate: SavedPickerCandidate): boolean {
    if (candidate !== this.savedPickerCandidate) return false;
    if (!this._visible || this._focus !== "form" || this.formKind !== "saved") return false;
    const state = this.remoteSaved;
    const presentation = candidate.presentation;
    if (state === undefined || this.savedHost.kind !== "remote"
      || presentation.viewEpoch !== this.savedViewEpoch
      || presentation.pickerId !== this.savedPickerId
      || presentation.revision !== this.savedQueryRevision
      || presentation.hostId !== this.savedHost.hostId) return false;
    const option = this.currentSavedHostOption();
    if (!this.remoteSavedHostUsable(option) || option.hostRunId !== presentation.hostRunId
      || (option.deleteExposed === true) !== presentation.deleteExposed) return false;
    if (state.resultRead !== undefined || state.catalog === undefined || state.result === undefined
      || state.catalog.hostRunId !== presentation.hostRunId
      || state.catalog.catalogId !== presentation.catalogId
      || state.result.resultId !== presentation.resultId
      || state.result.total !== presentation.total) return false;
    if (presentation.selectedIndex !== this.savedSelectedIndex) return false;
    return presentation.drawn.every((drawn) => this.remoteSavedRowAt(drawn.index)?.entryId === drawn.entryId);
  }

  /**
   * Freeze one remote entry operation from the ACTUAL-WRITTEN current picker
   * frame: the selected row (keyboard) or another row that frame drew (a press).
   * A loading placeholder is never actionable (silently, like an undrawn local
   * row); an unwritten, superseded, or changed frame refuses with a fixed notice
   * and sends nothing. File path and caption are display only: the operation
   * names opaque owner handles and the current view epoch exclusively.
   */
  private writtenRemoteSavedOperation(index: number): RemoteSavedOperation | undefined {
    const cached = this.remoteSavedRowAt(index);
    if (cached === undefined) return undefined;
    const candidate = this.savedPickerCandidate;
    if (candidate === undefined || !candidate.written || !this.remoteSavedCandidateCurrent(candidate)) {
      this.savedError = REMOTE_SAVED_UNWRITTEN_NOTICE;
      this.onInvalidate?.();
      return undefined;
    }
    const presentation = candidate.presentation;
    const drawn = presentation.drawn.find((row) => row.index === index);
    if (drawn === undefined || drawn.entryId !== cached.entryId) return undefined;
    const option = this.currentSavedHostOption();
    return Object.freeze({
      pickerId: presentation.pickerId,
      requestId: this.nextRequestId++,
      revision: presentation.revision,
      hostId: presentation.hostId,
      hostRunId: presentation.hostRunId,
      catalogId: presentation.catalogId,
      resultId: presentation.resultId,
      entryId: cached.entryId,
      index,
      selectedIndex: this.savedSelectedIndex,
      viewEpoch: this.savedViewEpoch,
      renderToken: presentation.renderToken,
      row: cached.row,
      hostLabel: option?.label ?? "",
    });
  }

  /**
   * True while a frozen remote operation still owns the picker: the same view
   * epoch (so no selection, query, result, Host, run, or eviction change has
   * happened since, even one later reversed), picker, query revision,
   * destination, usable run, catalog, result, selection, and the same cached
   * owner entry at its index.
   */
  private remoteSavedOperationOwned(operation: RemoteSavedOperation): boolean {
    const state = this.remoteSaved;
    if (operation.viewEpoch !== this.savedViewEpoch) return false;
    if (state === undefined || this.savedHost.kind !== "remote"
      || this.savedHost.hostId !== operation.hostId) return false;
    if (this.savedPickerId !== operation.pickerId || this.savedQueryRevision !== operation.revision) return false;
    if (state.catalog === undefined || state.result === undefined
      || state.catalog.hostRunId !== operation.hostRunId || state.catalog.catalogId !== operation.catalogId
      || state.result.resultId !== operation.resultId) return false;
    const option = this.currentSavedHostOption();
    if (!this.remoteSavedHostUsable(option) || option.hostRunId !== operation.hostRunId) return false;
    if (this.savedSelectedIndex !== operation.selectedIndex) return false;
    return this.remoteSavedRowAt(operation.index)?.entryId === operation.entryId;
  }

  /**
   * Deliberately resume one remote row (Enter on the written selection, or a
   * press on a written drawn row). Emits exactly one `saved-remote-resume`
   * intent; the OWNER performs its native resume. Nothing local is opened.
   */
  private activateRemoteSavedRow(index: number): void {
    const state = this.remoteSaved;
    if (state === undefined || state.resultRead !== undefined
      || this.pendingRemoteSavedDeleteCheck !== undefined) return;
    if (this.pendingRemoteSavedResume !== undefined) {
      this.savedError = "A saved conversation is already starting";
      this.onInvalidate?.();
      return;
    }
    const operation = this.writtenRemoteSavedOperation(index);
    if (operation === undefined) return;
    this.pendingRemoteSavedResume = operation;
    this.savedError = undefined;
    // Same held-key fence as a local open: the confirm key's repeat/release
    // never reaches a later focused pane.
    const confirmMatcher = this.savedActionMatcher("tui.select.confirm");
    this.formSubmitClaim = confirmMatcher;
    this.claimSavedAction(confirmMatcher);
    this.emit({
      type: "saved-remote-resume",
      pickerId: operation.pickerId,
      requestId: operation.requestId,
      revision: operation.revision,
      hostId: operation.hostId,
      hostRunId: operation.hostRunId,
      catalogId: operation.catalogId,
      resultId: operation.resultId,
      entryId: operation.entryId,
      renderToken: operation.renderToken,
    });
  }

  /**
   * Remote delete key: refused with a fixed notice unless the OWNER currently
   * exposes remote delete; otherwise one owner prepare for the written selected
   * row. A prepare is never a confirmation.
   */
  private beginRemoteSavedDeleteCheck(action: "app.session.delete" | "app.session.deleteNoninvasive"): void {
    const state = this.remoteSaved;
    if (state === undefined || state.resultRead !== undefined || this.pendingRemoteSavedResume !== undefined
      || this.pendingRemoteSavedDeleteCheck !== undefined || this.remoteSavedDeleteTarget !== undefined) return;
    if (this.currentSavedHostOption()?.deleteExposed !== true) {
      this.claimSavedAction(this.savedActionMatcher(action));
      this.savedError = REMOTE_SAVED_DELETE_OFF_NOTICE;
      this.onInvalidate?.();
      return;
    }
    const operation = this.writtenRemoteSavedOperation(this.savedSelectedIndex);
    if (operation === undefined) return;
    this.pendingRemoteSavedDeleteCheck = operation;
    this.displayedSavedRows = undefined;
    this.savedError = undefined;
    this.claimSavedAction(this.savedActionMatcher(action));
    this.emit({
      type: "saved-remote-delete-prepare",
      pickerId: operation.pickerId,
      requestId: operation.requestId,
      revision: operation.revision,
      hostId: operation.hostId,
      hostRunId: operation.hostRunId,
      catalogId: operation.catalogId,
      resultId: operation.resultId,
      entryId: operation.entryId,
      renderToken: operation.renderToken,
    });
  }

  /**
   * The written remote delete confirmation: the same keys and the same written
   * warning fence as the local dialog. Pasted bodies never reach here (routed as
   * opaque by `handleConfirmInput`). An actual confirmation attempt while the
   * current owner exposure is Off, or whose run/result changed, closes with a
   * fixed notice; an emitted delete is never sent twice.
   */
  private handleRemoteSavedDeleteConfirmInput(data: string): void {
    if (this.savedMatches(data, "tui.select.cancel")) {
      this.claimSavedAction(this.savedActionMatcher("tui.select.cancel"));
      if (matchesKey(data, "escape")) this.formEscapeClaimed = true;
      this.cancelSavedDeleteConfirmation();
      return;
    }
    if (!this.savedDeleteConfirmationDisplayed || !this.savedMatches(data, "tui.select.confirm")) return;
    const target = this.remoteSavedDeleteTarget;
    if (target === undefined || this.remoteSavedDeleteOperation !== undefined
      || this.savedPickerId !== target.pickerId) return;
    const exposed = this.currentSavedHostOption()?.deleteExposed === true;
    if (!exposed || !this.remoteSavedOperationOwned(target)) {
      this.cancelSavedDeleteConfirmation();
      this.savedError = exposed ? REMOTE_SAVED_HOST_CHANGED_NOTICE : REMOTE_SAVED_DELETE_OFF_NOTICE;
      return;
    }
    const renderToken = this.savedDeleteConfirmationRenderToken;
    if (renderToken === undefined) return;
    const operation: RemoteSavedOperation = Object.freeze({
      ...target,
      requestId: this.nextRequestId++,
      renderToken,
    });
    this.remoteSavedDeleteOperation = operation;
    this.claimSavedAction(this.savedActionMatcher("tui.select.confirm"));
    this.emit({
      type: "saved-remote-delete",
      pickerId: operation.pickerId,
      requestId: operation.requestId,
      revision: operation.revision,
      hostId: operation.hostId,
      hostRunId: operation.hostRunId,
      catalogId: operation.catalogId,
      resultId: operation.resultId,
      entryId: operation.entryId,
      renderToken: operation.renderToken,
    });
  }

  /**
   * Apply a destination change to an open remote picker. A disconnected,
   * unsupported, or re-run destination retires every fact bound to the old run
   * (catalog, result, windows, reads, drawn frame, unsubmitted prepare or
   * confirmation) and says so; nothing is relisted, retried, reconnected, or
   * retargeted. The OWNER's live delete exposure only controls current hints
   * and send preflight; a transient policy change retires no semantic target.
   */
  private reconcileSavedPickerHost(): void {
    if (this.savedPickerId === undefined) return;
    if (this.formKind !== "saved" && this.confirmPurpose !== "saved-delete") return;
    if (this.savedHostFocused && !this.savedHostLineShown()) this.savedHostFocused = false;
    const state = this.remoteSaved;
    if (state === undefined || this.savedHost.kind !== "remote") return;
    const option = this.currentSavedHostOption();
    const usable = this.remoteSavedHostUsable(option);
    const boundRun = state.catalog?.hostRunId ?? state.resultRead?.hostRunId;
    if (boundRun !== undefined && (!usable || option?.hostRunId !== boundRun)) {
      // A run returning to an earlier value later can never revive anything.
      this.retireSavedViewAuthority();
      state.catalog = undefined;
      state.result = undefined;
      state.windows = [];
      state.resultRead = undefined;
      state.windowReads = [];
      this.displayedSavedRows = undefined;
      this.pendingRemoteSavedDeleteCheck = undefined;
      if (this.remoteSavedDeleteTarget !== undefined && this.remoteSavedDeleteOperation === undefined) {
        this.cancelSavedDeleteConfirmation();
      }
      this.remoteSavedNotice = REMOTE_SAVED_HOST_CHANGED_NOTICE;
      return;
    }
  }

  private openNewForm(): void {
    this.forgetDisplayedRoster(); // narrow layouts overlay the roster
    this.disposeFormField();
    this.formKind = "new";
    this.editTarget = undefined;
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.formError = undefined;
    // Every New form opens on the LOCAL host. The entered path is retained
    // whichever host it was last shown under, exactly like an in-form change.
    this.newFormHost = { kind: "local" };
    this.formHostFocused = false;
    // And every New form opens on the Pi provider, whatever the previous form
    // offered or selected. A native choice is never a remembered default.
    this.newFormProvider = NEW_FORM_PI_PROVIDER;
    this.newFormProviderNotice = undefined;
    this.newFormProviderReselected = false;
    this.formProviderFocused = false;
    this.formCreateFocused = false;
    this.formCreateSuppressed = false;
    // A fresh form is assumed to fit its Provider line until one of its own
    // renders says otherwise, so a keystroke batch delivered before that first
    // render never meets a stale suppression from an earlier, differently sized
    // form.
    this.formProviderRowSuppressed = false;
    this.formModeFocused = false;
    this.formModeRowSuppressed = false;
    this.formModeDisplay = undefined;
    // The Git clone choice is likewise OFF at every opening (#857): its
    // selector, its two field rows, and their drafts are never remembered.
    this.resetNewFormWorkspaceMode();
    this._focus = "form";
    this.createFormField(this.workspaceDraft);
    this.requestNewFormNativeRefresh();
  }

  /**
   * Start one fresh native observation for the open New form's CURRENT Host
   * choice (fresh mode only). Any earlier observation is forgotten first, so no
   * native choice is offered until THIS request settles; Pi and the workspace
   * field, its focus, and its draft are untouched.
   */
  private requestNewFormNativeRefresh(): void {
    if (!this.freshNativeTargets || this.formKind !== "new") return;
    if (this.newFormHost.kind === "local") this.nativeCliTargets = Object.freeze([]);
    const refreshId = ++this.newFormNativeRefreshSequence;
    this.newFormNativeCheck = { refreshId, hostRunId: this.newFormPeerHost()?.roster.hostRunId ?? null, state: "pending" };
    const chosen = this.newFormHost;
    this.emit({
      type: "new-form-native-refresh",
      refreshId,
      ...(chosen.kind === "remote" ? { hostId: chosen.hostId } : {}),
    });
  }

  /**
   * Main's answer to one `new-form-native-refresh`. Accepted only for the exact
   * outstanding request of the still-open New form whose Host choice is unchanged;
   * a late answer for a closed form, another Host, or a superseded request changes
   * nothing. Accepting it never submits; it only reconciles the provider selection.
   */
  settleNewFormNativeRefresh(refreshId: number, result: SidebarNativeRefreshResult): boolean {
    const check = this.newFormNativeCheck;
    if (!this.freshNativeTargets || check?.state !== "pending" || check.refreshId !== refreshId
      || this.formKind !== "new") return false;
    const chosen = this.newFormHost;
    if (result?.kind === "local" && chosen.kind === "local") {
      this.nativeCliTargets = normalizeNativeCliTargets(result.targets);
      this.newFormNativeCheck = { ...check, state: "answered" };
    } else if (result?.kind === "remote" && chosen.kind === "remote"
      && result.hostRunId === (check.hostRunId ?? result.hostRunId)) {
      this.newFormNativeCheck = { ...check, hostRunId: result.hostRunId, state: "answered" };
    } else {
      this.newFormNativeCheck = { ...check, state: "failed" };
    }
    this.reconcileNewFormProvider();
    this.onInvalidate?.();
    return true;
  }

  // --- New form Host line: Local by default, one host-owned selection. ---

  /**
   * The Host choices this form can name: Local first, then every destination the
   * attached DTO reports as connected. A destination the operator already chose
   * is kept even after it disconnects or disappears from a complete observation,
   * so a later submit refuses truthfully instead of silently falling back to
   * Local, connecting, or retargeting another destination.
   */
  private newFormHostOptions(): NewFormHostOption[] {
    const options: NewFormHostOption[] = [{
      kind: "local", hostId: "", label: NEW_FORM_LOCAL_HOST_LABEL, hostRunId: null, connected: true,
    }];
    const chosen = this.newFormHost;
    const chosenHostId = chosen.kind === "remote" ? chosen.hostId : undefined;
    const chosenLabel = chosen.kind === "remote" ? chosen.label : "";
    let chosenListed = false;
    for (const host of this.peerUiSnapshot?.hosts ?? []) {
      const chosenHere = chosenHostId !== undefined && host.id === chosenHostId;
      if (!chosenHere && host.state !== "connected") continue;
      if (chosenHere) chosenListed = true;
      options.push({
        kind: "remote",
        hostId: host.id,
        label: sanitizeBounded(host.label, PEER_LABEL_MAX_CODEPOINTS),
        hostRunId: typeof host.roster.hostRunId === "string" && host.roster.hostRunId.length > 0
          ? host.roster.hostRunId
          : null,
        connected: host.state === "connected",
      });
    }
    if (chosenHostId !== undefined && !chosenListed) {
      // The chosen destination is no longer reported at all. Its saved handle and
      // the label the operator selected stay on screen; nothing is substituted.
      options.push({
        kind: "remote",
        hostId: chosenHostId,
        label: chosenLabel,
        hostRunId: null,
        connected: false,
      });
    }
    return options;
  }

  /** Stable identity of the Host line's current choice. */
  private newFormHostKey(): string {
    return newFormHostOptionKey(this.newFormHost.kind === "local"
      ? { kind: "local", hostId: "" }
      : { kind: "remote", hostId: this.newFormHost.hostId });
  }

  /** The drawn identity of the whole option list plus its current choice. */
  private newFormHostOptionsKey(): string {
    return JSON.stringify([
      this.newFormHostOptions().map((option) => [
        newFormHostOptionKey(option), option.label, option.hostRunId, option.connected,
      ]),
      this.newFormHostKey(),
    ]);
  }

  /** The current choice as the fresh option list describes it, if it is listed. */
  private currentNewFormHostOption(): NewFormHostOption | undefined {
    const key = this.newFormHostKey();
    return this.newFormHostOptions().find((option) => newFormHostOptionKey(option) === key);
  }

  /** The bounded display label of the current choice, exactly as it will be drawn. */
  private currentNewFormHostLabel(): string {
    const option = this.currentNewFormHostOption();
    if (option !== undefined) return option.label;
    return this.newFormHost.kind === "remote" ? this.newFormHost.label : NEW_FORM_LOCAL_HOST_LABEL;
  }

  /** True while the form's target is a remote destination (plain owner entry). */
  private newFormHostIsRemote(): boolean {
    return this.newFormHost.kind === "remote";
  }

  /**
   * One ACTUAL Host choice change. Reselecting the very same destination is a
   * no-op. A different destination keeps everything the operator entered: the
   * path, the Workspace choice, and both Git drafts. Only the field kind follows
   * the Host (a remote path is plain owner text, never completed from here).
   */
  private selectNewFormHost(option: NewFormHostOption): void {
    if (this.formKind !== "new" || this.pendingCreate !== undefined) return;
    if (newFormHostOptionKey(option) === this.newFormHostKey()) return;
    const workspace = this.formField?.getValue() ?? this.workspaceDraft;
    this.newFormHost = option.kind === "local"
      ? { kind: "local" }
      : { kind: "remote", hostId: option.hostId, label: option.label };
    this.workspaceDraft = workspace;
    this.formError = undefined;
    this.newFormProviderNotice = undefined;
    this.createFormField(workspace);
    // Keep the operator's selection visible and clearable across host changes.
    if (this.newFormCreateWorkspace && !this.newFormCreateWorkspaceSupported()) {
      this.formError = createWorkspaceUnsupportedNotice(this.currentNewFormHostLabel());
    }
    if (this.newFormCloneWorkspace && !this.newFormCloneWorkspaceSupported()) {
      this.formError = cloneWorkspaceUnsupportedNotice(this.currentNewFormHostLabel());
    }
    this.requestNewFormNativeRefresh();
    this.reconcileNewFormProvider();
  }

  /**
   * The one provider-selection rule, applied whenever availability may have
   * changed: keep the selection while the chosen Host offers it, otherwise select
   * Pi if it is offered, otherwise require a selection. While what the Host offers
   * is not known the selection stays, and cannot be created. A run that has not
   * been checked is checked here once, exactly like a newly chosen Host.
   */
  private reconcileNewFormProvider(): void {
    const host = this.newFormPeerHost();
    const check = this.newFormNativeCheck;
    if (host?.state === "connected" && host.roster.state === "current" && check !== undefined
      && check.state !== "pending" && check.hostRunId !== (host.roster.hostRunId ?? null)) this.requestNewFormNativeRefresh();
    const offered = this.offeredNewFormProvider();
    if (offered === undefined && this.newFormProvider !== undefined && !this.newFormProvidersKnown()) return;
    const next = offered ?? (this.newFormPiOffered() ? NEW_FORM_PI_PROVIDER : undefined);
    const previous = this.newFormProvider;
    if (next === undefined && previous === undefined) return;
    if (this.formError === this.newFormProviderRefusal) this.formError = undefined;
    this.newFormProvider = next;
    if (offered !== undefined) return;
    // Keys already on their way were meant for the old selection: leave the
    // button, and create only from a form written after this change.
    this.newFormProviderReselected = true;
    this.invalidateFormPanePresentations();
    if (this.formCreateFocused) this.focusNewForm("workspace");
    this.newFormProviderNotice = (next === undefined ? "Choose a provider" : `Provider changed to ${next.label}`)
      + (previous === undefined ? "" : `: ${previous.label} was not available on ${this.currentNewFormHostLabel()}`);
  }

  /** Cycle the one Host selection; never a submit, connect, or retarget. */
  private cycleNewFormHost(direction: 1 | -1): void {
    if (this.formKind !== "new" || this.pendingCreate !== undefined) return;
    const options = this.newFormHostOptions();
    if (options.length < 2) return;
    const key = this.newFormHostKey();
    const index = options.findIndex((option) => newFormHostOptionKey(option) === key);
    const next = index < 0
      ? options[0]
      : options[((index + direction) % options.length + options.length) % options.length];
    if (next !== undefined) this.selectNewFormHost(next);
  }

  // --- New form Host list: every Host choice at once, searchable by label. ---

  /** Open the searchable Host list on the current choice; the draft is untouched. */
  private openFormHostPicker(): boolean {
    if (this.formKind !== "new" || this.pendingCreate !== undefined || this.formHostPicker !== undefined
      || this.formPasteActive) return false;
    this.focusNewForm("host");
    this.formHostPicker = {
      id: this.formHostPickerSequence++,
      ...this.createQueryInput(),
      highlighted: this.newFormHostKey(),
      listTop: 0,
      listRows: 1,
      suppressed: false,
    };
    this.onInvalidate?.();
    return true;
  }

  /** Close the list; the Host line it was opened from keeps the form's focus. */
  private closeFormHostPicker(): void {
    const picker = this.formHostPicker;
    this.formHostPicker = undefined;
    this.formHostPickerDisplay = undefined;
    if (picker === undefined) return;
    try { picker.input.dispose(); } catch { /* the query is discarded even if UI cleanup fails */ }
    this.onInvalidate?.();
  }

  /** The Host choices matching the query, in the Saved search's own grammar and order. */
  private formHostPickerOptions(picker: FormHostPicker): NewFormHostOption[] {
    return filterBySavedSearch(this.newFormHostOptions(), picker.input.getValue(), (option) => option.label);
  }

  private handleFormHostPickerKey(data: string): void {
    const picker = this.formHostPicker;
    if (picker === undefined || isKeyRelease(data)) return;
    const matches = (action: SidebarSavedPickerAction): boolean => {
      try { return picker.input.matches(data, action); } catch { return false; }
    };
    if (matches("tui.select.up")) return this.moveFormHostHighlight(-1, true);
    if (matches("tui.select.down")) return this.moveFormHostHighlight(1, true);
    if (matchesKey(data, "pageUp")) return this.moveFormHostHighlight(-picker.listRows, false);
    if (matchesKey(data, "pageDown")) return this.moveFormHostHighlight(picker.listRows, false);
    if (matches("tui.select.confirm")) {
      // The Enter that opened the list may still be held.
      if (!isKeyRepeat(data)) this.chooseFormHost(picker.highlighted);
      return;
    }
    if (matches("tui.select.cancel")) {
      if (isKeyRepeat(data)) return;
      if (matchesKey(data, "escape")) {
        // The held key stays fenced, and it is not a possible paste opener.
        this.formEscapeClaimed = true;
        this.formPasteCarry = "";
      }
      this.closeFormHostPicker();
      return;
    }
    if (matchesKey(data, "tab")) return;
    this.feedFormHostPicker(data);
  }

  /** Edit the query. A changed query highlights its best match, a cleared one the current host. */
  private feedFormHostPicker(data: string): void {
    const picker = this.formHostPicker;
    if (picker === undefined) return;
    const before = picker.input.getValue();
    try { picker.input.handleInput(data); } catch { return; }
    const query = picker.input.getValue();
    if (query !== before) {
      const best = this.formHostPickerOptions(picker)[0];
      picker.highlighted = query.trim().length === 0 ? this.newFormHostKey()
        : best === undefined ? "" : newFormHostOptionKey(best);
      picker.listTop = 0;
    }
    this.onInvalidate?.();
  }

  private moveFormHostHighlight(delta: number, wrap: boolean): void {
    const picker = this.formHostPicker;
    if (picker === undefined) return;
    const options = this.formHostPickerOptions(picker);
    if (options.length === 0) return;
    const last = options.length - 1;
    const index = options.findIndex((option) => newFormHostOptionKey(option) === picker.highlighted);
    let next = index < 0 ? (delta > 0 ? 0 : last) : index + delta;
    if (next < 0) next = wrap ? last : 0;
    else if (next > last) next = wrap ? 0 : last;
    picker.highlighted = newFormHostOptionKey(options[next]!);
    this.onInvalidate?.();
  }

  /**
   * Choose one listed host by its identity and return to the Host line. A host
   * that is no longer listed chooses nothing and leaves the list open. Choosing
   * only selects: the submission still re-proves the exact owner run.
   */
  private chooseFormHost(key: string): boolean {
    const picker = this.formHostPicker;
    if (picker === undefined || picker.suppressed) return false;
    const option = this.formHostPickerOptions(picker).find((candidate) => newFormHostOptionKey(candidate) === key);
    if (option === undefined) return false;
    this.closeFormHostPicker();
    this.selectNewFormHost(option);
    return true;
  }

  /** The open list, only while the captured render still describes its rows. */
  private drawnFormHostPicker(
    shown: DisplayedFormHostPicker | undefined, column: number, row: number, cols: number, rows: number,
  ): FormHostPicker | undefined {
    const picker = this.formHostPicker;
    return shown !== undefined && picker !== undefined && picker.id === shown.pickerId
      && this._visible && this._focus === "form" && !this.formPasteActive
      && validHitGeometry(column, row, cols, rows) && shown.cols === cols && shown.rows === rows
      && shown.optionKey === this.newFormHostOptionsKey() && shown.query === picker.input.getValue()
      ? picker : undefined;
  }

  /** A press on a drawn host chooses it; a press on the drawn query places its caret. */
  private activateFormHostPickerAtFrom(
    shown: DisplayedFormHostPicker | undefined, column: number, row: number, cols: number, rows: number,
  ): boolean {
    const picker = this.drawnFormHostPicker(shown, column, row, cols, rows);
    if (picker === undefined || shown === undefined) return false;
    const entry = shown.entries.find((candidate) => candidate.paneRow === row);
    if (entry !== undefined) return this.chooseFormHost(entry.key);
    if (row !== shown.region.top || shown.source === undefined
      || !this.placeQueryInputCaret(picker.input, shown.source, shown.region, column, row, cols, rows)) return false;
    this.onInvalidate?.();
    return true;
  }

  private scrollFormHostPickerFrom(
    shown: DisplayedFormHostPicker | undefined, column: number, row: number, cols: number, rows: number,
    direction: SidebarScrollDirection,
  ): boolean {
    const picker = this.drawnFormHostPicker(shown, column, row, cols, rows);
    if (picker === undefined || !shown?.entries.some((entry) => entry.paneRow === row)) return false;
    const before = picker.highlighted;
    this.moveFormHostHighlight(direction, false);
    return picker.highlighted !== before;
  }

  /** The Host list in the form's own pane: query, matching hosts, and keys. */
  private renderFormHostPicker(
    picker: FormHostPicker, cols: number, rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    // The form is not on screen, so none of it stays a pointer or submit target.
    this.forgetDrawnCreateForm();
    this.formHostPickerDisplay = undefined;
    const query = this.renderSavedQueryLine(cols, 1, picker.input);
    const options = this.formHostPickerOptions(picker);
    const index = options.findIndex((option) => newFormHostOptionKey(option) === picker.highlighted);
    const notices = [
      ...(options.length > 0 && index < 0 && picker.highlighted !== "" ? ["The highlighted host is no longer available"] : []),
      ...(picker.notice === undefined ? [] : [sanitizeBounded(picker.notice, ERROR_TEXT_MAX_CODEPOINTS)]),
    ];
    const hint = (action: SidebarSavedPickerAction, fallback: string): string =>
      this.savedKeyHint(action, fallback, picker.input);
    const actions = [
      `${hint("tui.select.confirm", "enter")} choose`,
      `${hint("tui.select.cancel", "esc")} back`,
    ];
    const footerLines = wrapHintLines(rows < 8 ? actions : [
      "type to search", `${hint("tui.select.up", "up")}/${hint("tui.select.down", "down")} select`, ...actions,
    ], cols, " · ");
    const noticeLines = notices.length === 0 ? [] : wrapHintLines(notices.map((notice) => `! ${notice}`), cols);
    const header = " Choose host ";
    const listRows = footerLines === undefined || noticeLines === undefined ? 0
      : rows - 2 - footerLines.length - noticeLines.length;
    if (footerLines === undefined || noticeLines === undefined || listRows < 1 || visibleWidth(header) > cols) {
      return this.renderFormPaneTooSmall(cols, rows);
    }
    picker.suppressed = false;
    picker.listRows = listRows;
    if (index >= 0) picker.listTop = Math.min(Math.max(picker.listTop, index - listRows + 1), index);
    picker.listTop = Math.max(0, Math.min(picker.listTop, options.length - listRows));
    const count = `${header}(${options.length === 0 ? 0 : index < 0 ? "-" : index + 1}/${options.length}) `;
    const lines = [wrapRow(visibleWidth(count) <= cols ? count : header, cols, this.paint("header")), query.line];
    const entries: { paneRow: number; key: string }[] = [];
    if (options.length === 0) lines.push(wrapRow(" No matching hosts", cols));
    const current = this.newFormHostKey();
    for (const option of options.slice(picker.listTop, picker.listTop + listRows)) {
      const key = newFormHostOptionKey(option);
      const highlighted = key === picker.highlighted;
      const state = !option.connected ? " (disconnected)" : key === current ? " (current)" : "";
      const room = cols - 2 - state.length;
      const text = room < 4 ? option.label
        : `${visibleWidth(option.label) > room ? truncateToWidth(option.label, room, "...") : option.label}${state}`;
      entries.push({ paneRow: lines.length, key });
      lines.push(wrapRow(`${highlighted ? "> " : "  "}${text}`, cols, highlighted ? this.paint("selected") : undefined));
    }
    lines.push(...blankLines(Math.max(0, 2 + listRows - lines.length)));
    for (const line of noticeLines) lines.push(wrapRow(line, cols));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.paint("hint")));
    this.formHostPickerDisplay = Object.freeze({
      pickerId: picker.id, cols, rows, optionKey: this.newFormHostOptionsKey(), query: picker.input.getValue(),
      entries: Object.freeze(entries),
      region: Object.freeze({ left: 0, top: 1, width: cols, rows: 1, firstRow: 0, height: 1 }),
      source: query.mouseSource,
    });
    return { lines, cursor: query.cursor };
  }

  // --- New form Provider line: Pi by default, one host-owned selection. ---

  /**
   * True only while this form actually draws a Provider line: a host that offers
   * no non-Pi choice for the CURRENTLY selected destination draws the exact
   * pre-native New form, so no native request can be made and every existing
   * gesture keeps its exact meaning. The offered set is always the CHOSEN host's:
   * this host's own targets for Local, and a current supported remote owner's
   * advertised targets for that destination — never a blend, and never this host's
   * own configured ids offered for someone else's machine.
   */
  private newFormProviderAvailable(): boolean {
    // No line means Pi, and that it can be created: anything else is always drawn.
    return this.formKind === "new"
      && (this.offeredNewFormProvider() === undefined || this.newFormNativeTargets().length > 0);
  }

  /**
   * The native targets the CURRENT Host choice can honestly offer.
   *
   * Local is the NEW-session list Main supplied for this host. A remote
   * destination contributes ONLY the NEW-session view of its own current
   * advertised catalog (#493: an older owner may still advertise named external
   * worker profiles, and none is ever a NEW choice here): a connected
   * destination whose coordinator reports `nativeCli.supported` AND whose roster
   * observation is CURRENT. A disconnected, stale, reconnecting, older, or
   * native-less owner contributes nothing, so its own configured targets can never
   * be selected for it and its Pi-only behavior is unchanged.
   */
  private newFormNativeTargets(): readonly SidebarNativeCliTarget[] {
    const chosen = this.newFormHost;
    if (chosen.kind === "local") {
      if (!this.freshNativeTargets) return this.nativeCliTargets;
      // Fresh mode: only the probe settled for THIS open Local form.
      return this.newFormNativeCheck?.state === "answered" ? this.nativeCliTargets : [];
    }
    const host = (this.peerUiSnapshot?.hosts ?? [])
      .find((candidate) => candidate.id === chosen.hostId);
    if (host === undefined || host.state !== "connected") return [];
    if (host.roster.state !== "current") return [];
    const native = host.nativeCli;
    if (native === undefined || native.supported !== true) return [];
    if (this.freshNativeTargets) {
      // Fresh mode: an owner that did not negotiate availability offers no
      // unverified native choice, and a probed owner's choices are offered only
      // after THIS form's refresh completed for the exact run still observed.
      if (native.availability !== "probed") return [];
      const check = this.newFormNativeCheck;
      if (check?.state !== "answered" || check.hostRunId !== host.roster.hostRunId) return [];
    }
    return projectNativeCliNewSessionTargets(native.targets);
  }

  /** The chosen remote Host as last observed; undefined for Local. */
  private newFormPeerHost(): PeerUiHost | undefined {
    const chosen = this.newFormHost;
    return chosen.kind === "local" ? undefined
      : (this.peerUiSnapshot?.hosts ?? []).find((candidate) => candidate.id === chosen.hostId);
  }

  /**
   * Whether the chosen Host has said what it offers: it is connected, and its last
   * observed run was checked. A failed check says so even when it left the roster
   * stale; otherwise a roster between two observations says nothing yet.
   */
  private newFormProvidersKnown(): boolean {
    const check = this.newFormNativeCheck;
    if (check?.state === "pending") return false;
    if (this.newFormHost.kind === "local") return true;
    const host = this.newFormPeerHost();
    if (host?.state !== "connected") return false;
    if (check !== undefined && check.hostRunId !== (host.roster.hostRunId ?? null)) return false;
    return host.roster.state === "current" || check?.state === "failed";
  }

  /**
   * True while the CURRENT Host choice can be offered the ordinary Pi create:
   * always for Local (Main still fences its own manager), and for a remote
   * destination unless its coordinator positively reports that the owner did not
   * negotiate the blank create. Never a fallback for a withdrawn native choice.
   */
  private newFormPiOffered(): boolean {
    const chosen = this.newFormHost;
    if (chosen.kind === "local") return true;
    const host = (this.peerUiSnapshot?.hosts ?? []).find((candidate) => candidate.id === chosen.hostId);
    return host?.createSupported !== false;
  }

  /**
   * A remote Git clone over the Pi lane (#857 review) requires the owner to
   * report Pi create support AFFIRMATIVELY — an absent flag keeps its legacy
   * meaning for non-clone requests but never vouches for a clone lane.
   */
  private newFormPeerPiCloneLaneSupported(): boolean {
    const chosen = this.newFormHost;
    return chosen.kind === "remote" && (this.peerUiSnapshot?.hosts ?? [])
      .some((host) => host.id === chosen.hostId && host.createSupported === true);
  }

  /**
   * True only while this form actually DRAWS a Provider line, so the focus ring
   * can only ever stop on a control the operator can see. The drawn state is the
   * last render's, and a render that lost the row also released any focus the
   * line held, so the two can never disagree.
   */
  private newFormProviderDrawn(): boolean {
    return this.newFormProviderAvailable() && !this.formProviderRowSuppressed;
  }

  /**
   * The provider choices this form can name: Pi first (the default), then every
   * native target the CURRENT Host choice honestly offers, in the order it was
   * supplied. Nothing is filtered by a first-match or capability guess: an offered
   * target is offered — and a target belonging to the other destination never is.
   */
  private newFormProviderOptions(): NewFormProviderOption[] {
    const options: NewFormProviderOption[] = this.newFormPiOffered()
      ? [NEW_FORM_PI_PROVIDER]
      : [];
    for (const target of this.newFormNativeTargets()) {
      options.push({ backend: target.backend, targetId: target.id, label: target.label });
    }
    return options;
  }

  /** The chosen Host's own entry for the current selection, or undefined while it offers none. */
  private offeredNewFormProvider(): NewFormProviderOption | undefined {
    const key = this.newFormProviderKey();
    return this.newFormProviderOptions().find((option) => newFormProviderOptionKey(option) === key);
  }

  /** Stable identity of the Provider line's current choice. */
  private newFormProviderKey(): string {
    return this.newFormProvider === undefined ? "none" : newFormProviderOptionKey(this.newFormProvider);
  }

  /** The drawn identity of the whole provider option list plus its choice. */
  private newFormProviderOptionsKey(): string {
    return JSON.stringify([
      this.newFormProviderOptions().map((option) => [
        newFormProviderOptionKey(option), option.backend, option.label,
      ]),
      this.newFormProviderKey(),
    ]);
  }

  /** The bounded display label of the current provider choice. */
  private currentNewFormProviderLabel(): string {
    if (this.newFormProvider === undefined) return NEW_FORM_NO_PROVIDER_LABEL;
    // Reconciling keeps a selection that is not offered only until the Host has said.
    return this.offeredNewFormProvider() === undefined ? `${this.newFormProvider.label} (checking)` : this.newFormProvider.label;
  }

  /**
   * One ACTUAL provider choice. Reselecting the same choice is a no-op; a
   * different one changes only this form's provider selection — the workspace
   * draft, its caret, and the Host choice all stay exactly as they were, and no
   * action is emitted by a selection alone.
   */
  private selectNewFormProvider(option: NewFormProviderOption): void {
    if (!this.newFormProviderAvailable() || this.pendingCreate !== undefined) return;
    if (newFormProviderOptionKey(option) === this.newFormProviderKey()) return;
    this.newFormProvider = option;
    this.newFormProviderNotice = undefined;
    this.formError = undefined;
  }

  /** Cycle the one provider selection; never a submit, launch, or fallback. */
  private cycleNewFormProvider(direction: 1 | -1): void {
    if (!this.newFormProviderAvailable() || this.pendingCreate !== undefined) return;
    const options = this.newFormProviderOptions();
    // A single offered choice is still explicitly selectable: when Pi is not
    // offered (the owner cannot create it), the sole native target must be
    // reachable by the operator's own gesture. Reselecting it is a no-op.
    if (options.length === 0) return;
    const key = this.newFormProviderKey();
    const index = options.findIndex((option) => newFormProviderOptionKey(option) === key);
    const next = index < 0
      ? options[0]
      : options[((index + direction) % options.length + options.length) % options.length];
    if (next !== undefined) this.selectNewFormProvider(next);
  }

  /** Tab moves on everywhere except in a Local path, where it completes. */
  private newFormTabAdvances(): boolean {
    return this.formHostFocused || this.formProviderFocused || this.formModeFocused || this.formCreateFocused
      || this.newFormCloneSlotActive() || this.newFormHostIsRemote();
  }

  /** Move the form's focus to the next (or previous) drawn control, wrapping. */
  private stepNewFormFocus(focus: NewFormFocus, step: 1 | -1): void {
    const ring: NewFormFocus[] = ["host"];
    if (this.newFormProviderDrawn()) ring.push("provider");
    if (this.workspaceModeDrawn()) ring.push("mode");
    for (const slot of CLONE_SLOTS) if (this.cloneSlotDrawn(slot)) ring.push(slot);
    ring.push("workspace");
    if (!this.formCreateSuppressed) ring.push("create");
    this.focusNewForm(ring[(ring.indexOf(focus) + step + ring.length) % ring.length]!);
    this.onInvalidate?.();
  }

  /**
   * The submit key in a text field moves to the next control and never creates.
   * An open completion list still takes the key first. The field keeps its text,
   * caret, and undo history; only a completion still in flight is dropped, so it
   * cannot rewrite the path after the operator left it.
   */
  private leaveNewFormField(focus: "workspace" | CloneSlot, data: string): boolean {
    if (!this.formMatchesSubmit(data)) return false;
    const field = focus === "workspace" ? this.formField : this.cloneInputs[focus].field;
    if (field?.isShowingAutocomplete?.() === true) return false;
    if (isKeyRelease(data) || isKeyRepeat(data) || this.formCreateSuppressed) return true;
    field?.cancelCompletion?.();
    this.stepNewFormFocus(focus, 1);
    return true;
  }

  private handleNewFormSelectionKey(data: string): boolean {
    if (this.formKind !== "new") return false;
    if (!this.newFormProviderDrawn()) this.formProviderFocused = false;
    if (!this.workspaceModeDrawn()) this.formModeFocused = false;
    if (this.formHostPicker !== undefined) return true;
    const focus: NewFormFocus = this.formHostFocused ? "host" : this.formProviderFocused ? "provider"
      : this.formModeFocused ? "mode" : this.formCreateFocused ? "create" : this.newFormActiveSlot;
    if (this.newFormCloneSlotActive() && !this.cloneSlotDrawn()) return true;
    const back = matchesShiftTab(data);
    const tab = matchesKey(data, "tab");
    // A Tab press can move from a selector into a field where Tab submits.
    if ((back || tab) && (isKeyRelease(data) || isKeyRepeat(data))) return true;
    if (back || (tab && this.newFormTabAdvances())) {
      this.stepNewFormFocus(focus, back ? -1 : 1);
      return true;
    }
    if (focus === "workspace") return this.leaveNewFormField(focus, data);
    if (focus === "cloneUrl" || focus === "cloneBranch") {
      return this.leaveNewFormField(focus, data) || this.handleNewFormCloneSlotKey(data);
    }
    if (isKeyRelease(data) || isKeyRepeat(data)) return true;
    if (matchesKey(data, "escape")) {
      this.focusNewForm("workspace");
      this.onInvalidate?.();
      return true;
    }
    if ((focus === "host" || focus === "create") && (matchesKey(data, "enter") || this.formMatchesSubmit(data))) {
      if (focus === "host") this.openFormHostPicker();
      else this.activateNewFormCreate(data);
      return true;
    }
    if (focus === "create") return true;
    const previous = matchesKey(data, "up") || matchesKey(data, "left");
    if (!previous && !matchesKey(data, "down") && !matchesKey(data, "right")
      && !(focus === "mode" && matchesKey(data, "space"))) return true;
    const direction = previous ? -1 : 1;
    if (focus === "host") this.cycleNewFormHost(direction);
    else if (focus === "provider") this.cycleNewFormProvider(direction);
    else this.cycleWorkspaceMode(direction);
    return true;
  }

  /**
   * The Create session button: the only thing on the New form that creates. The
   * key that pressed it is fenced until release, so it never reaches the session.
   */
  private activateNewFormCreate(data?: string): void {
    if (this.formKind !== "new" || this.pendingCreate !== undefined || this.formCreateSuppressed) return;
    const workspace = this.formField?.getValue() ?? this.workspaceDraft;
    this.formInputSubmitKey = data === undefined ? undefined : parseKey(data) as KeyId | undefined;
    try {
      this.submitCreate({ text: workspace, value: workspace, source: "typed" });
    } finally {
      this.formInputSubmitKey = undefined;
    }
  }

  /** A press on the drawn button creates once; anywhere else on its row does nothing. */
  private activateFormCreateAtFrom(
    shown: DisplayedFormCreateRow | undefined, column: number, row: number, cols: number, rows: number,
  ): boolean {
    if (shown === undefined || !this._visible || this._focus !== "form" || this.formKind !== "new"
      || this.formHostPicker !== undefined || this.pendingCreate !== undefined || this.formPasteActive
      || !validHitGeometry(column, row, cols, rows)
      || shown.cols !== cols || shown.rows !== rows || shown.row !== row
      || shown.formGeneration !== this.formGeneration
      || column < shown.valueStart || column >= shown.valueEnd) return false;
    this.focusNewForm("create");
    this.activateNewFormCreate();
    this.onInvalidate?.();
    return true;
  }

  private newFormCreateWorkspaceSupported(): boolean {
    const chosen = this.newFormHost;
    if (chosen.kind === "local") return true;
    const host = (this.peerUiSnapshot?.hosts ?? []).find((candidate) => candidate.id === chosen.hostId);
    return host !== undefined && host.state === "connected" && host.createWorkspaceSupported === true;
  }

  private workspaceModeShown(): boolean {
    return this.formKind === "new" && (this.workspaceMode !== "existing" || this.newFormCreateWorkspaceSupported());
  }

  private workspaceModeDrawn(): boolean {
    return this.workspaceModeShown() && !this.formModeRowSuppressed;
  }

  private workspaceOptionsKey(): string {
    return JSON.stringify([this.workspaceMode, this.newFormCreateWorkspaceSupported(), this.newFormCloneWorkspaceSupported()]);
  }

  private cycleWorkspaceMode(direction: 1 | -1): void {
    const options: WorkspaceMode[] = ["existing"];
    if (this.newFormCreateWorkspaceSupported()) options.push("directory");
    if (this.newFormCloneWorkspaceSupported()) options.push("clone");
    const was = this.workspaceMode;
    const index = options.indexOf(was);
    const now = index < 0 ? "existing" : options[(index + direction + options.length) % options.length]!;
    this.workspaceMode = now;
    const label = this.currentNewFormHostLabel();
    const staleNotices = [
      CREATE_WORKSPACE_NOT_DRAWN_NOTICE, CLONE_WORKSPACE_NOT_DRAWN_NOTICE, CLONE_WORKSPACE_INVALID_NOTICE,
      ...(now === "directory" ? [] : [createWorkspaceUnsupportedNotice(label)]),
      ...(now === "clone" ? [] : [cloneWorkspaceUnsupportedNotice(label)]),
    ];
    if (this.formError !== undefined && staleNotices.includes(this.formError)) this.formError = undefined;
    if (now === "clone") {
      this.cloneWasSelected = true;
      this.createCloneFields();
    } else if (was === "clone") {
      this.commitCloneDrafts();
      this.disposeCloneFields();
      this.newFormActiveSlot = "workspace";
    }
    if (!this.workspaceModeShown()) this.formModeFocused = false;
    this.onInvalidate?.();
  }

  /**
   * Hand the New form's one keyboard focus to exactly one control or text slot,
   * clearing every other: the drawn focus marker always names the control the
   * keys act on. Leaving a Git clone field commits its exact text to its draft.
   */
  private focusNewForm(target: NewFormFocus): void {
    this.formHostFocused = target === "host";
    this.formProviderFocused = target === "provider";
    this.formModeFocused = target === "mode";
    this.formCreateFocused = target === "create";
    if (this.newFormActiveSlot !== "workspace") this.commitCloneDrafts();
    this.newFormActiveSlot = target === "cloneUrl" || target === "cloneBranch" ? target : "workspace";
  }

  private releaseHiddenNewFormFocus(): void {
    this.formCreateSuppressed = true;
    this.formCreateFocused = false;
    if (this.formHostPicker !== undefined) this.formHostPicker.suppressed = true;
    this.formModeRowSuppressed = true;
    this.formModeFocused = false;
    this.releaseCloneSlotFocus();
  }

  private newFormCloneWorkspaceSupported(): boolean {
    // Cloning builds on the destination's existing workspace-creation lane
    // (#857 review): clone support alone never offers the mode or keeps a proof.
    if (!this.newFormCreateWorkspaceSupported()) return false;
    const chosen = this.newFormHost;
    return chosen.kind === "local" ? this.cloneWorkspaceSupported
      : this.peerUiSnapshot?.hosts?.find((host) => host.id === chosen.hostId)?.cloneWorkspaceSupported === true;
  }

  /** True while a selected clone mode's field row for `slot` is actually drawn. */
  private cloneSlotDrawn(slot: "workspace" | CloneSlot = this.newFormActiveSlot): boolean {
    return slot !== "workspace" && this.formKind === "new" && this.newFormCloneWorkspace
      && this.workspaceModeDrawn() && !this.cloneInputs[slot].suppressed;
  }

  /** True while one Git clone field, not the workspace editor, owns the form's keyboard. */
  private newFormCloneSlotActive(): boolean {
    return this.formKind === "new" && this.newFormActiveSlot !== "workspace";
  }

  /** The live field for the active clone slot, or undefined for the workspace slot. */
  private activeCloneField(): SessionHostTextField | undefined {
    const slot = this.newFormActiveSlot;
    return slot === "workspace" ? undefined : this.cloneInputs[slot].field;
  }

  /** Dispose the Git clone fields and forget every drawn or remembered clone fact. */
  private resetNewFormWorkspaceMode(): void {
    this.disposeCloneFields();
    this.workspaceMode = "existing";
    this.cloneWasSelected = false;
    for (const slot of CLONE_SLOTS) {
      this.cloneInputs[slot].draft = "";
      this.cloneInputs[slot].suppressed = false;
    }
    this.newFormActiveSlot = "workspace";
  }

  /** Commit the live clone drafts and hand the keyboard back to the workspace editor. */
  private releaseCloneSlotFocus(): void {
    if (this.newFormActiveSlot === "workspace") return;
    this.commitCloneDrafts();
    this.newFormActiveSlot = "workspace";
  }

  /** Copy the live clone fields' exact text into the drafts; never trims or repairs. */
  private commitCloneDrafts(): void {
    for (const slot of CLONE_SLOTS) {
      const input = this.cloneInputs[slot];
      if (input.field !== undefined) input.draft = input.field.getValue();
    }
  }

  /**
   * The drawn clone choice as one exact request: the current URL plus a
   * nonempty branch or tag only when one was drawn. Undefined when either
   * drawn text is not one well-formed value — the intent is then REFUSED with
   * fixed text and never trimmed, repaired, or silently dropped.
   */
  private currentCloneRequest(): WorkspaceClone | undefined {
    if (!this.newFormCloneWorkspace) return undefined;
    this.commitCloneDrafts();
    return this.parseCloneDraft(this.cloneInputs.cloneUrl.draft, this.cloneInputs.cloneBranch.draft);
  }

  /** One shared parse of a URL/branch pair: live drafts and drawn frames agree. */
  private parseCloneDraft(url: string, branch: string): WorkspaceClone | undefined {
    const candidate: unknown = branch.length === 0 ? { clone: { url } } : { clone: { url, branch } };
    try {
      const parsed = parseWorkspaceCreation(candidate);
      return parsed === true ? undefined : parsed;
    } catch {
      return undefined;
    }
  }

  /**
   * True only when the drawn clone state IS this exact validated request with
   * BOTH field rows drawn: the same URL, the same branch-or-tag (a drawn empty
   * row means "omitted", the Git default), and no suppressed row that would
   * make part of the intent invisible to the operator who pressed submit.
   */
  private drawnCloneMatches(drawn: DrawnCloneWorkspaceState, intent: WorkspaceClone): boolean {
    return drawn.urlDrawn && drawn.branchDrawn
      && drawn.url === intent.clone.url
      && (drawn.branch ?? "") === (intent.clone.branch ?? "");
  }

  /** Create the two Git clone fields once per selected intent, through the host's own factory. */
  private createCloneFields(): void {
    this.disposeCloneFields();
    const generation = this.cloneFieldGeneration;
    const current = (): boolean => generation === this.cloneFieldGeneration;
    for (const purpose of CLONE_SLOTS) {
      const options = {
        kind: "text" as const,
        multiline: false,
        purpose,
        initialText: this.cloneInputs[purpose].draft,
        onInvalidate: () => {
          if (current()) this.onInvalidate?.();
        },
        // The form takes the submit key before the field does. If a field
        // reports a submit anyway, it only moves on, like that key.
        onSubmit: () => {
          if (!current() || this.formKind !== "new" || this.pendingCreate !== undefined) return;
          this.rearmCloneFields();
          this.stepNewFormFocus(purpose, 1);
        },
        onCancel: () => {
          if (current()) this.escapeFromForm();
        },
        onReject: (reason: SessionHostFieldRejection) => {
          if (!current()) return;
          this.formError = fieldRejectionNotice(reason);
          this.onInvalidate?.();
        },
      };
      try {
        this.cloneInputs[purpose].field = this.createTextField !== undefined
          ? this.createTextField(options).field
          : createSessionHostTextField({ ...options, maxTextBytes: CLONE_FIELD_SPECS[purpose].maxBytes });
      } catch {
        this.formError = "Session host field could not be opened";
      }
    }
  }

  /** Dispose both clone fields and retire every callback their old instances may still deliver. */
  private disposeCloneFields(): void {
    this.cloneFieldGeneration += 1;
    for (const slot of CLONE_SLOTS) {
      try { this.cloneInputs[slot].field?.dispose(); } catch { /* independent field cleanup */ }
      this.cloneInputs[slot].field = undefined;
    }
  }

  /**
   * Re-arm the Git clone fields from their committed drafts. The shared
   * single-line field latches itself as settled after one submit, so EVERY
   * refusal that leaves the New form open must rebuild the submitting clone
   * field (#857) exactly as the workspace field is rebuilt on refusal
   * (#493) — otherwise the operator's next Enter in the same field silently
   * does nothing even after a fresh frame is written.
   */
  private rearmCloneFields(): void {
    if (CLONE_SLOTS.every((slot) => this.cloneInputs[slot].field === undefined)) return;
    this.commitCloneDrafts();
    this.createCloneFields();
  }

  /**
   * Buffer one bracketed-paste stream for a Git clone field and deliver it
   * ONLY once complete, ONLY to the field that owned the keyboard when the
   * stream opened, and ONLY if it is a well-formed single packet inside the
   * slot's byte bound with nothing the single-line editor would silently
   * rewrite. Anything else — overflow, malformed framing, a control
   * character, a replaced or hidden field, or a clone request dispatched in
   * the meantime — drops the whole stream (#857 review); the editor never
   * sees a fragment and can never be left in paste mode. Ordinary editors
   * keep their existing paste behavior untouched.
   */
  private routeClonePaste(data: string): void {
    const paste = this.clonePaste ??= {
      field: this.pendingCreate === undefined && this.cloneSlotDrawn() ? this.activeCloneField() : undefined,
      limit: this.newFormActiveSlot === "cloneBranch" ? CLONE_BRANCH_MAX_BYTES : CLONE_URL_MAX_BYTES,
      packet: "",
      overflow: false,
    };
    const framingBytes = BRACKETED_PASTE_START.length + BRACKETED_PASTE_END.length;
    if (paste.packet.length + data.length > paste.limit + framingBytes) paste.overflow = true;
    if (paste.overflow) paste.packet = "";
    else paste.packet += data;
    if (this.formPasteActive || this.formPasteCarry.length > 0) return;
    this.clonePaste = undefined;
    if (!this._visible || this._focus !== "form"
      || paste.field === undefined || this.pendingCreate !== undefined
      || paste.field !== this.activeCloneField() || !this.cloneSlotDrawn()) return;
    const packet = paste.packet;
    const end = packet.indexOf(BRACKETED_PASTE_END, BRACKETED_PASTE_START.length);
    const body = packet.slice(BRACKETED_PASTE_START.length, end);
    if (paste.overflow || !packet.startsWith(BRACKETED_PASTE_START)
      || end < 0 || end + BRACKETED_PASTE_END.length !== packet.length
      || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u.test(body)
      || Buffer.byteLength(body, "utf8") > paste.limit) {
      this.formError = CLONE_WORKSPACE_INVALID_NOTICE;
      this.onInvalidate?.();
      return;
    }
    // Deliver the body LITERALLY at the caret (#857 review): the pinned
    // editor replaces a paste over 1,000 characters with a visible
    // `[paste #…]` marker whose expansion `getValue()` still carries — a
    // receipt could certify bytes the operator never saw.
    if (typeof paste.field.insertLiteralText === "function") paste.field.insertLiteralText(body);
    else paste.field.handleInput(packet);
  }

  /**
   * One key while one Git clone field owns the form's keyboard. Tab and
   * Shift+Tab follow the drawn order; every other
   * press belongs to the field itself. A slot whose row this pane no longer
   * draws consumes the key: invalidation revokes the field before redraw, it
   * never retargets input to Workspace, and the next render resolves the focus.
   */
  private handleNewFormCloneSlotKey(data: string): boolean {
    const slot = this.newFormActiveSlot;
    if (this.formKind !== "new" || slot === "workspace") return false;
    const field = this.cloneInputs[slot].field;
    if (field === undefined || !this.cloneSlotDrawn(slot)) return true;
    this.formInputSubmitKey = this.formMatchesSubmit(data)
      ? parseKey(data) as KeyId | undefined
      : undefined;
    try {
      field.handleInput(data);
    } finally {
      this.formInputSubmitKey = undefined;
    }
    return true;
  }

  /**
   * The New-form frame this renderer last drew completely, with the exact host
   * identity, owner run, and drawn workspace it held. Main captures this beside
   * the composed frame and keeps it only while the writer reports THAT frame
   * written, so a queued, held, clipped, or too-small frame authorizes nothing.
   */
  captureCreateFormPresentation(): SidebarCreateFormPresentation | undefined {
    const candidate = this.createFormCandidate;
    if (candidate === undefined) return undefined;
    const clone = candidate.clone;
    const committed: WorkspaceCreation | undefined = clone !== undefined
      ? clone.urlDrawn && clone.branchDrawn ? this.parseCloneDraft(clone.url, clone.branch) : undefined
      : candidate.createWorkspace;
    return Object.freeze({
      formGeneration: candidate.formGeneration,
      renderToken: candidate.token,
      hostKind: candidate.hostKind,
      hostId: candidate.hostId,
      hostRunId: candidate.hostRunId,
      workspace: candidate.workspace,
      providerKey: candidate.providerKey,
      ...(committed === undefined ? {} : { createWorkspace: committed }),
      cols: candidate.cols,
      rows: candidate.rows,
    });
  }

  /** True while this token is still the renderer's current complete New form. */
  isCreateFormRenderCurrent(renderToken: number): boolean {
    return this.createFormCandidate?.token === renderToken;
  }

  /** Main's actual-writer receipt for the exact New-form candidate it submitted. */
  settleCreateFormRender(renderToken: number): boolean {
    const candidate = this.createFormCandidate;
    if (candidate === undefined || candidate.token !== renderToken) return false;
    candidate.written = true;
    return true;
  }

  /** Forget the drawn New form (a covering pane, a resize, or a dismissal). */
  invalidateCreateFormPresentation(): void {
    this.forgetDrawnCreateForm();
    this.formHostPickerDisplay = undefined;
    // With no complete render behind them, every clone field is undrawn
    // until the next full render recomputes the flags — the keyboard ring and
    // the suppression checks must agree with the missing hit maps (#857 review).
    for (const slot of CLONE_SLOTS) this.cloneInputs[slot].suppressed = true;
  }

  /** Retire the New form's written receipt and every pointer target it drew. */
  private forgetDrawnCreateForm(): void {
    this.createFormCandidate = undefined;
    this.loggingPane.forgetDisplay();
    this.formTextFieldDisplays = [];
    this.formHostDisplay = undefined;
    this.formProviderDisplay = undefined;
    this.formModeDisplay = undefined;
    this.formCreateDisplay = undefined;
  }

  /**
   * Forget both drawn New/Edit form candidates. Every internal render path that
   * retires the drawn New form also retires the drawn REMOTE Edit form: neither
   * is on screen there, so neither may submit from an unwritten frame. Local
   * Edit has no candidate and is unaffected.
   */
  private invalidateFormPanePresentations(): void {
    this.invalidateCreateFormPresentation();
    this.invalidateEditFormPresentation();
  }

  /**
   * Capture one completely drawn New form. The candidate is kept across
   * identical redraws so an ordinary repaint never revokes the receipt it
   * already earned; any change of generation, host identity, owner run, drawn
   * workspace, or pane geometry mints a new token that starts unwritten.
   */
  /**
   * `providerDrawn` says whether THIS render actually put a Provider line on the
   * screen. The receipt then names exactly what the operator could see: the chosen
   * provider when the line was drawn, and nothing when it was not — so a line this
   * pane suppressed can never authorize a native create, while a destination that
   * offers no provider at all keeps its ordinary Pi-only receipt.
   */
  private captureCreateFormCandidate(
    workspace: string,
    cols: number,
    rows: number,
    providerDrawn: boolean,
    createWorkspaceDrawn: boolean | undefined,
    createWorkspaceSupported: boolean,
    cloneDrawn: DrawnCloneWorkspaceState | undefined,
    cloneWorkspaceSupported: boolean,
  ): void {
    const hostKind = this.newFormHost.kind;
    const hostId = this.newFormHost.kind === "remote" ? this.newFormHost.hostId : "";
    const option = this.currentNewFormHostOption();
    const hostRunId = option !== undefined && option.kind === "remote" ? option.hostRunId : null;
    // The drawn Provider choice is part of what the writer committed, so changing
    // it mints a new token that needs its own written receipt.
    const providerKey = providerDrawn ? this.newFormProviderKey() : undefined;
    // Mode, capabilities, exact Git drafts and visible rows all affect authorization.
    const identity = JSON.stringify([
      this.formGeneration, hostKind, hostId, hostRunId, workspace, providerKey, cols, rows,
      createWorkspaceDrawn ?? null, createWorkspaceSupported,
      cloneDrawn ?? null, cloneWorkspaceSupported,
    ]);
    const previous = this.createFormCandidate;
    if (previous !== undefined && previous.identity === identity) return;
    this.createFormCandidate = {
      token: this.createFormTokenSequence++,
      identity,
      formGeneration: this.formGeneration,
      hostKind,
      hostId,
      hostRunId,
      workspace,
      providerKey,
      createWorkspace: createWorkspaceDrawn,
      clone: cloneDrawn === undefined ? undefined : Object.freeze(cloneDrawn),
      cols,
      rows,
      written: false,
    };
  }

  /**
   * The caller's last-instant proof for one frozen remote New submission: this
   * EXACT request still owns this form, and the host choice, its exact owner run,
   * the canonical workspace, and the form generation are still the submitted
   * ones. Nothing is re-derived from a later roster index, label, or selection.
   */
  createOnPeerStillCurrent(submission: {
    readonly requestId: number;
    readonly formGeneration: number;
    readonly hostId: string;
    readonly hostRunId: string;
    readonly workspace: string;
    /**
     * The submitted workspace-creation intent (#493). Absent means an ordinary
     * request; the form's CURRENT selector and the pending request must both say
     * exactly the same, and a creating request also needs the destination's
     * support still reported, so nothing is ever re-proved for the other intent.
     */
    readonly createWorkspace?: WorkspaceCreation;
  }): boolean {
    if (!this._visible || this._focus !== "form") return false;
    if (this.formKind !== "new") return false;
    const pending = this.pendingCreate;
    if (pending === undefined || pending.requestId !== submission.requestId) return false;
    if (pending.peer === undefined) return false;
    // A pending remote Pi clone also owns the lane proof (#857 review):
    // withdrawal of only the Pi lane flag retires it as uncertainty.
    if (typeof pending.createWorkspace === "object" && pending.peer.backend === undefined
      && !this.newFormPeerPiCloneLaneSupported()) return false;
    if (!this.createWorkspaceIntentStillCurrent(pending, submission.createWorkspace)) return false;
    if (this.formGeneration !== submission.formGeneration) return false;
    if (this.newFormHost.kind !== "remote" || this.newFormHost.hostId !== submission.hostId) return false;
    const option = this.currentNewFormHostOption();
    if (option === undefined || option.kind !== "remote" || !option.connected) return false;
    if (option.hostRunId !== submission.hostRunId) return false;
    if (this.workspaceDraft !== submission.workspace) return false;
    const field = this.formField;
    return field !== undefined && field.getValue() === submission.workspace;
  }

  /**
   * The submitted workspace-creation intent still matches this form exactly: the
   * pending request, the submitted value, and the form's CURRENT selector all
   * agree, and a creating request's Host still reports support (#493).
   */
  private createWorkspaceIntentStillCurrent(
    pending: { readonly createWorkspace?: WorkspaceCreation },
    submitted: WorkspaceCreation | undefined,
  ): boolean {
    // Validate the SUPPLIED intent with the shared strict parser before
    // comparing it (#857 review): a branchless request must not accept a
    // proof carrying an explicit empty branch, and an extra key is not the
    // issued request. `false` keeps its existing-workspace alias meaning.
    let intent: true | WorkspaceClone | undefined;
    try {
      intent = parseWorkspaceCreation(submitted);
    } catch {
      return false;
    }
    if (!sameCreateWorkspaceIntent(pending.createWorkspace, intent)) return false;
    if (intent === undefined) return !this.newFormCreateWorkspace && !this.newFormCloneWorkspace;
    if (intent === true) {
      return this.newFormCreateWorkspace && this.newFormCreateWorkspaceSupported();
    }
    // The written frame authorized dispatch. A pending status can displace a
    // row, so re-check the drafts and owner capability independently of layout.
    if (!this.newFormCloneWorkspace || !this.newFormCloneWorkspaceSupported()) return false;
    this.commitCloneDrafts();
    return this.cloneInputs.cloneUrl.draft === intent.clone.url
      && this.cloneInputs.cloneBranch.draft === (intent.clone.branch ?? "");
  }

  /**
   * The caller's last-instant proof for one LOCAL New submission that carried a
   * workspace creation choice (#493), evaluated immediately before Main asks
   * its manager to create anything (including after a create was queued for
   * negotiation): this EXACT request still owns this still-open Local form, whose
   * generation, workspace, and selector are still the submitted ones.
   */
  createStillCurrent(submission: {
    readonly requestId: number;
    readonly formGeneration: number;
    readonly workspace: string;
    readonly createWorkspace?: WorkspaceCreation;
  }): boolean {
    if (!this._visible || this._focus !== "form") return false;
    if (this.formKind !== "new" || this.newFormHost.kind !== "local") return false;
    const pending = this.pendingCreate;
    if (pending === undefined || pending.requestId !== submission.requestId) return false;
    if (pending.peer !== undefined) return false;
    if (!this.createWorkspaceIntentStillCurrent(pending, submission.createWorkspace)) return false;
    if (this.formGeneration !== submission.formGeneration) return false;
    if (this.workspaceDraft !== submission.workspace) return false;
    const field = this.formField;
    return field !== undefined && field.getValue() === submission.workspace;
  }

  /**
   * The REMOTE Edit-form frame this renderer last drew completely: the exact
   * owner target, the observed native tuple it was opened on, the replacement
   * draft it displayed, and the pane geometry. Main captures this beside the
   * composed frame and keeps it only while the writer reports THAT frame
   * written, so a queued, held, clipped, too-small, covered, or since-changed
   * frame authorizes nothing. Local Edit has no candidate and needs no receipt.
   */
  captureEditFormPresentation(): SidebarEditFormPresentation | undefined {
    const candidate = this.editFormCandidate;
    if (candidate === undefined) return undefined;
    return Object.freeze({
      kind: candidate.kind,
      formGeneration: candidate.formGeneration,
      renderToken: candidate.token,
      hostId: candidate.hostId,
      hostRunId: candidate.hostRunId,
      rowId: candidate.rowId,
      ...(candidate.kind === "pi"
        ? { nativeSessionId: candidate.nativeSessionId, nativeSessionEpoch: candidate.nativeSessionEpoch }
        : { backend: candidate.backend, nativeNameSelection: candidate.nativeNameSelection }),
      name: candidate.name,
      cols: candidate.cols,
      rows: candidate.rows,
    }) as SidebarEditFormPresentation;
  }

  /** True while this token is still the renderer's current complete Edit form. */
  isEditFormRenderCurrent(renderToken: number): boolean {
    return this.editFormCandidate?.token === renderToken;
  }

  /** Main's actual-writer receipt for the exact REMOTE Edit candidate it read. */
  settleEditFormRender(renderToken: number): boolean {
    const candidate = this.editFormCandidate;
    if (candidate === undefined || candidate.token !== renderToken) return false;
    candidate.written = true;
    return true;
  }

  /** Forget the drawn REMOTE Edit form (a covering pane, a resize, or a dismissal). */
  invalidateEditFormPresentation(): void {
    this.editFormCandidate = undefined;
  }

  /**
   * Capture one completely drawn REMOTE Edit form. The candidate is kept across
   * identical redraws so an ordinary repaint never revokes the receipt it already
   * earned; any change of generation, target, owner run, native tuple, drawn
   * reference name, drawn draft, or pane geometry mints a new token that starts
   * unwritten.
   */
  private captureEditFormCandidate(name: string, cols: number, rows: number): void {
    const target = this.editTarget;
    if (target === undefined || (target.kind !== "remote" && target.kind !== "remote-codex")) return;
    if (target.kind === "remote-codex" && target.retired) return;
    const candidateKind = target.kind === "remote" ? "pi" as const : "codex" as const;
    const previous = this.editFormCandidate;
    if (previous !== undefined && previous.kind === candidateKind
      && previous.formGeneration === this.formGeneration
      && previous.hostId === target.hostId && previous.hostRunId === target.hostRunId
      && previous.rowId === target.rowId && previous.name === name
      && (target.kind === "remote"
        ? previous.kind === "pi" && previous.nativeSessionId === target.nativeSession.sessionId
          && previous.nativeSessionEpoch === target.nativeSession.epoch
        : previous.kind === "codex" && previous.backend === target.backend
          && previous.nativeNameSelection === target.nativeNameSelection)
      && previous.cols === cols && previous.rows === rows) return;
    this.editFormCandidate = target.kind === "remote"
      ? {
        token: this.editFormTokenSequence++,
        kind: "pi",
        formGeneration: this.formGeneration,
        hostId: target.hostId,
        hostRunId: target.hostRunId,
        rowId: target.rowId,
        nativeSessionId: target.nativeSession.sessionId,
        nativeSessionEpoch: target.nativeSession.epoch,
        name,
        cols,
        rows,
        written: false,
      }
      : {
        token: this.editFormTokenSequence++,
        kind: "codex",
        formGeneration: this.formGeneration,
        hostId: target.hostId,
        hostRunId: target.hostRunId,
        rowId: target.rowId,
        backend: target.backend,
        nativeNameSelection: target.nativeNameSelection,
        name,
        cols,
        rows,
        written: false,
      };
  }

  /**
   * The caller's last-instant proof for one frozen remote rename: the immutable
   * action Main is holding still matches THIS open Edit form — same request id
   * still owning it, same form generation, same frozen target/native tuple, same
   * drawn name draft — and the owner is still connected, rename-supporting, and
   * still reporting that exact run, row, and native tuple. Nothing is re-derived
   * from a later roster index, label, or selection, and this sidebar keeps no
   * second copy of the submitted values.
   */
  renameOnPeerStillCurrent(submission: {
    readonly requestId: number;
    readonly formGeneration: number;
    readonly hostId: string;
    readonly hostRunId: string;
    readonly rowId: string;
    readonly nativeSessionId: string;
    readonly nativeSessionEpoch: number;
    readonly name: string;
  }): boolean {
    if (!this._visible || this._focus !== "form") return false;
    if (this.formKind !== "edit") return false;
    if (this.pendingRename?.requestId !== submission.requestId) return false;
    if (this.formGeneration !== submission.formGeneration) return false;
    const target = this.editTarget;
    if (target === undefined || target.kind !== "remote") return false;
    if (target.hostId !== submission.hostId || target.hostRunId !== submission.hostRunId) return false;
    if (target.rowId !== submission.rowId) return false;
    if (target.nativeSession.sessionId !== submission.nativeSessionId
      || target.nativeSession.epoch !== submission.nativeSessionEpoch) return false;
    if (this.editDraft !== submission.name) return false;
    const field = this.formField;
    if (field === undefined || field.getValue() !== submission.name) return false;
    const selected = this.currentEntry()?.remote;
    return selected?.hostId === target.hostId && selected.hostRunId === target.hostRunId
      && selected.row.id === target.rowId && this.remoteEditRowStillProjected(target);
  }

  /** Last-instant proof that this pending Codex draft still owns its exact selection. */
  renameCodexOnPeerStillCurrent(submission: Extract<SidebarAction, { type: "rename-codex-remote" }>): boolean {
    if (!this._visible || this._focus !== "form") return false;
    if (this.formKind !== "edit") return false;
    if (this.pendingRename?.requestId !== submission.requestId) return false;
    if (this.formGeneration !== submission.formGeneration) return false;
    const target = this.editTarget;
    if (target?.kind !== "remote-codex" || target.retired) return false;
    if (target.hostId !== submission.hostId || target.hostRunId !== submission.hostRunId) return false;
    if (target.rowId !== submission.rowId || target.backend !== submission.backend
      || target.nativeNameSelection !== submission.nativeNameSelection) return false;
    if (this.editDraft !== submission.name) return false;
    const field = this.formField;
    if (field === undefined || field.getValue() !== submission.name) return false;
    const selected = this.currentEntry()?.remote;
    return selected?.hostId === target.hostId && selected.hostRunId === target.hostRunId
      && selected.row.id === target.rowId && this.remoteNativeEditRowStillProjected(target);
  }

  // --- Settings: ONE grouped entry whose submenus reuse the existing panes. ---

  /** One palette role's complete SGR sequence for the current appearance. */
  private paint(role: SidebarThemeRole): string {
    return `\x1b[${this.palette[role]}m`;
  }

  /**
   * The truthful status text with the harness name and each semantic VALUE
   * painted independently. The `input ` label word, the generic `agent ` label,
   * the space after a harness name, and the separator are emitted with no
   * generated sequence of their own, so they read in the pane canvas foreground
   * the row wrapper restores after every generated reset. Only finite palette
   * roles add colour.
   *
   * The plaintext is `cardStatusText`, with one exception (#1132): when the row,
   * two-cell marker included, would not fit `cols` and its label is longer than
   * the generic one, the separator gives up its leading space. A `Claude` row's
   * text after the label then starts at the same cell as an `agent` row's.
   */
  private cardStatusRuns(item: SessionStatusFacts, cols: number): string {
    const segments = cardStatusSegments(item);
    const reclaim = (segments[0]?.label.length ?? 0) > GENERIC_AGENT_LABEL.length
      && 2 + visibleWidth(cardStatusText(item)) > cols;
    return segments
      .map((segment) => {
        const label = segment.labelRole === undefined
          ? segment.label
          : `${this.paint(segment.labelRole)}${segment.label.trimEnd()}\x1b[0m `;
        return segment.role === null
          ? `${label}${segment.value}`
          : `${label}${this.paint(segment.role)}${segment.value}\x1b[0m`;
      })
      .join(reclaim ? "| " : " | ");
  }

  /**
   * The same honest count facts as `cardBackgroundText`, with ONLY the VALUE
   * painted. The `bg tasks ` / `shells ` labels and the ` | ` separator carry no
   * generated sequence of their own; an observed number takes its activity band,
   * an `unknown` value the shared dim `statusUnknown` role, and a declared
   * not-applicable word stays on the neutral canvas. Stripping the finite palette
   * sequences reproduces `cardBackgroundText` byte for byte.
   */
  private cardBackgroundRuns(item: SessionStatusFacts): string {
    return cardBackgroundSegments(item)
      .map((segment) => segment.role === null
        ? `${segment.label}${segment.value}`
        : `${segment.label}${this.paint(segment.role)}${segment.value}\x1b[0m`)
      .join(" | ");
  }

  /**
   * The count row's leading spacer. The two-cell indent is presentation, not a
   * fixed field: when the pane leaves less room (for example the scrollbar lane
   * reserves one column), keep the complete labelled row in the available text
   * columns by reducing only that blank prefix. It never removes a label or
   * value, wraps the row, or alters the count text itself.
   */
  private cardBackgroundLine(item: SessionStatusFacts, cols: number): string {
    const text = this.cardBackgroundRuns(item);
    // Only the production wide list widths adapt: 35 without the lane and 34
    // with it. Narrow overlay panes keep the existing two-cell marker and
    // ellipsis behavior rather than moving the count row into the activity shape.
    const indent = cols >= 34 ? Math.min(2, Math.max(0, cols - visibleWidth(text))) : 2;
    return `${" ".repeat(indent)}${text}`;
  }

  /**
   * #822: the card's callback line, directly under the background counts and at
   * their indent, or nothing when the row has no such state. The `callbacks ` label
   * stays on the neutral canvas like every card label; only the value takes the
   * same `statusError` role as `error` and a 7+ activity count. A pause the user
   * chose (#1060) is not a fault, so its value takes the quiet `statusIdle` role.
   */
  private cardCallbackLine(value: unknown, cols: number): string | undefined {
    const state = callbackDeliveryOf(value);
    if (state === undefined) return undefined;
    return wrapRow(`  callbacks ${this.paint(state.state === "paused" ? "statusIdle" : "statusError")}${nativeCallbackDeliveryCardValue(state)}\x1b[0m`, cols);
  }

  /**
   * #912: the flagged row's dedicated Retry affordance row, or nothing for every
   * row Main did not flag. The literal word `Retry` leads so a narrow pane's
   * truncation can never hide the offer, and the row's own first activity line —
   * the bounded failure reason Main already put on the row — is appended only
   * when the card is collapsed and would otherwise draw no reason at all, so the
   * reason is stated exactly once at every expansion. It is one row of pure item
   * state: a pending request, a notice, or a focus change never changes it.
   */
  private cardRetryLines(item: SidebarItem, cols: number): string[] {
    if (!offersNativeRowRetry(item)) return [];
    const lines = [wrapRow(nativeRowRecoveryWords(item).affordance, cols)];
    // A collapsed card draws no activity rows, so the failure reason this action
    // acts on gets its OWN bounded row: a narrow pane may truncate either row,
    // but the action label can never consume the reason.
    const reason = this.collapsedItemIds.has(item.id) ? rowFailureReason(item) : undefined;
    if (reason !== undefined) {
      lines.push(item.unavailable === true
        ? renderNativeRestoreFailure(reason, cols, "  ")
        : wrapRow(`  ${sanitizeBounded(reason, ACTIVITY_INPUT_MAX_CODEPOINTS)}`, cols));
    }
    return lines;
  }

  /**
   * One painted scrollbar cell: a single terminal column carrying exactly one
   * generated role sequence between explicit resets, so it composes with the
   * row it is appended to and never leaks a style past its own cell.
   */
  private scrollbarCell(glyph: string, role: SidebarThemeRole): string {
    return `\x1b[0m${this.paint(role)}${glyph}\x1b[0m`;
  }

  /**
   * Give every row this pane drew the appearance's explicit foreground while
   * leaving the background on the terminal default, like Pi's canvas-free chat
   * viewport.
   *
   * The palette's `canvas` is the host's OWN foreground/default pair. Without an
   * explicit foreground, a Light black `scrollbarThumb` glyph on a dark terminal or
   * a Dark grey status line on a light one can be unreadable. The background is
   * deliberately SGR 49 (terminal default), never a forced black or white
   * whole-pane fill. Applying the canvas here covers exactly the rows this
   * renderer produced: every escape sequence in them is generated by this module
   * (entry text passes through `sanitizeCellText`, which strips controls), so
   * restoring the canvas after each generated row reset keeps the whole padded
   * row inside one finite, allowlisted pair. A restyled content row therefore
   * ends on that canvas rather than on a bare reset (a blank padding row closes
   * its canvas cells with a reset). Either way the compositor's own row wrapper
   * closes every host pane row with an explicit reset, so the style stops at the
   * pane edge instead of bleeding into the next cell.
   *
   * Blank padding rows are padded to the pane width so the host's foreground
   * stays continuous without changing the terminal's own background.
   *
   * This styles HOST-owned rows only. The native child's cells, the outer
   * header, the pane divider, and every child process are untouched, and no
   * terminal query, detection, or configuration write is involved.
   */
  private withPaneCanvas(lines: readonly string[], cols: number): string[] {
    const ground = `\x1b[0m\x1b[${this.palette.canvas}m`;
    return lines.map((line) => {
      if (line === "") return `${ground}${" ".repeat(Math.max(0, cols))}\x1b[0m`;
      const styled = line.split("\x1b[0m").join(ground);
      return styled.startsWith(ground) ? styled : `${ground}${styled}`;
    });
  }

  /** The host's current appearance choice; never Pi's saved theme. */
  get currentTheme(): SidebarThemeId {
    return this.themeId;
  }

  /**
   * The palette matching `currentTheme`. Roles are a closed set and every
   * value is an SGR parameter string, so a later sidebar-owned surface (the
   * roster scrollbar lane) can restyle itself from the SAME finite seam.
   */
  get themePalette(): SidebarPalette {
    return this.palette;
  }

  /** True when at least one grouped Settings entry point is available. */
  private settingsEntryAvailable(): boolean {
    return this.settingsAvailable || this.hostResourcesAvailable || this.peerUiSnapshot !== undefined
      || this.reviewSettingsHost !== undefined || this.loggingSettings !== undefined;
  }

  /** The current resources request, if this pane still owns it. */
  get hostResourcesRequest(): { readonly requestId: number; readonly target: SidebarHostResourcesTarget } | undefined {
    const view = this.hostResourcesView;
    return view === undefined ? undefined : { requestId: view.requestId, target: view.target };
  }

  private remoteHostResourcesHost(
    target: Extract<SidebarHostResourcesTarget, { kind: "remote" }>,
  ): PeerUiHost | undefined {
    if (target.hostRunId === null) return undefined;
    const host = this.peerUiSnapshot?.hosts?.find((candidate) => candidate.id === target.hostId);
    return host !== undefined && host.state === "connected"
      && (host.roster.hostRunId ?? null) === target.hostRunId && host.fingerprint === target.fingerprint
      ? host : undefined;
  }

  private remoteHostResourcesTargetCurrent(
    target: Extract<SidebarHostResourcesTarget, { kind: "remote" }>,
    allowRefreshing = false,
  ): boolean {
    const host = this.remoteHostResourcesHost(target);
    if (host === undefined) return false;
    return allowRefreshing || (host.roster.state === "current" && host.roster.rows !== null
      && host.discoveryRefreshing !== true);
  }

  /**
   * Late completions are accepted only for the same open local/remote target.
   * `allowRefreshing` admits the coordinator's transient stale snapshot while
   * this request's own resync is in flight; Main still proves the fresh result.
   */
  isHostResourcesRequestCurrent(
    requestId: number,
    target: SidebarHostResourcesTarget,
    allowRefreshing = false,
  ): boolean {
    const view = this.hostResourcesView;
    if (view === undefined || view.requestId !== requestId || view.retired === true
      || (allowRefreshing && view.status !== "loading")
      || this.formKind !== "host-resources" || !this._visible) return false;
    if (view.target.kind !== target.kind) return false;
    if (target.kind === "local") return view.target.kind === "local";
    return view.target.kind === "remote"
      && view.target.hostId === target.hostId && view.target.hostRunId === target.hostRunId
      && view.target.fingerprint === target.fingerprint
      && this.remoteHostResourcesTargetCurrent(target, allowRefreshing);
  }

  /** Store one validated observation for the exact request that asked for it. */
  completeHostResourcesRefresh(requestId: number, observation: HostObservation | null): boolean {
    const view = this.hostResourcesView;
    if (view === undefined || view.status !== "loading"
      || !this.isHostResourcesRequestCurrent(requestId, view.target, true)) return false;
    const parsed = observation === null ? null : parseHostObservation(observation);
    if (observation !== null && parsed === undefined) {
      return this.failHostResourcesRefresh(requestId, "Host observation was invalid; no resource values were shown");
    }
    view.observation = parsed;
    view.status = parsed === null ? "error" : "ready";
    view.error = parsed === null ? "Host observation unavailable" : undefined;
    view.scroll = 0;
    this.onInvalidate?.();
    return true;
  }

  /** Show a bounded failure without turning absent measurements into zero. */
  failHostResourcesRefresh(requestId: number, message: string): boolean {
    const view = this.hostResourcesView;
    if (view === undefined || view.status !== "loading"
      || !this.isHostResourcesRequestCurrent(requestId, view.target, true)) return false;
    view.observation = undefined;
    view.status = "error";
    view.error = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    view.scroll = 0;
    this.onInvalidate?.();
    return true;
  }

  /** Retire a remote target permanently for this open, even if it later returns. */
  private invalidateHostResourcesRefresh(message: string): void {
    const view = this.hostResourcesView;
    if (view === undefined || view.retired === true) return;
    view.retired = true;
    view.observation = undefined;
    view.status = "error";
    view.error = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    view.scroll = 0;
    this.onInvalidate?.();
  }

  private retireHostResourcesRequest(): void {
    const view = this.hostResourcesView;
    this.hostResourcesView = undefined;
    this.hostResourcesReturn = undefined;
    if (view !== undefined && view.requestId > 0) {
      this.emit({ type: "host-resources-dismiss", requestId: view.requestId });
    }
  }

  private requestHostResourcesRefresh(): void {
    const view = this.hostResourcesView;
    if (view === undefined || view.retired === true || this.formKind !== "host-resources" || !this._visible) return;
    if (view.target.kind === "remote" && !this.remoteHostResourcesTargetCurrent(view.target)) {
      this.invalidateHostResourcesRefresh("Remote host observation unavailable; reopen Host resources");
      return;
    }
    const requestId = this.nextRequestId++;
    view.requestId = requestId;
    view.status = "loading";
    view.observation = undefined;
    view.error = undefined;
    view.scroll = 0;
    this.emit({ type: "host-resources-refresh", requestId, target: view.target });
    this.onInvalidate?.();
  }

  /** The rows shared by the old plain renderer and the targeted screen. */
  private hostResourceWrappedRows(view: HostResourcesView, cols: number): string[] | undefined {
    // Even while loading/failing, absent facts remain explicitly unavailable;
    // no fallback zero or stale cached measurement is invented.
    const detailRows = hostResourceDisplayRows(view.status === "ready" ? view.observation : null);
    const logicalRows = [
      ...(view.status === "loading" ? ["Observing host resources…"] : []),
      ...(view.status === "error" ? [`! ${view.error ?? "Host observation unavailable"}`] : []),
      ...detailRows,
    ];
    const wrapped: string[] = [];
    for (const row of logicalRows) {
      const parts = wrapHostResourceRow(sanitizeHostResourceRow(row), cols);
      if (parts === undefined) return undefined;
      wrapped.push(...parts);
    }
    return wrapped;
  }

  private hostResourcesTransactionActive(session: ReviewSettingsSession): boolean {
    return this.hostResourcesTransaction && this.reviewSettingsSession === session
      && !session.closed && !session.lifetime.signal.aborted
      && this.formKind === "host-resources" && this._visible && this._focus === "form";
  }

  /** Resource eligibility comes from the observed owner run, never Review permissions. */
  private hostResourcesRemoteTargets(session: ReviewSettingsSession): ReviewSettingsRemoteTarget[] {
    if (!this.hostResourcesTransactionActive(session)) return [];
    return (this.peerUiSnapshot?.hosts ?? []).flatMap((host) => {
      const hostRunId = host.roster.hostRunId;
      if (host.state !== "connected" || host.roster.state !== "current" || !hostRunId
        || host.roster.rows === null || host.discoveryRefreshing === true) return [];
      return [{
        hostId: host.id,
        hostRunId,
        label: sanitizeBounded(host.label, PEER_LABEL_MAX_CODEPOINTS),
        fingerprint: host.fingerprint,
      }];
    });
  }

  /** Install one freshly observed target without closing the surrounding pane. */
  private installHostResourcesTarget(
    target: SidebarHostResourcesTarget,
    label: string,
    session: ReviewSettingsSession,
  ): boolean {
    if (!this.hostResourcesTransactionActive(session)) return false;
    const returnTo = this.hostResourcesReturn ?? { kind: "settings" as const };
    this.retireHostResourcesRequest();
    this.hostResourcesReturn = returnTo;
    this.hostResourcesView = {
      target,
      label: sanitizeBounded(label, PEER_LABEL_MAX_CODEPOINTS),
      requestId: 0,
      status: "loading",
      scroll: 0,
    };
    this.formError = undefined;
    this.noticeError = undefined;
    this._focus = "form";
    this.requestHostResourcesRefresh();
    this.onInvalidate?.();
    return true;
  }

  /** One target in the shared targeted loop; a real switch re-enters this method. */
  private async openHostResourcesTarget(
    target: SidebarHostResourcesTarget,
    label: string,
    open: TargetedReviewSettingsOpen,
    session: ReviewSettingsSession,
  ): Promise<boolean> {
    if (!this.installHostResourcesTarget(target, label, session)) return false;
    while (this.hostResourcesTransactionActive(session) && !open.signal.aborted) {
      let result: string | undefined;
      try {
        result = await this.showHostResourcesScreen(session);
      } catch {
        if (this.hostResourcesTransactionActive(session)) {
          this.reviewSettingsNotify(session, "Host resources could not be opened", "error");
        }
        return false;
      }
      if (!this.hostResourcesTransactionActive(session) || open.signal.aborted || result !== "target") return false;
      // The picker belongs to the same targeted loop as Review settings. It
      // re-proves the exact route before reporting a real switch; cancelling
      // or choosing the current host simply shows this resource screen again.
      this.hostResourcesPickerActive = true;
      let switched = false;
      try {
        switched = await open.targetControl.requestSwitch(false);
      } finally {
        // A superseded open may settle after a newer resource session has
        // started; its cleanup must not clear the newer session's picker fence.
        if (this.reviewSettingsSession === session) this.hostResourcesPickerActive = false;
      }
      if (!this.hostResourcesTransactionActive(session) || open.signal.aborted) return false;
      if (switched === true) return true;
    }
    return false;
  }

  /** The resource screen's Host row uses the same native SelectList as Review. */
  private showHostResourcesScreen(session: ReviewSettingsSession): Promise<string | undefined> {
    const ui = session.ui;
    const host = ui?.menuTuiHost;
    if (ui?.custom === undefined || host === undefined || !this.hostResourcesTransactionActive(session)) {
      return Promise.resolve(undefined);
    }
    return ui.custom((tui, theme, keybindings, done) => {
      let closed = false;
      const close = (result: string | undefined): void => {
        if (closed) return;
        closed = true;
        done(result);
      };
      const items = [{ value: "target", label: `Host: ${this.hostResourcesView?.label ?? "Local"}` }];
      const viewport = createMenuListViewport({
        host,
        theme: menuRenderTheme.selectListTheme(host, theme),
        items,
        nativeLimit: () => 1,
      });
      const pointer = createMenuListPointer(viewport);
      viewport.list.onSelect = () => close("target");
      viewport.list.onCancel = () => close("back");
      const confirmMatch = resolveMenuActionMatcher(keybindings, "tui.select.confirm");
      const cancelMatch = resolveMenuActionMatcher(keybindings, "tui.select.cancel");
      let region: NativeTextFieldRegion | undefined;
      let maxScroll = 0;
      const scrollBy = (delta: number): boolean => {
        const view = this.hostResourcesView;
        if (closed || view === undefined || view.retired === true || !this.hostResourcesTransactionActive(session)) {
          return false;
        }
        const next = Math.max(0, Math.min(maxScroll, view.scroll + delta));
        if (next === view.scroll) return false;
        view.scroll = next;
        tui.requestRender?.();
        return true;
      };
      return {
        render: (width: number, maxRows?: number): readonly string[] => {
          const view = this.hostResourcesView;
          if (view === undefined) {
            region = undefined;
            return [];
          }
          const label = `Host: ${view.label}`;
          if (items[0]?.label !== label) {
            items[0] = { value: "target", label };
            viewport.replace(items, 0);
          }
          viewport.fit(1);
          const hostLines = viewport.component.render(width);
          pointer.track(width, 0);
          const wrapped = this.hostResourceWrappedRows(view, width);
          if (wrapped === undefined) {
            region = undefined;
            return hostLines;
          }
          const detailBudget = maxRows === undefined
            ? wrapped.length
            : Math.max(0, maxRows - hostLines.length);
          maxScroll = Math.max(0, wrapped.length - detailBudget);
          view.scroll = Math.min(Math.max(0, view.scroll), maxScroll);
          const visible = wrapped.slice(view.scroll, view.scroll + detailBudget);
          const lines = [...hostLines, ...visible];
          region = lines.length === 0 ? undefined : Object.freeze({
            left: 0,
            top: 0,
            width,
            rows: lines.length,
            firstRow: 0,
            height: lines.length,
          });
          return lines;
        },
        invalidate: (): void => viewport.list.invalidate(),
        listMouseRegion: (): NativeTextFieldRegion | undefined => region,
        handleMouse: (event: TextFieldMouseEvent): TextFieldMouseResult | undefined => {
          if (closed || region === undefined || event.width !== region.width
            || event.y < 0 || event.y >= region.rows) return undefined;
          if (event.type === "wheel") {
            pointer.cancelPress();
            const delta = event.wheelDelta ?? 0;
            if (delta === 0) return { handled: true, render: false };
            const changed = scrollBy(delta > 0 ? 1 : -1);
            return { handled: true, render: changed };
          }
          if (event.type !== "press" && event.type !== "click") return undefined;
          const result = pointer.route(event);
          if (result !== undefined && result.render !== false) tui.requestRender?.();
          return result;
        },
        handleInput: (data: string): void => {
          if (closed) return;
          pointer.cancelPress();
          if (isKeyRelease(data)) return;
          if (isKeyRepeat(data) && (confirmMatch(data) || cancelMatch(data))) return;
          if (confirmMatch(data)) {
            close("target");
            return;
          }
          if (cancelMatch(data)) {
            close("back");
            if (this.hostResourcesTransactionActive(session)) this.dismissHostResourcesPane();
            return;
          }
          if (isKeyRepeat(data)) return;
          if (matchesKey(data, "up")) {
            scrollBy(-1);
            return;
          }
          if (matchesKey(data, "down")) {
            scrollBy(1);
            return;
          }
          const printable = printableOf(data);
          if (printable === "r" || printable === "R") {
            this.claimHeldAction((candidate) => {
              const key = printableOf(candidate);
              return key === "r" || key === "R";
            });
            this.requestHostResourcesRefresh();
            tui.requestRender?.();
          }
        },
      };
    });
  }

  /** Start the same targeted transaction used by Review settings, without its config editor. */
  private startHostResourcesTransaction(): void {
    let keybindings: SidebarMenuKeybindings;
    try {
      keybindings = this.reviewSettingsHost?.loadKeybindings?.() ?? defaultReviewSettingsKeybindings();
    } catch {
      keybindings = defaultReviewSettingsKeybindings("Native keybindings are unavailable; using Pi's default keys");
    }
    const menuTuiHost = createSidebarMenuTuiHost(keybindings.manager);
    const session: ReviewSettingsSession = {
      id: ++this.reviewSettingsSequence,
      closed: false,
      lifetime: new AbortController(),
      keybindings,
      matchesCancel: resolveMenuActionMatcher(keybindings.manager, "tui.select.cancel"),
      matchesConfirm: resolveMenuActionMatcher(keybindings.manager, "tui.select.confirm"),
      screenSequence: 0,
      screen: undefined,
      text: undefined,
      sections: [],
      noticesSinceScreen: [],
      ui: undefined,
      draft: undefined,
      leave: undefined,
    };
    this.hostResourcesTransaction = true;
    this.hostResourcesPickerActive = false;
    this.reviewSettingsSession = session;
    this.reviewSettingsCandidate = undefined;
    this.reviewSettingsScreenDisplay = undefined;
    this.settingsPaneReturn = true;
    this.formError = undefined;
    this.settingsReturnNotice = undefined;
    this._focus = "form";
    if (keybindings.notice !== undefined) this.reviewSettingsNotify(session, keybindings.notice, "warning");
    const ui = createSidebarReviewSettingsUi({
      custom: (factory) => this.reviewSettingsCustom(session, factory),
      editText: (request) => this.reviewSettingsEditText(session, request),
      notify: (message, type) => this.reviewSettingsNotify(session, message, type),
      menuTuiHost,
    });
    session.ui = ui;
    const signal = session.lifetime.signal;
    const opened = runTargetedReviewSettings({
      ui,
      signal,
      localLabel: "Local",
      pickerTitle: "Host resources: host",
      remoteTargets: () => this.hostResourcesRemoteTargets(session),
      openLocal: (open) => this.openHostResourcesTarget({ kind: "local" }, "Local", open, session),
      openRemote: (target) => {
        const resourceTarget: Extract<SidebarHostResourcesTarget, { kind: "remote" }> = {
          kind: "remote",
          hostId: target.hostId,
          hostRunId: target.hostRunId,
          fingerprint: target.fingerprint ?? null,
        };
        if (!this.remoteHostResourcesTargetCurrent(resourceTarget)) return undefined;
        return (open) => this.openHostResourcesTarget(resourceTarget, target.label, open, session);
      },
    });
    void opened.then(
      () => this.finishHostResourcesTransaction(session),
      () => {
        if (this.hostResourcesTransactionActive(session)) {
          this.reviewSettingsNotify(session, "Host resources could not be opened", "error");
        }
        this.finishHostResourcesTransaction(session);
      },
    );
    this.onInvalidate?.();
  }

  private finishHostResourcesTransaction(session: ReviewSettingsSession): void {
    if (this.reviewSettingsSession !== session) return;
    const results = session.noticesSinceScreen;
    const result = [...results].reverse().find((notice) => notice.type === "error") ?? results.at(-1);
    const owned = this.hostResourcesTransactionActive(session);
    this.hostResourcesTransaction = false;
    this.hostResourcesPickerActive = false;
    this.abortReviewSettings();
    if (!owned) {
      if (this.formKind === "host-resources") this.formKind = undefined;
      return;
    }
    if (this.settingsEntryAvailable()) {
      this.returnToSettingsMenu();
      this.settingsReturnNotice = result;
    } else {
      this.settingsPaneReturn = false;
      this.formKind = undefined;
      this._focus = "sidebar";
    }
    this.onInvalidate?.();
  }

  private openHostResourcesPane(
    target: SidebarHostResourcesTarget,
    label: string,
    returnTo: { readonly kind: "settings" | "roster"; readonly settingsPaneReturn?: boolean },
  ): void {
    if (!this._visible) {
      this._visible = true;
      this.emit({ type: "visibility", visible: true });
    }
    if (this.hostResourcesTransaction) {
      this.hostResourcesTransaction = false;
      this.hostResourcesPickerActive = false;
      this.abortReviewSettings();
    }
    this.forgetDisplayedRoster();
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.pendingSavedOpen = undefined;
    this.themePane.forgetDisplay();
    this.themePane.clearPending();
    this.editTarget = undefined;
    this.settingsDisplay = undefined;
    this.peerDisplay = undefined;
    // Change the form first: replacing an already-open resources pane retires
    // the old request before the new view state is installed.
    if (this.formKind === "host-resources") this.retireHostResourcesRequest();
    this.formKind = "host-resources";
    this.hostResourcesReturn = returnTo;
    this.hostResourcesView = {
      target,
      label: sanitizeBounded(label, PEER_LABEL_MAX_CODEPOINTS),
      requestId: 0,
      status: "loading",
      scroll: 0,
    };
    this.formError = undefined;
    this.noticeError = undefined;
    this._focus = "form";
    this.onInvalidate?.();
    this.startHostResourcesTransaction();
  }

  /** Dismiss only the resources view and restore its actual origin. */
  private dismissHostResourcesPane(): void {
    const returnTo = this.hostResourcesReturn ?? { kind: "roster" as const };
    this.abandonForm();
    if (returnTo.kind === "settings" && this.settingsEntryAvailable()) {
      this.returnToSettingsMenu();
      return;
    }
    this.settingsPaneReturn = false;
    this._focus = "sidebar";
    this.onInvalidate?.();
  }

  private scrollHostResources(delta: number): void {
    const view = this.hostResourcesView;
    if (view === undefined) return;
    view.scroll = Math.max(0, view.scroll + delta);
    this.onInvalidate?.();
  }

  /**
   * The Settings submenu's rows in their drawn order. Every row opens an
   * EXISTING pane under its EXISTING availability rule: Theme and Host
   * shortcuts require the canonical native agent directory (the same
   * `settingsAvailable` authority that gated the old Host shortcuts row), and
   * Network requires the attached peer snapshot (the same rule that gated the
   * old top-level Network row). The pending-request annotation the old Network
   * row carried stays on the Network row here, so grouping never costs
   * discoverability.
   */
  private settingsRows(): SettingsPaneRow[] {
    const rows: SettingsPaneRow[] = [];
    if (this.settingsAvailable) rows.push({ key: "theme", text: "Theme" });
    if (this.peerUiSnapshot !== undefined) {
      const pending = this.peerPendingConsentCount();
      rows.push({
        key: "network",
        text: `Network${pending > 0 ? ` (${pending} request${pending === 1 ? "" : "s"})` : ""}`,
      });
    }
    if (this.settingsAvailable) rows.push({ key: "shortcuts", text: "Host shortcuts" });
    // #653: the LOCAL review settings follow Main's port alone — never a
    // selected session, a remote row, or a child count.
    if (this.reviewSettingsHost !== undefined) rows.push({ key: "reviewSettings", text: "Review settings" });
    // Host resources is a read-only view, not another persistent settings
    // capability. Local availability is independent of optional settings;
    // remote availability follows the attached negotiated roster.
    if (this.hostResourcesAvailable || this.settingsAvailable || this.peerUiSnapshot !== undefined) {
      rows.push({ key: "hostResources", text: "Host resources" });
    }
    // Logging remains the last optional Settings entry.
    if (this.loggingSettings !== undefined) rows.push({ key: "logging", text: "Logging" });
    return rows;
  }

  /** Row identity AND drawn wording: a changed label never reuses an old map. */
  private settingsRowsSignature(rows: readonly SettingsPaneRow[]): string {
    return JSON.stringify(rows.map((row) => [row.key, row.text]));
  }

  private normalizeSettingsSelection(rows: readonly SettingsPaneRow[]): number {
    if (rows.length === 0) {
      this.settingsSelectedKey = undefined;
      return -1;
    }
    const index = rows.findIndex((row) => row.key === this.settingsSelectedKey);
    if (index >= 0) return index;
    this.settingsSelectedKey = rows[0]?.key;
    return rows.findIndex((row) => row.key === this.settingsSelectedKey);
  }

  private moveSettingsSelection(delta: number): void {
    // A queued arrow must not move the selection or dismiss a returned result
    // (#653) the Settings menu has not drawn yet; once drawn, navigation
    // dismisses it as usual.
    if (this.settingsReturnNotice !== undefined && this.settingsDisplay === undefined) return;
    const rows = this.settingsRows();
    if (rows.length === 0) return;
    const current = rows.findIndex((row) => row.key === this.settingsSelectedKey);
    const next = current < 0
      ? (delta > 0 ? 0 : rows.length - 1)
      : (current + delta + rows.length) % rows.length;
    this.settingsSelectedKey = rows[next]?.key;
    this.formError = undefined;
    this.settingsReturnNotice = undefined;
  }

  /** Opens the grouped Settings submenu. Nothing is emitted and nothing runs. */
  private openSettingsMenu(): void {
    if (!this.settingsEntryAvailable()) return;
    if (!this._visible) {
      this._visible = true;
      this.emit({ type: "visibility", visible: true });
    }
    this.forgetDisplayedRoster();
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.pendingSavedOpen = undefined;
    this.themePane.forgetDisplay();
    this.themePane.clearPending();
    this.editTarget = undefined;
    this.settingsDisplay = undefined;
    this.settingsPaneReturn = false;
    this.formKind = "settings";
    this.formError = undefined;
    this.settingsReturnNotice = undefined;
    this.noticeError = undefined;
    this._focus = "form";
    this.onInvalidate?.();
  }

  /** Leaves the Settings submenu for the roster; no action and no hiding. */
  private closeSettingsMenu(): void {
    this.settingsDisplay = undefined;
    this.settingsSelectedKey = undefined;
    // Leaving the grouped menu also drops its return routing, so a later
    // programmatic pane open never inherits a stale "back to Settings" path.
    this.settingsPaneReturn = false;
    this.formKind = undefined;
    this.formError = undefined;
    this.settingsReturnNotice = undefined;
  }

  /** Returns from a sub-pane to the Settings submenu that opened it. */
  private returnToSettingsMenu(): void {
    if (!this.settingsEntryAvailable()) {
      this.settingsPaneReturn = false;
      this._focus = "sidebar";
      this.onInvalidate?.();
      return;
    }
    this.settingsDisplay = undefined;
    this.themePane.close();
    this.formKind = "settings";
    this.formError = undefined;
    this._focus = "form";
    this.onInvalidate?.();
  }

  /**
   * A deliberate lone Escape press in a selection-only grouped pane is host UI,
   * not a possible paste opener. The paste fence parks a lone Escape as a carry
   * so a split bracketed-paste marker is still recognised, but that carry would
   * otherwise swallow the operator's NEXT Escape, and the grouped Settings chain
   * needs both (Theme -> Settings, then Settings -> roster). Only the carry that
   * a previous lone Escape parked is dropped: an active paste, or a body that is
   * already streaming, keeps its fence exactly as it is. Two consecutive lone
   * Escape presses are never a split paste marker (that marker is ESC [ 2 0 0 ~).
   */
  private unblockLoneEscape(data: string): void {
    if (this.formPasteActive) return;
    if (data !== "\x1b" || isKeyRepeat(data) || isKeyRelease(data)) return;
    if (this.formPasteCarry === "\x1b") this.formPasteCarry = "";
  }

  private handleSettingsMenuInput(data: string): void {
    if (this.activeNoticeReader("settings") !== undefined) {
      this.handleNoticeReaderInput(data, () => this.closeSettingsMenu());
      return;
    }
    // Back from the reader, a paste begun before the menu is drawn again is
    // discarded (before a lone Escape could drop a carried opener).
    if (this.discardPasteBeforeReturn(data, "settings")) return;
    // No text target: a pasted body can never open a settings pane.
    this.unblockLoneEscape(data);
    if (this.routeBracketedPaste(data)) return;
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    if (this.handleReservedToggle(data, () => this.closeSettingsMenu())) return;
    // Back from the reader, the menu acts only once drawn again and never on
    // a key held from the reader.
    if (this.consumeNoticeReaderReturn(data, "settings")) return;
    // The advertised reader key of a clipped result notice opens its reader
    // (before the inert return chord, which is the last-resort reader key).
    if (this.consumeNoticeReaderKeyClaim(data)) return;
    if (this.openNoticeReaderFromKey(data, "settings")) return;
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return;
    }
    if (this.consumeSavedActionClaim(data)) return;
    if (isKeyRelease(data)) return;
    if (matchesKey(data, "up")) {
      this.moveSettingsSelection(-1);
      this.onInvalidate?.();
      return;
    }
    if (matchesKey(data, "down")) {
      this.moveSettingsSelection(1);
      this.onInvalidate?.();
      return;
    }
    if (matchesKey(data, "escape")) {
      // Root of the grouped menu: Escape closes to the roster, exactly like a
      // form cancellation. The held key is claimed so its repeat/release can
      // neither hide the roster nor leak to the child.
      this.formEscapeClaimed = true;
      this.closeSettingsMenu();
      this._focus = "sidebar";
      this.onInvalidate?.();
      return;
    }
    if (matchesKey(data, "enter")) {
      if (isKeyRepeat(data)) return;
      this.activateSettingsRow();
      return;
    }
  }

  /** The row the current complete Settings render drew for `key`, or undefined. */
  private drawnSettingsRow(key: string): SettingsPaneRow | undefined {
    const shown = this.settingsDisplay;
    if (shown === undefined || this.formKind !== "settings" || this._focus !== "form" || !this._visible) {
      return undefined;
    }
    if (shown.signature !== this.settingsRowsSignature(this.settingsRows())) {
      return undefined;
    }
    const drawn = shown.entries.find((entry) => entry.row.key === key);
    if (drawn === undefined) return undefined;
    const current = this.settingsRows().find((row) => row.key === key);
    if (current === undefined || !sameSettingsPaneRow(current, drawn.row)) return undefined;
    return drawn.row;
  }

  private selectedSettingsRow(): SettingsPaneRow | undefined {
    const shown = this.settingsDisplay;
    if (shown === undefined || shown.selectedKey !== this.settingsSelectedKey) return undefined;
    return this.drawnSettingsRow(shown.selectedKey ?? "");
  }

  /**
   * Opens the submenu row's EXISTING pane. Keyboard Enter and a pointer press
   * both arrive with a row the last complete render actually drew, so neither
   * path duplicates an action and neither can open a pane the operator never
   * saw. Each opened pane keeps its own input ownership, defaults, actions,
   * and confirmations; only Back routing differs (it returns through Settings).
   */
  private openSettingsRowPane(row: SettingsPaneRow): void {
    switch (row.key as SettingsRowKey) {
      case "theme":
        this.openThemePane();
        return;
      case "network":
        this.settingsDisplay = undefined;
        this.openPeerMenu();
        this.settingsPaneReturn = true;
        this.onInvalidate?.();
        return;
      case "shortcuts":
        this.settingsDisplay = undefined;
        this.openHostShortcutForm();
        this.settingsPaneReturn = true;
        this.onInvalidate?.();
        return;
      case "reviewSettings":
        this.openReviewSettingsPane();
        return;
      case "logging":
        this.openLoggingForm();
        this.settingsPaneReturn = true;
        return;
      case "hostResources":
        this.settingsDisplay = undefined;
        this.openHostResourcesPane({ kind: "local" }, "Local", { kind: "settings" });
        return;
      default:
        return;
    }
  }

  private activateSettingsRow(): void {
    const row = this.selectedSettingsRow();
    if (row === undefined) {
      // Nothing opens from a menu the operator was not shown. A returned
      // review-settings result already holds the notice slot (#653): it stays
      // the one notice, with its reader cue, instead of a second, stacked
      // refusal that could crowd every entry out of a minimum-height menu.
      if (this.settingsReturnNotice === undefined) this.formError = "The Settings menu changed; review it before acting";
      this.onInvalidate?.();
      return;
    }
    this.openSettingsRowPane(row);
  }

  // --- LOCAL review settings (#653): a configuration vessel only. ---

  /**
   * Ends any open LOCAL review settings (Main's shutdown seam). The pane's
   * lifetime ends first (#716), then the unsaved draft is discarded: every
   * outstanding screen/edit settles as a cancel and nothing late can save,
   * notify, or take focus.
   */
  cancelReviewSettings(): void {
    if (this.formKind !== "review-settings" && !this.hostResourcesTransaction) {
      this.abortReviewSettings();
      return;
    }
    this.formKind = undefined;
    if (this._focus === "form") this._focus = "sidebar";
    this.onInvalidate?.();
  }

  /**
   * Opens the review-settings pane and asks Main to run the ONE shared
   * persisted settings transaction over this pane's own UI. Entered only from
   * a drawn Settings row; its Back routing returns through Settings. Main also
   * receives this pane's lifetime signal (#716), which `abortReviewSettings`
   * ends before it settles anything, so a requester that opens more than the
   * LOCAL target can cancel its own late work.
   */
  private openReviewSettingsPane(): void {
    const host = this.reviewSettingsHost;
    if (host === undefined) return;
    this.settingsDisplay = undefined;
    this.disposeFormField();
    let keybindings: SidebarMenuKeybindings;
    try {
      keybindings = host.loadKeybindings?.() ?? defaultReviewSettingsKeybindings();
    } catch {
      keybindings = defaultReviewSettingsKeybindings("Native keybindings are unavailable; using Pi's default keys");
    }
    const menuTuiHost = createSidebarMenuTuiHost(keybindings.manager);
    const session: ReviewSettingsSession = {
      id: ++this.reviewSettingsSequence,
      closed: false,
      lifetime: new AbortController(),
      keybindings,
      matchesCancel: resolveMenuActionMatcher(keybindings.manager, "tui.select.cancel"),
      matchesConfirm: resolveMenuActionMatcher(keybindings.manager, "tui.select.confirm"),
      screenSequence: 0,
      screen: undefined,
      text: undefined,
      sections: [],
      noticesSinceScreen: [],
      ui: undefined,
      draft: undefined,
      leave: undefined,
    };
    this.formKind = "review-settings";
    this.reviewSettingsSession = session;
    this.reviewSettingsCandidate = undefined;
    this.settingsPaneReturn = true;
    this.formError = undefined;
    this.settingsReturnNotice = undefined;
    this._focus = "form";
    if (keybindings.notice !== undefined) this.reviewSettingsNotify(session, keybindings.notice, "warning");
    const ui = createSidebarReviewSettingsUi({
      custom: (factory) => this.reviewSettingsCustom(session, factory),
      editText: (request) => this.reviewSettingsEditText(session, request),
      notify: (message, type) => this.reviewSettingsNotify(session, message, type),
      sectionHelp: { section: (summary, run) => this.reviewSettingsSection(session, summary, run) },
      // #723: the ONE slot each transaction on this pane publishes its own
      // dirty predicate through, for exactly that transaction's lifetime.
      draftStatus: { attach: (isChanged) => this.attachReviewSettingsDraft(session, isChanged) },
      menuTuiHost,
    });
    session.ui = ui;
    this.onInvalidate?.();
    let opened: Promise<void>;
    try {
      opened = Promise.resolve(host.open(ui, session.lifetime.signal));
    } catch (error) {
      opened = Promise.reject(error);
    }
    void opened.then(
      () => this.finishReviewSettings(session),
      () => {
        this.reviewSettingsNotify(session, "Review settings could not be opened", "error");
        this.finishReviewSettings(session);
      },
    );
  }

  /** The transaction ended on its own (Save, Cancel, root Escape, or failure). */
  private finishReviewSettings(session: ReviewSettingsSession): void {
    // An open that was already closed (hidden, toggled, superseded, shut down)
    // never returns focus or shows a late result.
    if (this.reviewSettingsSession !== session) return;
    const results = session.noticesSinceScreen;
    const result = [...results].reverse().find((notice) => notice.type === "error") ?? results.at(-1);
    const owned = this._visible && this._focus === "form" && this.formKind === "review-settings";
    this.abortReviewSettings();
    if (!owned) {
      if (this.formKind === "review-settings") this.formKind = undefined;
      return;
    }
    this.returnToSettingsMenu();
    this.settingsReturnNotice = result;
    this.onInvalidate?.();
  }

  /** Close the open: settle everything outstanding as a cancel. Idempotent. */
  private abortReviewSettings(): void {
    const session = this.reviewSettingsSession;
    if (session === undefined) return;
    this.reviewSettingsPointer = undefined;
    this.reviewSettingsSession = undefined;
    // Issue #716: the pane's lifetime ends BEFORE any outstanding screen or edit
    // settles, so late requester work (a picker, a confirmation, a target load)
    // sees the cancellation first and can neither start the next open nor act on
    // this closed pane. AbortController signals once; a second close is a no-op
    // above. Nothing is saved, discarded, or rewritten by this alone.
    session.lifetime.abort();
    // A suspended screen or edit (#723) is put back first, so it settles as a
    // cancel below like any other; the leave confirmation itself settles No.
    const leave = session.leave;
    if (leave !== undefined) {
      const confirmation = session.screen !== undefined && session.screen.id === leave.screenId ? session.screen : undefined;
      if (confirmation !== undefined) session.screen = undefined;
      this.restoreReviewSettingsLeave(session, leave, "close");
      confirmation?.settle(undefined);
    }
    session.draft = undefined;
    this.reviewSettingsCandidate = undefined;
    this.reviewSettingsScreenDisplay = undefined;
    session.closed = true;
    const text = session.text;
    session.text = undefined;
    if (text !== undefined) {
      if (text.fieldGeneration === this.formGeneration) this.disposeFormField();
      text.settle(undefined);
    }
    const screen = session.screen;
    session.screen = undefined;
    screen?.settle(undefined);
    this.formPasteActive = false;
    this.formPasteCarry = "";
  }

  // --- Left-bar leave of the review-settings pane (#723). ---

  /**
   * The pane's single `settingsDraftStatus` slot: the running transaction's own
   * dirty predicate, held only while that transaction runs on this open.
   */
  private attachReviewSettingsDraft(session: ReviewSettingsSession, isChanged: () => boolean): () => void {
    if (session.closed || this.reviewSettingsSession !== session || typeof isChanged !== "function") return () => undefined;
    const registration = { isChanged };
    session.draft = registration;
    return (): void => {
      if (session.draft === registration) session.draft = undefined;
    };
  }

  /**
   * Whether leaving now would lose anything the operator staged or typed: text
   * typed into the open field and never submitted (the field's current text
   * against its own opening text), or the transaction's ONE dirty comparison
   * over the shared draft. Without a registered comparison, or when either
   * check cannot answer, the open is treated as changed (fail closed).
   */
  private reviewSettingsHasUnsavedChanges(session: ReviewSettingsSession): boolean {
    const text = session.text;
    const field = this.formField;
    if (text !== undefined && field !== undefined && text.fieldGeneration === this.formGeneration) {
      try {
        if (text.opening === undefined || field.getText() !== text.opening) return true;
      } catch {
        return true;
      }
    }
    const draft = session.draft;
    if (draft === undefined) return true;
    try {
      return draft.isChanged() !== false;
    } catch {
      return true;
    }
  }

  /**
   * A left-bar click on a drawn roster entry while Review settings own the
   * right-hand pane. The left-bar Settings row (the row this pane belongs to)
   * changes nothing, whichever row holds the highlight; every other actionable
   * entry leaves. A clean open leaves at once; a changed one shows the shared
   * discard confirmation over the suspended screen or edit first. A click that
   * lands while the transaction is between screens (loading, or a Save in
   * flight), during a streaming paste, or while a leave confirmation is already up acts
   * on nothing.
   */
  private leaveReviewSettingsForRosterClick(clicked: SidebarEntry): boolean {
    if (clicked.kind === "settings") return true;
    const session = this.reviewSettingsSession;
    if (session === undefined || session.closed) return false;
    if (session.leave !== undefined) return true;
    if (session.screen === undefined && session.text === undefined) return false;
    // A paste still streaming into the open screen or field is never split
    // between it and a confirmation. (A carried lone Escape is no paste.)
    if (this.formPasteActive) return false;
    if (!this.reviewSettingsHasUnsavedChanges(session)) {
      this.closeReviewSettingsForRosterLeave();
      return this.activateClickedRosterEntry(clicked);
    }
    const ui = session.ui;
    if (ui === undefined) return false;
    this.openReviewSettingsLeave(session, ui, clicked);
    return true;
  }

  /** Close the review-settings pane to the roster: the open ends and its draft is discarded. */
  private closeReviewSettingsForRosterLeave(): void {
    this.closeSettingsMenu();
    this._focus = "sidebar";
    this.onInvalidate?.();
  }

  /**
   * Suspend the current screen or edit in place and show the shared discard
   * confirmation on the pane's own screen host. A No (or any other non-Yes
   * end) restores the suspended state in the same act as the answer (see
   * {@link restoreReviewSettingsLeave}); a Yes keeps it suspended until
   * {@link finishReviewSettingsLeave} has re-proved the leave and either
   * committed or refused it.
   */
  private openReviewSettingsLeave(session: ReviewSettingsSession, ui: UiContext, clicked: SidebarEntry): void {
    const leave: ReviewSettingsLeave = {
      clicked,
      rosterSignature: this.rosterSignature(),
      screen: session.screen,
      text: session.text,
      notices: session.noticesSinceScreen,
      formError: this.formError,
      // Only a reader that still belongs to the suspended screen or edit is
      // set aside with it (scroll position included), so the confirmation's
      // own anchor can neither clear nor consume it. Any return fence is
      // rebuilt for the restored view, never carried over: it may still name
      // a screen the operator has since navigated away from.
      reader: this.activeNoticeReader("review-settings"),
      screenId: undefined,
      accepted: false,
    };
    session.leave = leave;
    session.screen = undefined;
    session.text = undefined;
    session.noticesSinceScreen = [];
    this.formError = undefined;
    this.noticeReader = undefined;
    this.noticeReaderOffer = undefined;
    this.noticeReaderReturn = undefined;
    this.reviewSettingsPointer = undefined;
    this.reviewSettingsCandidate = undefined;
    this.reviewSettingsScreenDisplay = undefined;
    this.reviewSettingsViewRevision += 1;
    let confirmed: Promise<boolean>;
    try {
      confirmed = confirmReviewSettingsLeave(ui);
    } catch (error) {
      confirmed = Promise.reject(error);
    }
    void confirmed.then(
      (yes) => this.finishReviewSettingsLeave(session, leave, yes === true),
      () => this.finishReviewSettingsLeave(session, leave, false),
    );
    this.onInvalidate?.();
  }

  /**
   * Put the suspended screen or edit back exactly as it was.
   *
   * `"view"` returns the operator to it: its notice reader comes back at the
   * same position, and otherwise the existing reader-return fence is armed
   * (afresh) for it, so until Main has written a complete frame of the
   * restored pane no key, repeat, or paste reaches it while the terminal may
   * still show the confirmation. `"close"` only hands the suspended state back
   * so the closing pane settles it as a cancel.
   */
  private restoreReviewSettingsLeave(session: ReviewSettingsSession, leave: ReviewSettingsLeave, mode: "view" | "close"): void {
    if (session.leave !== leave) return;
    session.leave = undefined;
    leave.accepted = false;
    session.screen = leave.screen;
    session.text = leave.text;
    session.noticesSinceScreen = leave.notices;
    this.formError = leave.formError;
    this.reviewSettingsPointer = undefined;
    this.reviewSettingsCandidate = undefined;
    this.reviewSettingsScreenDisplay = undefined;
    // The restored view must be written again before it authorizes anything.
    this.reviewSettingsViewRevision += 1;
    if (mode === "view" && this.reviewSettingsSession === session && !session.closed) {
      this.noticeReaderOffer = undefined;
      this.noticeReader = leave.reader;
      // A fresh return fence for exactly the view now restored (its reader,
      // if one was open, shares that anchor).
      const fenceKey = this.currentNoticeAnchor("review-settings")?.key;
      this.noticeReaderReturn = fenceKey === undefined ? undefined : {
          owner: "review-settings",
          key: fenceKey,
          ...(leave.reader === undefined ? {} : { reader: leave.reader }),
          presented: false,
          cancelOnly: false,
          frame: undefined,
          freshKeys: new Set(),
          discardingPaste: this.formPasteActive || this.formPasteCarry.length > 0,
        };
    }
    if (this.reviewSettingsSession === session) this.onInvalidate?.();
  }

  /**
   * Answer an already displayed leave confirmation No (its screen settles; the
   * suspended state returns). A leave whose confirmation is still opening is
   * left alone: that open is the confirmation's own.
   */
  private declineReviewSettingsLeave(session: ReviewSettingsSession): void {
    const leave = session.leave;
    if (leave === undefined || leave.screenId === undefined) return;
    const confirmation = session.screen !== undefined && session.screen.id === leave.screenId ? session.screen : undefined;
    confirmation?.settle(undefined);
    this.restoreReviewSettingsLeave(session, leave, "view");
  }

  /**
   * The leave confirmation ended. A No, a cancel, a closed pane, or a failure
   * has already restored the suspended state (or restores it here). A Yes has
   * kept it suspended, so nothing could reach it meanwhile; it leaves only
   * when, at this moment, the same open is still on screen and the clicked
   * entry is still the same current roster entry. It then discards (never
   * saves) and performs that entry's action once; otherwise the operator is
   * returned to the suspended screen or edit, fenced as on a No.
   */
  private finishReviewSettingsLeave(session: ReviewSettingsSession, leave: ReviewSettingsLeave, yes: boolean): void {
    if (session.leave !== leave) return;
    const accepted = yes && leave.accepted;
    const current = accepted && !session.closed && this.reviewSettingsSession === session
      && this._visible && this._focus === "form" && this.formKind === "review-settings";
    const target = current ? this.entries.find((entry) => entry.key === leave.clicked.key) : undefined;
    const valid = target !== undefined && sameSidebarEntry(target, leave.clicked)
      && (leave.clicked.kind !== "remote" || this.rosterSignature() === leave.rosterSignature);
    if (!valid) {
      this.restoreReviewSettingsLeave(session, leave, "view");
      return;
    }
    this.restoreReviewSettingsLeave(session, leave, "close");
    this.closeReviewSettingsForRosterLeave();
    this.activateClickedRosterEntry(leave.clicked);
  }

  /** The sidebar's in-pane custom-screen host: ONE screen at a time, rendered by this pane. */
  private reviewSettingsCustom(session: ReviewSettingsSession, factory: MenuCustomFactory): Promise<string | undefined> {
    if (session.closed || this.reviewSettingsSession !== session) return Promise.resolve(undefined);
    // A screen the transaction opens while a leave confirmation is up (#723)
    // first answers that confirmation No, so the suspended screen is back in
    // place and is replaced exactly as it would have been without the leave.
    this.declineReviewSettingsLeave(session);
    // The leave confirmation's own screen claims the open leave here.
    const leaving = session.leave !== undefined && session.leave.screenId === undefined ? session.leave : undefined;
    const previous = session.screen;
    session.screen = undefined;
    previous?.settle(undefined);
    const carried = this.takeReviewSettingsCarried(session);
    const context = session.sections.at(-1);
    return new Promise<string | undefined>((resolve, reject) => {
      const id = ++session.screenSequence;
      if (leaving !== undefined) leaving.screenId = id;
      let settled = false;
      const settle = (result: string | undefined): void => {
        if (settled) return;
        settled = true;
        if (session.screen?.id === id) session.screen = undefined;
        if (this.reviewSettingsCandidate?.screenId === id) this.reviewSettingsCandidate = undefined;
        if (this.reviewSettingsScreenDisplay?.screenId === id) this.reviewSettingsScreenDisplay = undefined;
        // A non-Yes answer puts the suspended screen or edit back in the same
        // act (#723); a Yes keeps it suspended until the leave is re-proved.
        if (leaving !== undefined && session.leave === leaving && leaving.screenId === id) {
          if (result === "yes") leaving.accepted = true;
          else this.restoreReviewSettingsLeave(session, leaving, "view");
        }
        resolve(result);
        if (this.reviewSettingsSession === session) this.onInvalidate?.();
      };
      const tui = {
        requestRender: (): void => {
          if (settled || this.reviewSettingsSession !== session) return;
          this.reviewSettingsViewRevision += 1;
          this.onInvalidate?.();
        },
      };
      let produced: unknown;
      try {
        produced = session.keybindings.run(() => factory(tui, this.reviewSettingsTheme(), session.keybindings.manager, settle));
      } catch (error) {
        settled = true;
        reject(error);
        return;
      }
      if (settled) return;
      if (!isReviewSettingsComponent(produced)) {
        settled = true;
        reject(new Error("unsupported settings screen"));
        return;
      }
      if (session.closed || this.reviewSettingsSession !== session) {
        settle(undefined);
        return;
      }
      // A disclosure is never shortened: it is drawn whole with the screen, or
      // the screen offers no choice and the disclosure can only be read.
      const disclosureText = typeof produced.disclosure === "string" ? sanitizeCellText(produced.disclosure).trim() : "";
      const disclosure: ReviewSettingsNotice | undefined = disclosureText.length > 0
        ? { text: disclosureText, type: "warning" }
        : undefined;
      session.screen = { id, component: produced, settle, carried, context, disclosure, disclosureClipped: false, disclosureOverflow: false, revealed: false };
      this.reviewSettingsViewRevision += 1;
      try {
        if ("focused" in produced) produced.focused = true;
      } catch {
        // Focus is presentation only.
      }
      this.reviewSettingsCandidate = undefined;
      this.onInvalidate?.();
    });
  }

  /** The shared settings text seam: one shared SessionHostTextField per edit. */
  private reviewSettingsEditText(session: ReviewSettingsSession, request: SettingTextEditRequest): Promise<string | undefined> {
    if (session.closed || this.reviewSettingsSession !== session || this.formKind !== "review-settings") {
      return Promise.resolve(undefined);
    }
    // Like a new screen, a new edit first answers an open leave confirmation No (#723).
    this.declineReviewSettingsLeave(session);
    // A held list press cannot survive the pane changing shape under it (#723).
    this.reviewSettingsPointer = undefined;
    const previous = session.screen;
    session.screen = undefined;
    previous?.settle(undefined);
    const carried = this.takeReviewSettingsCarried(session);
    return new Promise<string | undefined>((resolve) => {
      let settled = false;
      const settle = (value: string | undefined): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      this.disposeFormField();
      this.formError = undefined;
      this.reviewSettingsCandidate = undefined;
      const text = {
        title: sanitizeBounded(typeof request?.title === "string" ? request.title : "", REVIEW_SETTINGS_TITLE_MAX_CODEPOINTS),
        // Only an explicit `false` hint narrows the field to one line; every
        // other settings value keeps the existing multi-line presentation.
        multiline: request?.options?.multiline !== false,
        fieldGeneration: -1,
        settle,
        carried,
        opening: undefined as string | undefined,
      };
      session.text = text;
      this.createFormField(typeof request?.currentValue === "string" ? request.currentValue : "");
      if (session.text !== text) return;
      if (this.formField === undefined) {
        session.text = undefined;
        this.reviewSettingsNotify(session, this.formError ?? "Session host field could not be opened", "error");
        this.formError = undefined;
        settle(undefined);
        this.onInvalidate?.();
        return;
      }
      text.fieldGeneration = this.formGeneration;
      try {
        text.opening = this.formField.getText();
      } catch {
        // Without an opening text every unsubmitted edit is reported changed.
        text.opening = undefined;
      }
    });
  }

  /** Submit (`value`) or cancel (`undefined`) the open settings text edit. */
  private settleReviewSettingsText(value: string | undefined): void {
    const session = this.reviewSettingsSession;
    const text = session?.text;
    if (session === undefined || text === undefined || text.fieldGeneration !== this.formGeneration) return;
    // A submitted value is a performed action: its held submit key never
    // replays into the re-shown menu, the roster, or Main.
    if (value !== undefined) this.reviewSettingsHeldActions.claim(this.formMatchesSubmit);
    session.text = undefined;
    this.disposeFormField();
    this.formError = undefined;
    text.settle(value);
    this.onInvalidate?.();
  }

  private reviewSettingsNotify(session: ReviewSettingsSession, message: unknown, type: unknown): void {
    if (session.closed || this.reviewSettingsSession !== session) return;
    // Sanitized, never shortened: a long notice is wrapped and, when the pane
    // is too short, offered whole in the notice reader.
    const text = sanitizeCellText(typeof message === "string" ? message : "").trim();
    if (text.length === 0) return;
    const notice: ReviewSettingsNotice = { text, type: type === "warning" || type === "error" ? type : "info" };
    pushBoundedNotice(session.noticesSinceScreen, notice);
    // A notice reflows the pane: a held list press is retired with it (#723).
    this.reviewSettingsPointer = undefined;
    // A restored disclosure set aside only the error that blocked it: a new
    // error takes the slot again.
    if (notice.type === "error" && session.screen !== undefined) {
      session.screen.revealed = false;
      // The menu's own stale-frame refusal predates this error: it must not win the tie.
      this.formError = undefined;
    }
    // The notice may take the pane's one slot and change the screen's or the
    // field's rows or offsets: no frame drawn before it may authorize an
    // action or a caret.
    if (session.screen !== undefined || session.text !== undefined) this.reviewSettingsViewRevision += 1;
    this.onInvalidate?.();
  }

  /**
   * The shared section-help port: `summary` is the contextual notice of every
   * screen opened while `run` runs; settling it restores the enclosing
   * section's help. Never stacks or replays a notice.
   */
  private async reviewSettingsSection<T>(session: ReviewSettingsSession, summary: unknown, run: () => Promise<T>): Promise<T> {
    const text = sanitizeCellText(typeof summary === "string" ? summary : "").trim();
    if (session.closed || this.reviewSettingsSession !== session || text.length === 0) return await run();
    const frame: ReviewSettingsNotice = { text, type: "info" };
    session.sections.push(frame);
    try {
      return await run();
    } finally {
      const index = session.sections.lastIndexOf(frame);
      if (index >= 0) session.sections.splice(index);
    }
  }

  /**
   * Opens the next screen or edit's action scope: the notices reported since
   * the previous one (or since the open, for the first) become its carried
   * result, and a fresh scope starts.
   */
  private takeReviewSettingsCarried(session: ReviewSettingsSession): readonly ReviewSettingsNotice[] {
    const carried = session.noticesSinceScreen;
    session.noticesSinceScreen = [];
    return carried;
  }

  /**
   * The ONE notice the pane shows: the latest action's result or pane error
   * first, then the section help. A screen's disclosure replaces everything
   * but an error (and that too once revealed). `whole` marks the pane's own
   * error and a disclosure, which are never shortened.
   */
  private reviewSettingsSlot(
    session: ReviewSettingsSession,
    screen: ReviewSettingsSession["screen"],
    paneMessages: readonly ReviewSettingsNotice[],
  ): ReviewSettingsSlot | undefined {
    const result = pickReviewSettingsNotice([...(screen?.carried ?? []), ...session.noticesSinceScreen, ...paneMessages]);
    const disclosure = screen?.disclosure;
    if (disclosure !== undefined && (screen?.revealed === true || result?.type !== "error")) {
      return { notice: disclosure, whole: true, disclosure: true };
    }
    if (result !== undefined) return { notice: result, whole: paneMessages.includes(result), disclosure: false };
    // A screen keeps the section help it opened under; between screens the running section's.
    const context = screen === undefined ? session.sections.at(-1) : screen.context;
    return context === undefined ? undefined : { notice: context, whole: false, disclosure: false };
  }

  /** The rows of a slot notice that is never shortened, or undefined when it cannot wrap. */
  private reviewSettingsWholeLines(slot: ReviewSettingsSlot, cols: number): string[] | undefined {
    return slot.disclosure ? wrapNoticeLines(slot.notice.text, cols) : wrapHintLines([`! ${slot.notice.text}`], cols);
  }

  /** The closed sidebar palette as the settings screens' theme: generated SGR only. */
  private reviewSettingsTheme(): MenuTheme {
    return {
      fg: (color: string, text: string): string => {
        const role = REVIEW_SETTINGS_THEME_ROLES.get(color);
        return role === undefined ? text : `${this.paint(role)}${text}\x1b[0m`;
      },
      bold: (text: string): string => `\x1b[1m${text}\x1b[0m`,
    };
  }

  /**
   * True only when Main reported the actual write of the CURRENT frame of this
   * screen: same open, same screen, no view change since it was drawn, and the
   * writer's receipt for exactly that token.
   */
  private reviewSettingsScreenDrawn(session: ReviewSettingsSession, screenId: number): boolean {
    const shown = this.reviewSettingsCandidate;
    return shown !== undefined && shown.written && shown.sessionId === session.id && shown.screenId === screenId
      && shown.viewRevision === this.reviewSettingsViewRevision
      && this._visible && this._focus === "form" && this.reviewSettingsSurfaceActive();
  }

  /** Main's capture of the drawn review-settings frame, beside its composed frame. */
  captureReviewSettingsPresentation(): SidebarReviewSettingsPresentation | undefined {
    const candidate = this.reviewSettingsCandidate;
    // Without a screen candidate, a complete frame of the pane the notice
    // reader returned to may still be captured: its receipt only unlocks that
    // pane's input fence and never authorizes a confirming or saving action.
    if (candidate === undefined) return this.drawnNoticeReaderReturnPresentation();
    return Object.freeze({ renderToken: candidate.token, cols: candidate.cols, rows: candidate.rows });
  }

  /** True while this token is still the renderer's current complete review-settings frame. */
  isReviewSettingsRenderCurrent(renderToken: number): boolean {
    return this.reviewSettingsCandidate?.token === renderToken
      || this.drawnNoticeReaderReturnPresentation()?.renderToken === renderToken;
  }

  /** Main's actual-writer receipt for the exact review-settings frame it captured. */
  settleReviewSettingsRender(renderToken: number): boolean {
    const candidate = this.reviewSettingsCandidate;
    const returned = this.drawnNoticeReaderReturnPresentation();
    if (candidate?.token !== renderToken && returned?.renderToken !== renderToken) return false;
    if (candidate !== undefined && candidate.token === renderToken) {
      candidate.written = true;
    }
    const fence = this.noticeReaderReturn;
    if (fence !== undefined && returned?.renderToken === renderToken) {
      // The returned pane is on screen: its input fence opens (per key). A
      // written too-small fallback opens only its advertised Escape.
      fence.cancelOnly = fence.frame?.cancelOnly === true;
      fence.presented = !fence.cancelOnly;
      fence.frame = undefined;
    }
    return true;
  }


  /** Forget the drawn review-settings frame (a resize, a terminal handoff, or a covering pane). */
  invalidateReviewSettingsPresentation(): void {
    this.reviewSettingsCandidate = undefined;
    this.reviewSettingsScreenDisplay = undefined;
    // Nothing on screen is known any more, so no wheel burst may claim it.
    this.reviewSettingsWheelBurst = undefined;
    // The reader cue is no longer known to be on screen, and a pane the reader
    // returned to must be presented again.
    this.noticeReaderOffer = undefined;
    if (this.noticeReaderReturn !== undefined) {
      this.noticeReaderReturn.presented = false;
      this.noticeReaderReturn.cancelOnly = false;
      this.noticeReaderReturn.frame = undefined;
      this.noticeReaderReturn.freshKeys.clear();
    }
  }

  /**
   * Input for the review-settings pane. Returns false only for a text edit,
   * which continues through the ordinary shared field path.
   */
  private handleReviewSettingsInput(data: string): boolean {
    const session = this.reviewSettingsSession;
    if (session === undefined) {
      if (this.formKind === "host-resources" && this.hostResourcesTransaction) this.dismissHostResourcesPane();
      else this.returnToSettingsMenu();
      return true;
    }
    if (this.activeNoticeReader("review-settings") !== undefined) {
      // The reader owns every key while it is open: nothing reaches the
      // screen or the field, and none of its keys is a settings action.
      this.handleNoticeReaderInput(data, () => { this.formKind = undefined; });
      return true;
    }
    if (session.text !== undefined && this.formField !== undefined) {
      // Back from the reader, a paste begun before the field is drawn again is
      // discarded; the field acts only once drawn again and never on a key
      // held from the reader; a later paste keeps its own opaque route.
      if (this.discardPasteBeforeReturn(data, "review-settings")) return true;
      if (!this.formPasteActive && !(this.formPasteCarry + data).includes(BRACKETED_PASTE_START)
        && this.consumeNoticeReaderReturn(data, "review-settings")) return true;
      if (!this.formPasteActive && this.formPasteCarry.length === 0 && !data.includes(BRACKETED_PASTE_START)) {
        // The advertised reader key of a clipped notice opens the reader; a
        // pasted chord stays text.
        if (this.consumeNoticeReaderKeyClaim(data)) return true;
        if (this.openNoticeReaderFromKey(data, "review-settings")) return true;
      }
      // A typed field is finished (submit) or cancelled before Ctrl+S: the
      // save chord is inert while it is open, and a pasted chord stays text.
      return !this.formPasteActive && this.formPasteCarry.length === 0 && matchesKey(data, "ctrl+s");
    }
    this.handleReviewSettingsScreenInput(session, data);
    return true;
  }

  // --- Read-only settings notice reader (#653). ---

  /**
   * The settings pane's current anchor: where the ONE notice it shows belongs.
   * A review-settings anchor names the open and its exact screen or edit.
   */
  private currentNoticeAnchor(owner: SettingsNoticeAnchor["owner"]): SettingsNoticeAnchor | undefined {
    const surfaceMatches = this.formKind === owner
      || (owner === "review-settings" && this.formKind === "host-resources" && this.hostResourcesTransaction);
    if (!this._visible || this._focus !== "form" || !surfaceMatches) return undefined;
    if (owner === "settings") return { owner, key: "settings" };
    const session = this.reviewSettingsSession;
    if (session === undefined) return undefined;
    const text = session.text;
    if (text !== undefined && this.formField !== undefined) return { owner, key: `${session.id}:text:${text.fieldGeneration}` };
    const screen = session.screen;
    return { owner, key: screen === undefined ? `${session.id}:between:${session.screenSequence}` : `${session.id}:screen:${screen.id}` };
  }

  /** The open reader, only while its anchor is still the pane's current one. */
  private activeNoticeReader(owner: SettingsNoticeAnchor["owner"]): SettingsNoticeReader | undefined {
    const reader = this.noticeReader;
    if (reader === undefined || reader.owner !== owner) return undefined;
    const anchor = this.currentNoticeAnchor(owner);
    if (anchor === undefined || anchor.key !== reader.key) {
      this.noticeReader = undefined;
      return undefined;
    }
    return reader;
  }

  /**
   * The reader key the pane advertises: the first candidate that no host
   * chord, no configured `tui.*` binding of the open, no Save, Confirm, or
   * Cancel, no field submit/cancel binding, and no open field's own effective
   * clear or external-editor binding claims, so taking it never shadows a
   * configured action. The Settings submenu's own keys are fixed and use
   * none of the candidates. When every candidate is claimed, the configured
   * return-to-Main chord — reserved and inert in every settings pane — is the
   * reader key, and only while a drawn reader offer advertises it.
   */
  private noticeReaderKey(owner: SettingsNoticeAnchor["owner"]): string {
    const session = owner === "review-settings" ? this.reviewSettingsSession : undefined;
    const editing = session?.text !== undefined && this.formField !== undefined;
    for (const candidate of SETTINGS_NOTICE_READER_KEYS) {
      const packet = candidate.packet;
      if (hostKeyEventType(packet, this.toggleKey) !== undefined || hostKeyEventType(packet, this.returnToMainKey) !== undefined) continue;
      if (session !== undefined) {
        if (session.matchesConfirm(packet) || session.matchesCancel(packet) || matchesKey(packet, "ctrl+s")) continue;
        if (reviewSettingsBindingClaims(session.keybindings.manager, packet)) continue;
      }
      if (editing && (this.formMatchesSubmit(packet) || this.formMatchesCancel(packet)
        || this.formFieldClaimsClearOrExternalEditor(packet))) continue;
      return candidate.key;
    }
    return this.returnToMainKey;
  }

  /** The open field's own clear/external-editor claim on a packet; a failing check claims it. */
  private formFieldClaimsClearOrExternalEditor(packet: string): boolean {
    const field = this.formField;
    if (field === undefined || typeof field.claimsClearOrExternalEditor !== "function") return false;
    try {
      return field.claimsClearOrExternalEditor(packet);
    } catch {
      return true;
    }
  }

  /** Consume the held reader key's repeat/release after it opened or closed the reader. */
  private consumeNoticeReaderKeyClaim(data: string): boolean {
    const claimed = this.noticeReaderKeyClaim;
    if (claimed === undefined) return false;
    const event = hostKeyEventType(data, claimed);
    if (event === undefined) return false;
    if (event === "repeat") return true;
    this.noticeReaderKeyClaim = undefined;
    return event === "release";
  }

  /**
   * A fresh press of the advertised reader key while the last complete render
   * offered THIS anchor's clipped notice opens the reader. Anything else is
   * left to the pane exactly as before.
   */
  private openNoticeReaderFromKey(data: string, owner: SettingsNoticeAnchor["owner"]): boolean {
    const offer = this.noticeReaderOffer;
    if (offer === undefined || offer.owner !== owner) return false;
    const key = this.noticeReaderKey(owner);
    if (hostKeyEventType(data, key) !== "press") return false;
    const anchor = this.currentNoticeAnchor(owner);
    if (anchor === undefined || anchor.key !== offer.key) return false;
    this.noticeReaderKeyClaim = key;
    if (key === this.returnToMainKey) this.claimReturnToMainChord();
    this.noticeReader = { owner, key: anchor.key, notice: undefined, offset: 0 };
    this.noticeReaderOffer = undefined;
    // A held list press cannot survive the pane being covered (#723).
    this.reviewSettingsPointer = undefined;
    // The covered screen's drawn frame no longer stands: returning needs a
    // fresh, written frame before any confirm or save.
    this.reviewSettingsCandidate = undefined;
    this.reviewSettingsScreenDisplay = undefined;
    if (owner === "review-settings") this.reviewSettingsViewRevision += 1;
    else this.settingsDisplay = undefined;
    this.onInvalidate?.();
    return true;
  }

  /** Leave the reader for the pane it covered (which must be drawn and written afresh). */
  private closeNoticeReader(): void {
    const reader = this.noticeReader;
    this.noticeReader = undefined;
    // The pane the reader covered is redrawn from scratch: a held list press
    // of the covered frame is retired with it (#723).
    this.reviewSettingsPointer = undefined;
    if (reader !== undefined) {
      this.noticeReaderReturn = {
        owner: reader.owner,
        key: reader.key,
        presented: false,
        cancelOnly: false,
        frame: undefined,
        freshKeys: new Set(),
        // A possible paste opener begun inside the reader stays opaque across Back.
        discardingPaste: this.formPasteActive || this.formPasteCarry.length > 0,
      };
    }
    if (reader?.owner === "review-settings") this.reviewSettingsViewRevision += 1;
    this.onInvalidate?.();
  }

  /**
   * The returned pane's latest complete frame while it is still the current
   * render and anchor; only Main's writer receipt for it unlocks Back.
   */
  private drawnNoticeReaderReturnPresentation(): SidebarReviewSettingsPresentation | undefined {
    const fence = this.noticeReaderReturn;
    const frame = fence?.frame;
    if (fence === undefined || frame === undefined || !frame.drawn || this.currentNoticeAnchor(fence.owner)?.key !== fence.key) return undefined;
    return Object.freeze({ renderToken: frame.renderToken, cols: frame.cols, rows: frame.rows });
  }

  /**
   * Records a complete render of the pane the reader returned to, for Main's
   * writer receipt: the screen candidate's own token when this render made
   * one, the same token for an identical redraw, otherwise a new token.
   */
  private markNoticeReaderReturnDrawn(
    owner: SettingsNoticeAnchor["owner"],
    cols: number,
    rows: number,
    lines: readonly string[],
    cancelOnly = false,
  ): void {
    const fence = this.noticeReaderReturn;
    if (fence === undefined || fence.owner !== owner || this.currentNoticeAnchor(owner)?.key !== fence.key) return;
    // Already acknowledged for this kind of frame: nothing changes.
    if (cancelOnly ? fence.cancelOnly : fence.presented) return;
    // A different kind of frame is on its way: until Main writes it, the pane
    // is fenced again (a written pane that became too small loses its keys;
    // a written fallback that became complete gains them only on receipt).
    fence.presented = false;
    fence.cancelOnly = false;
    fence.freshKeys.clear();
    const signature = lines.join("\n");
    const previous = fence.frame;
    const sameFrame = previous !== undefined && previous.cols === cols && previous.rows === rows
      && previous.signature === signature && previous.cancelOnly === cancelOnly;
    // A fallback never shares a screen candidate's token.
    const renderToken = (cancelOnly ? undefined : this.reviewSettingsCandidate?.token)
      ?? (sameFrame ? previous.renderToken : this.reviewSettingsTokenSequence++);
    fence.frame = { renderToken, cols, rows, signature, drawn: true, cancelOnly };
  }

  /**
   * A too-small frame of the pane the notice reader returned to advertises
   * Escape and is offered for a cancel-only writer receipt, so shrinking the
   * pane while reading never leaves the settings without a way back. It is
   * never a confirmation candidate and unlocks no other key or paste.
   */
  private offerNoticeReaderReturnFallback(frame: SettingsPaneFrame, cols: number, rows: number): SettingsPaneFrame {
    const fence = this.noticeReaderReturn;
    if (frame.tooSmall !== true || fence === undefined
      || (this.noticeReader !== undefined && this.noticeReader !== fence.reader)
      || this.currentNoticeAnchor(fence.owner)?.key !== fence.key) return frame;
    const hint = "esc back";
    if (rows >= 2 && cols >= visibleWidth(hint)) frame.lines[1] = wrapRow(hint, cols, this.paint("hint"));
    else if (cols >= visibleWidth(`too small | ${hint}`)) frame.lines[0] = wrapRow(`too small | ${hint}`, cols, this.paint("hint"));
    else return frame;
    this.markNoticeReaderReturnDrawn(fence.owner, cols, rows, frame.lines, true);
    return frame;
  }


  /**
   * Fences the pane the reader returned to (#653). Before that pane is drawn
   * again, every key event except a host chord is consumed: the terminal may
   * still show the reader, so nothing may submit, confirm, save, cancel, or
   * edit from it. Afterwards each key is fenced on its own: a release is
   * consumed, and a repeat passes only for a key freshly pressed on the
   * presented pane, so a key held from the reader (a held Enter) never acts,
   * whatever else is pressed meanwhile. Bracketed paste is handled by
   * {@link discardPasteBeforeReturn} and the pane's own opaque paste route.
   */
  private consumeNoticeReaderReturn(data: string, owner: SettingsNoticeAnchor["owner"]): boolean {
    const fence = this.noticeReaderReturn;
    if (fence === undefined) return false;
    if (fence.owner !== owner || this.currentNoticeAnchor(owner)?.key !== fence.key) {
      this.noticeReaderReturn = undefined;
      return false;
    }
    // A reader a declined leave restored (#723) is fenced like a returned pane.
    const restoredReader = fence.reader !== undefined && this.noticeReader === fence.reader;
    if (hostKeyEventType(data, this.toggleKey) !== undefined) return false;
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (!restoredReader) return false;
      if (!fence.presented && returnEvent === "press") this.claimReturnToMainChord();
    }
    if (!fence.presented) {
      // A lone Escape consumed here was a whole key: it never joins the next one.
      if (this.formPasteCarry === "\x1b") this.formPasteCarry = "";
      if (fence.cancelOnly && !isKeyRepeat(data) && !isKeyRelease(data) && matchesKey(data, "escape")) {
        // The written too-small fallback advertised Escape: it cancels the
        // returned pane exactly as Escape would there, and nothing else acts.
        this.formEscapeClaimed = true;
        const session = this.reviewSettingsSession;
        if (restoredReader) {
          // The fallback stands in for the reader: Escape leaves only it.
          this.closeNoticeReader();
        } else if (owner === "settings") {
          this.closeSettingsMenu();
          this._focus = "sidebar";
          this.onInvalidate?.();
        } else if (session?.text !== undefined) {
          this.settleReviewSettingsText(undefined);
        } else if (session?.screen !== undefined) {
          this.formError = undefined;
          session.screen.settle(undefined);
        } else if (this.formKind === "host-resources" && this.hostResourcesTransaction) {
          this.dismissHostResourcesPane();
        } else {
          this.returnToSettingsMenu();
        }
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

  /**
   * Discards a bracketed paste begun before the pane the reader returned to
   * was presented again, to the end of that paste: its body never reaches a
   * field or screen the operator could not see.
   */
  private discardPasteBeforeReturn(data: string, owner: SettingsNoticeAnchor["owner"]): boolean {
    const fence = this.noticeReaderReturn;
    if (fence === undefined || fence.owner !== owner || this.currentNoticeAnchor(owner)?.key !== fence.key) return false;
    if (fence.presented && !fence.discardingPaste) return false;
    if ((fence.presented || fence.cancelOnly) && !this.formPasteActive && this.formPasteCarry === "\x1b" && data === "\x1b") {
      // Two separate Escape bytes cannot continue a bracketed paste opener:
      // the second is an ordinary Escape on the presented pane.
      this.formPasteCarry = "";
      fence.discardingPaste = false;
      return false;
    }
    if (fence.cancelOnly && !this.formPasteActive && this.formPasteCarry.length === 0 && data === "\x1b") {
      // On the written fallback, which advertises Escape, a lone Escape is
      // that Escape (any paste it might begin follows the ordinary route).
      return false;
    }
    // A partial opener (even a lone ESC prefix) is retained by the paste
    // parser across the redraw; one that turns out not to be a paste is
    // cleared there, and the next genuine key takes the normal route.
    const combined = this.formPasteCarry + data;
    const pasting = this.formPasteActive || this.formPasteCarry.length > 0
      || combined.includes(BRACKETED_PASTE_START) || markerSuffixLength(combined, BRACKETED_PASTE_START) > 0;
    if (!pasting && !fence.discardingPaste) return false;
    const owned = this.routeBracketedPaste(data);
    fence.discardingPaste = this.formPasteActive || this.formPasteCarry.length > 0;
    return owned || fence.discardingPaste;
  }

  /**
   * The reader's keys: up/down and page up/down (or space) move through the
   * notice, home/end jump; a fresh Escape or reader key returns. Every other
   * key — Enter, Ctrl+S, Confirm, Cancel, a pasted body, a held repeat — is
   * consumed and does nothing. Host chords keep their usual meaning.
   */
  private handleNoticeReaderInput(data: string, beforeToggle: () => void): void {
    const reader = this.noticeReader;
    if (reader === undefined) return;
    // A reader a declined left-bar leave restored (#723) takes no key or paste
    // until Main has written a frame of it.
    const restored = this.noticeReaderReturn?.reader === reader;
    if (restored && this.discardPasteBeforeReturn(data, reader.owner)) return;
    this.unblockLoneEscape(data);
    if (this.routeBracketedPaste(data)) return;
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    if (this.consumeNoticeReaderKeyClaim(data)) return;
    if (this.handleReservedToggle(data, beforeToggle)) return;
    if (restored && this.consumeNoticeReaderReturn(data, reader.owner)) return;
    const key = this.noticeReaderKey(reader.owner);
    if (hostKeyEventType(data, key) === "press") {
      this.noticeReaderKeyClaim = key;
      if (key === this.returnToMainKey) this.claimReturnToMainChord();
      this.closeNoticeReader();
      return;
    }
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return;
    }
    if (isKeyRelease(data)) return;
    const fresh = !isKeyRepeat(data);
    if (matchesKey(data, "escape")) {
      if (fresh) {
        // Claimed so its held repeat/release cannot then leave the screen.
        this.formEscapeClaimed = true;
        // A lone Escape may also be the first chunk of a paste opener: that
        // ambiguity is carried across Back until the next chunk resolves it.
        this.closeNoticeReader();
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
    // A page is the rows the last reader frame showed (clamped when drawn).
    const page = Math.max(1, this.noticeReaderPage);
    const delta = step === -Infinity ? -page : step === Infinity ? page : step;
    reader.offset = Math.max(0, reader.offset + delta);
    this.onInvalidate?.();
  }

  /**
   * The reader frame: the anchor's ONE current notice, wrapped whole and
   * paged, with its position and keys. It draws no list, field, or caret, and
   * leaves no candidate, so nothing it shows can authorize an action.
   */
  private renderNoticeReader(
    reader: SettingsNoticeReader,
    header: string,
    notice: { readonly notice: ReviewSettingsNotice; readonly disclosure: boolean },
    cols: number,
    rows: number,
  ): SettingsPaneFrame {
    // A different current notice (not a redraw of the same one) starts at its top.
    if (reader.notice?.text !== notice.notice.text || reader.notice.type !== notice.notice.type) {
      reader.notice = notice.notice;
      reader.offset = 0;
    }
    const key = this.noticeReaderKey(reader.owner);
    const prefix = notice.disclosure || notice.notice.type === "info" ? "" : "! ";
    const wrapped = wrapNoticeLines(`${prefix}${notice.notice.text}`, cols);
    // The full footer, or — only when it would leave no row of text — a
    // compact one that still names scrolling, the position, and Escape.
    const footerFor = (first: number, last: number, compact: boolean): string[] | undefined => {
      const position = `lines ${first}-${last} of ${wrapped.length}`;
      return wrapHintLines(compact
        ? ["up/down scroll", "pgup/pgdn page", "esc back", position]
        : [
          `${this.toggleLabel} toggle`,
          "up/down pgup/pgdn scroll",
          `esc or ${key} back`,
          position,
          notice.disclosure ? "read only: answer on the screen" : "read only",
        ], cols);
    };
    // Measure the footer at its widest position text, then page the notice.
    let compact = false;
    let widest = footerFor(wrapped.length, wrapped.length, compact);
    if (widest === undefined || widest.length > rows - 2) {
      compact = true;
      widest = footerFor(wrapped.length, wrapped.length, compact);
    }
    if (widest === undefined || visibleWidth(header) > cols) return this.renderTooSmall(cols, rows);
    const page = rows - 1 - widest.length;
    if (page < 1) return this.renderTooSmall(cols, rows);
    this.noticeReaderPage = page;
    reader.offset = Math.min(reader.offset, Math.max(0, wrapped.length - page));
    const shown = wrapped.slice(reader.offset, reader.offset + page);
    const footerLines = footerFor(reader.offset + 1, reader.offset + shown.length, compact) ?? widest;
    const role = notice.disclosure ? undefined : notice.notice.type === "info" ? "secondary" : "error";
    const lines: string[] = [wrapRow(header, cols, this.paint("header"))];
    for (const line of shown) lines.push(role === undefined ? wrapRow(line, cols) : wrapRow(line, cols, this.paint(role)));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines.slice(0, Math.max(0, rows - lines.length))) lines.push(wrapRow(line, cols, this.paint("hint")));
    // A restored reader's frame is offered for the return fence's receipt (#723).
    if (this.noticeReaderReturn?.reader === reader) this.markNoticeReaderReturnDrawn(reader.owner, cols, rows, lines);
    return { lines };
  }

  /**
   * A notice clipped to `budget` rows: whole when it fits; otherwise its
   * leading rows ending with the reader cue that names the key showing it
   * whole — on the last row when the pane is wide enough, else on its own
   * rows. Returns undefined when not even the cue fits.
   */
  private clippedNoticeLines(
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

  private handleReviewSettingsScreenInput(session: ReviewSettingsSession, data: string): void {
    // Back from the reader, a paste begun before the screen is drawn again is
    // discarded (before a lone Escape could drop a carried opener).
    if (this.discardPasteBeforeReturn(data, "review-settings")) return;
    this.unblockLoneEscape(data);
    if (this.routeBracketedPaste(data)) {
      // A pasted body is opaque: it never saves, closes, toggles, or confirms.
      // Only a text-owning (focusable) screen, which keeps its own paste fence,
      // receives it.
      const screen = session.screen;
      if (screen !== undefined && "focused" in screen.component && this.reviewSettingsScreenDrawn(session, screen.id)) {
        this.runReviewSettingsScreen(session, screen, data);
      }
      return;
    }
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    if (this.handleReservedToggle(data, () => {
      if (this.formKind === "host-resources" && this.hostResourcesTransaction) this.dismissHostResourcesPane();
      else this.formKind = undefined;
    })) return;
    // Back from the reader, the screen acts only once drawn again and never
    // on a key held from the reader.
    if (this.consumeNoticeReaderReturn(data, "review-settings")) return;
    // The advertised reader key of a clipped notice opens the read-only reader
    // (before the inert return chord, which is the last-resort reader key).
    if (this.consumeNoticeReaderKeyClaim(data)) return;
    if (this.openNoticeReaderFromKey(data, "review-settings")) return;
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return;
    }
    const fresh = !isKeyRelease(data) && !isKeyRepeat(data);
    const cancel = session.matchesCancel(data);
    const screen = session.screen;
    if (screen === undefined) {
      // An answered leave (#723) still owns input until its recheck finishes:
      // a queued Cancel can neither discard nor pre-empt the accepted leave.
      if (session.leave?.accepted === true) return;
      // Loading or between screens: only a fresh cancel leaves, discarding.
      if (fresh && cancel) {
        if (matchesKey(data, "escape")) this.formEscapeClaimed = true;
        if (this.formKind === "host-resources" && this.hostResourcesTransaction) this.dismissHostResourcesPane();
        else this.returnToSettingsMenu();
      }
      return;
    }
    // The left-bar discard confirmation (#723): a physical Escape always
    // answers No, before a remapped Confirm could read it as Yes.
    if (session.leave !== undefined && session.leave.screenId === screen.id && matchesKey(data, "escape")) {
      if (fresh) {
        this.formEscapeClaimed = true;
        this.formError = undefined;
        screen.settle(undefined);
      }
      return;
    }
    // A disclosure the pane could not draw whole with its screen offered no
    // choice: Escape always answers No here (configured Cancel keys that reach
    // the pane still do too), so a way back never depends on which keys a
    // terminal or host shortcut may shadow.
    if (screen.disclosure !== undefined && screen.disclosureClipped && matchesKey(data, "escape")) {
      if (fresh) {
        this.formEscapeClaimed = true;
        this.formError = undefined;
        screen.settle(undefined);
      }
      return;
    }
    // A confirming (disclosure) screen settles a key bound to Cancel as Cancel
    // before anything else, Ctrl+S included; every other list gives Confirm
    // precedence on a shared binding, so that key still needs a written frame.
    const disclosureCancel = cancel && screen.disclosure !== undefined;
    const save = !disclosureCancel && matchesKey(data, "ctrl+s");
    const confirm = !disclosureCancel && session.matchesConfirm(data);
    if (screen.disclosure !== undefined && screen.disclosureOverflow) {
      // The pane draws this confirmation read-only (no choice shown): only a
      // fresh Cancel acts — the screen's own Cancel path answers No — and no
      // other key reaches the hidden list, so navigation, Confirm, or Save can
      // never change or take the choice that appears once the pane is larger.
      // (Escape already answered No above.)
      if (fresh && disclosureCancel) {
        this.formError = undefined;
        this.runReviewSettingsScreen(session, screen, data);
      }
      return;
    }
    // A queued key must not change a confirmation's choice after its frame was
    // revoked (a resize) or before the replacement frame is written: like
    // Confirm and Save, navigation acts only on the current written frame.
    // Cancel, Escape, and the Confirm/Save refusal paths are unchanged.
    if (screen.disclosure !== undefined && !disclosureCancel && !save && !confirm
      && !this.reviewSettingsScreenDrawn(session, screen.id)) return;
    if ((save || confirm) && !this.reviewSettingsScreenDrawn(session, screen.id)) {
      // Both the Host row and its picker require a written frame. Neither
      // belongs to the settings editor, so don't show its refusal notice.
      if (this.formKind === "host-resources") return;
      // No confirm or save from a frame the operator was not shown: it must be
      // the current view, completely drawn, and actually written by Main. A
      // new refusal takes the slot again (even over a restored disclosure),
      // and the frame it replaces can no longer authorize anything.
      if (fresh && (this.formError !== REVIEW_SETTINGS_NOT_DRAWN_NOTICE || screen.revealed)) {
        this.formError = REVIEW_SETTINGS_NOT_DRAWN_NOTICE;
        screen.revealed = false;
        this.reviewSettingsViewRevision += 1;
        this.onInvalidate?.();
      }
      return;
    }
    if (confirm && screen.disclosure !== undefined && this.reviewSettingsCandidate?.disclosed !== true) {
      // A confirming screen's disclosure must be on the written frame: an error
      // shown in its place is set aside so the next frame shows it again.
      if (fresh) {
        screen.revealed = true;
        this.formError = undefined;
        this.reviewSettingsViewRevision += 1;
        this.onInvalidate?.();
      }
      return;
    }
    // A fresh Escape is claimed so its held repeat/release cannot also leave
    // the Settings menu or reach the child after this screen closes; a fresh
    // confirm or save is claimed on the cross-focus held-action fence.
    if (fresh && cancel && !confirm && matchesKey(data, "escape")) this.formEscapeClaimed = true;
    if (fresh && save) this.reviewSettingsHeldActions.claim(REVIEW_SETTINGS_SAVE_MATCH);
    else if (fresh && confirm) this.reviewSettingsHeldActions.claim(session.matchesConfirm);
    if (fresh) this.formError = undefined;
    this.runReviewSettingsScreen(session, screen, data);
  }

  private runReviewSettingsScreen(
    session: ReviewSettingsSession,
    screen: NonNullable<ReviewSettingsSession["screen"]>,
    data: string,
  ): void {
    try {
      session.keybindings.run(() => screen.component.handleInput(data));
    } catch {
      screen.settle(undefined);
    }
    // Any forwarded input may have changed the screen's own view (selection,
    // query, scroll): no earlier frame may authorize the next action.
    this.reviewSettingsViewRevision += 1;
    if (this.reviewSettingsSession === session) this.onInvalidate?.();
  }

  /**
   * The review-settings pane: the current shared screen exactly as its own
   * component renders it, sanitized to generated SGR and clipped to the pane.
   * A screen that does not completely fit falls back to the truthful too-small
   * pane and keeps no action authority.
   *
   * The screen is rendered for the rows the pane can give it (#653), so the
   * shared lists use the pane's height instead of the popup's ten rows. The
   * ONE selected notice (see {@link ReviewSettingsSession}) is drawn whole
   * whenever the screen still renders completely in the rows it leaves;
   * otherwise the notice keeps up to half of that area, the screen gets the
   * rest, and any rows a shorter screen leaves go back to that notice. A
   * notice is never shortened: when it does not fit, its leading rows end
   * with the reader cue and the advertised key shows it whole in the
   * read-only notice reader. The
   * pane's own error is drawn whole or the pane is too small. A disclosure
   * is drawn whole with its screen; when the pane is too short for both, no
   * choice is drawn (Escape answers No), the disclosure can be read whole,
   * and the confirmation needs a larger pane.
   */
  private renderReviewSettingsPane(
    cols: number,
    rows: number,
    previous?: ReviewSettingsCandidate,
  ): SettingsPaneFrame {
    this.reviewSettingsCandidate = undefined;
    this.reviewSettingsScreenDisplay = undefined;
    const session = this.reviewSettingsSession;
    const hostResources = this.formKind === "host-resources" && this.hostResourcesTransaction;
    const header = hostResources ? " Host resources " : " Review settings (local) ";
    if (session === undefined || visibleWidth(header) > cols) return this.renderTooSmall(cols, rows);
    const screen = session.screen;
    // Only a frame that draws the screen's choices clears these below.
    if (screen !== undefined) {
      screen.disclosureClipped = true;
      screen.disclosureOverflow = screen.disclosure !== undefined;
    }
    const reader = this.activeNoticeReader("review-settings");
    const text = session.text;
    if (text !== undefined && this.formField !== undefined) {
      if (reader !== undefined) {
        const picked = this.reviewSettingsTextNotice(session, text).picked;
        if (picked !== undefined) return this.renderNoticeReader(reader, header, { notice: picked, disclosure: false }, cols, rows);
        this.noticeReader = undefined;
      }
      return this.renderReviewSettingsTextPane(session, text, header, cols, rows);
    }
    const paneError: ReviewSettingsNotice[] = this.formError === undefined ? [] : [{ text: this.formError, type: "error" }];
    let slot: ReviewSettingsSlot | undefined = this.reviewSettingsSlot(session, screen, paneError);
    if (reader !== undefined) {
      if (slot !== undefined) return this.renderNoticeReader(reader, header, slot, cols, rows);
      this.noticeReader = undefined;
    }
    const readerKey = this.noticeReaderKey("review-settings");
    const footerFor = (overflow: boolean): string[] | undefined => wrapHintLines(
      hostResources
        ? this.hostResourcesPickerActive
          ? ["esc back"]
          : ["up/down scroll", "r refresh", "esc back"]
        : [
          `${this.toggleLabel} toggle`,
          // A disclosure drawn without its list: name the key that answers No.
          ...(overflow ? ["escape go back"] : []),
          "nothing is saved until Save",
        ],
      cols,
    );
    const footerLines = footerFor(false);
    if (footerLines === undefined) return this.renderTooSmall(cols, rows);
    let wholeLines = slot?.whole === true ? this.reviewSettingsWholeLines(slot, cols) : [];
    if (wholeLines === undefined) return this.renderTooSmall(cols, rows);
    // Rows for the screen and the notice between the header and the footer.
    const area = rows - 1 - wholeLines.length - footerLines.length;
    let body: string[];
    let drawable = false;
    // True only when sanitizing kept every visible cell of every screen row, so
    // a pane column is the same column to the screen's own component (#714).
    let columnsPreserved = false;
    if (screen === undefined) {
      body = [session.screenSequence === 0
        ? hostResources ? "Loading host resources..." : "Loading local review settings..."
        : "Working..."];
    } else {
      try {
        let rendered: readonly unknown[] | undefined;
        // First the whole notice beside the screen at the smallest size it
        // renders completely in: when both fit, nothing is clipped and the
        // screen's list takes every remaining row.
        if (area >= 2 && slot !== undefined && !slot.whole) {
          const wholeRows = area - this.reviewSettingsNoticeWrapped(slot.notice, cols).length;
          if (wholeRows >= 1) {
            const trial = session.keybindings.run(() => screen.component.render(cols, wholeRows));
            if (trial.length <= wholeRows) rendered = trial;
          }
        }
        if (rendered === undefined) {
          // Otherwise the notice keeps up to half of the area (at least one
          // row: its reader cue) whenever the area has two; the screen keeps the rest.
          const reserved = area < 2 || slot === undefined || slot.whole
            ? 0
            : this.reviewSettingsNoticeFit(slot.notice, cols, Math.max(1, Math.floor(area / 2)), readerKey).lines.length;
          const maxRows = Math.max(0, area - reserved);
          rendered = session.keybindings.run(() => screen.component.render(cols, maxRows));
        }
        body = rendered.map((line) => sanitizeReviewSettingsLine(typeof line === "string" ? line : ""));
        columnsPreserved = rendered.every((line, index) => typeof line === "string"
          && visibleWidth(line) <= cols && visibleWidth(body[index] ?? "") === visibleWidth(line));
        drawable = true;
      } catch {
        // The failure is the pane's one notice; the screen keeps no authority.
        body = [];
        slot = { notice: { text: REVIEW_SETTINGS_DRAW_FAILED_NOTICE, type: "error" }, whole: true, disclosure: false };
        wholeLines = this.reviewSettingsWholeLines(slot, cols);
        if (wholeLines === undefined) return this.renderTooSmall(cols, rows);
      }
    }
    const fixed = 1 + wholeLines.length + body.length + footerLines.length;
    if (fixed > rows) {
      // A press refused between a resize and its repaint must not make the
      // pane too small when it fits without that synthetic refusal: a usable
      // screen with its notice (or reader cue), or a confirmation's read-only
      // overflow. The transient refusal yields the slot and the pane renders
      // again without the earlier frame's token; every other error, and every
      // confirm/save written-frame gate, is unchanged.
      if (drawable && this.formError === REVIEW_SETTINGS_NOT_DRAWN_NOTICE && slot !== undefined && slot.notice === paneError[0]) {
        this.formError = undefined;
        return this.renderReviewSettingsPane(cols, rows);
      }
      if (slot?.disclosure !== true || !drawable) return this.renderTooSmall(cols, rows);
      const overflow = this.renderReviewSettingsDisclosureOverflow(header, wholeLines, footerFor(true), readerKey, cols, rows);
      if (!overflow.drawn) return this.renderTooSmall(cols, rows);
      this.markNoticeReaderReturnDrawn("review-settings", cols, rows, overflow.lines);
      return { lines: overflow.lines };
    }
    let noticeLines: string[] = [];
    let drawnHeader = header;
    if (slot !== undefined && slot.whole) {
      noticeLines = wholeLines;
    } else if (slot !== undefined) {
      const fit = this.reviewSettingsNoticeFit(slot.notice, cols, rows - fixed, readerKey);
      noticeLines = fit.lines;
      if (fit.clipped) this.noticeReaderOffer = this.currentNoticeAnchor("review-settings");
      if (fit.cueInChrome) drawnHeader = this.noticeReaderChrome(header, footerLines, readerKey, cols);
    }
    const lines: string[] = [wrapRow(drawnHeader, cols, this.paint("header"))];
    const noticeRole = slot?.disclosure === true ? undefined : slot?.notice.type === "info" ? "secondary" : "error";
    for (const line of noticeLines) lines.push(noticeRole === undefined ? wrapRow(line, cols) : wrapRow(line, cols, this.paint(noticeRole)));
    const bodyTop = lines.length;
    for (const line of body) lines.push(wrapRow(line, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.paint("hint")));
    if (drawable && screen !== undefined) {
      // The choices are visible, but an error may still hold the disclosure's slot.
      screen.disclosureOverflow = false;
      screen.disclosureClipped = screen.disclosure !== undefined && slot?.disclosure !== true;
      const signature = lines.join("\n");
      const viewRevision = this.reviewSettingsViewRevision;
      this.reviewSettingsCandidate = previous !== undefined && previous.sessionId === session.id
        && previous.screenId === screen.id && previous.viewRevision === viewRevision
        && previous.cols === cols && previous.rows === rows && previous.signature === signature
        ? previous
        : {
          sessionId: session.id,
          screenId: screen.id,
          viewRevision,
          cols,
          rows,
          signature,
          token: this.reviewSettingsTokenSequence++,
          written: false,
          disclosed: screen.disclosure === undefined || slot?.disclosure === true,
        };
      // The screen's drawn rows, retained only for a component with the
      // optional native pointer seam (#714) and an unaltered column origin.
      const candidate = this.reviewSettingsCandidate;
      if (columnsPreserved && body.length > 0 && typeof screen.component.handleMouse === "function") {
        this.reviewSettingsScreenDisplay = Object.freeze({
          sessionId: session.id,
          screenId: screen.id,
          viewRevision,
          renderToken: candidate.token,
          cols,
          rows,
          disclosed: candidate.disclosed,
          region: Object.freeze({ left: 0, top: bodyTop, width: cols, rows: body.length, firstRow: 0, height: body.length }),
        });
      }
    }
    this.markNoticeReaderReturnDrawn("review-settings", cols, rows, lines);
    return { lines };
  }

  /**
   * A confirmation whose whole disclosure and choices do not fit together:
   * the disclosure's leading rows (all of it when only the list is missing),
   * then a cue saying that the pane must be larger to answer and, when it is
   * clipped, which key reads it whole. No choice, list, or candidate is drawn,
   * so this frame can never authorize Yes; Escape answers No.
   */
  private renderReviewSettingsDisclosureOverflow(
    header: string,
    wholeLines: readonly string[],
    footerLines: string[] | undefined,
    readerKey: string,
    cols: number,
    rows: number,
  ): { lines: string[]; drawn: boolean } {
    if (footerLines === undefined) return { ...this.renderTooSmall(cols, rows), drawn: false };
    const budget = rows - 1 - footerLines.length;
    if (budget < 1) return { ...this.renderTooSmall(cols, rows), drawn: false };
    let noticeLines: string[];
    let drawnHeader = header;
    const enlarge = wrapHintLines(["enlarge the pane to answer"], cols);
    if (enlarge !== undefined && wholeLines.length + enlarge.length <= budget) {
      noticeLines = [...wholeLines, ...enlarge];
    } else {
      // Even a disclosure that would just fit alone must say why no choice is
      // drawn: the cue then shares (and clips) its last row.
      const fit = this.clippedNoticeLines(wholeLines.length <= budget ? [...wholeLines, ""] : wholeLines, cols, budget, readerKey, "; enlarge the pane to answer");
      if (fit?.clipped === true) {
        noticeLines = fit.lines;
      } else {
        // The combined cue does not fit beside the disclosure: the resize hint
        // keeps its own row and the reader cue joins the chrome. Still no choice.
        const resize = enlarge !== undefined && enlarge.length < budget ? enlarge : ["resize to answer"];
        if (resize.length > budget || resize.some((line) => visibleWidth(line) > cols)) return { ...this.renderTooSmall(cols, rows), drawn: false };
        noticeLines = [...wholeLines.slice(0, budget - resize.length), ...resize];
        drawnHeader = this.noticeReaderChrome(header, footerLines, readerKey, cols);
      }
      this.noticeReaderOffer = this.currentNoticeAnchor("review-settings");
    }
    const lines: string[] = [wrapRow(drawnHeader, cols, this.paint("header"))];
    for (const line of noticeLines) lines.push(wrapRow(line, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.paint("hint")));
    return { lines, drawn: true };
  }

  /**
   * The selected notice within `budget` rows: whole when it fits; otherwise
   * its leading rows and the reader cue (`clipped`), so the advertised key
   * shows it whole. When the cue cannot take a notice row (no row is left, or
   * it is too wide), as many leading rows as fit and `cueInChrome`: the cue
   * then joins the pane's header or footer instead of taking a menu or field
   * row (see {@link noticeReaderChrome}).
   */
  private reviewSettingsNoticeFit(
    notice: ReviewSettingsNotice,
    cols: number,
    budget: number,
    readerKey: string,
  ): { lines: string[]; clipped: boolean; cueInChrome?: boolean } {
    const rowsLeft = Math.max(0, budget);
    const wrapped = this.reviewSettingsNoticeWrapped(notice, cols);
    if (wrapped.length <= rowsLeft) return { lines: wrapped, clipped: false };
    const fit = rowsLeft >= 1 ? this.clippedNoticeLines(wrapped, cols, rowsLeft, readerKey) : undefined;
    if (fit !== undefined) return fit;
    return { lines: wrapped.slice(0, rowsLeft), clipped: true, cueInChrome: true };
  }

  /**
   * The reader cue in existing chrome, never in a menu or field row: appended
   * to the pane header when it fits there (the returned header), otherwise to
   * the footer's last row, or in place of that row as a last resort.
   */
  private noticeReaderChrome(header: string, footer: string[], key: string, cols: number): string {
    let cue = `${key} read all`;
    if (visibleWidth(cue) > cols) {
      // The same key, abbreviated: nothing about which key matches changes.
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

  /** A selected (non-disclosure) notice wrapped whole to the pane width. */
  private reviewSettingsNoticeWrapped(notice: ReviewSettingsNotice, cols: number): string[] {
    return wrapNoticeLines(`${notice.type === "info" ? "" : "! "}${notice.text}`, cols);
  }

  /**
   * The ONE notice of a settings text edit: the latest action's result or the
   * field's own warning/error (error over warning over info, newest within a
   * type). `fieldOwned` marks the field's own message (drawn in the error role).
   */
  private reviewSettingsTextNotice(
    session: ReviewSettingsSession,
    text: NonNullable<ReviewSettingsSession["text"]>,
  ): { picked: ReviewSettingsNotice | undefined; fieldOwned: boolean } {
    // The field's own messages, as fresh objects so the pick below can tell them apart.
    const fieldNotice: ReviewSettingsNotice | undefined = typeof this.formNotice === "string" && this.formNotice.trim().length > 0
      ? { text: this.formNotice, type: "warning" }
      : undefined;
    const fieldError: ReviewSettingsNotice | undefined = typeof this.formError === "string" && this.formError.trim().length > 0
      ? { text: this.formError, type: "error" }
      : undefined;
    // Oldest first: the carried result, the field's notice, later results, the field's error.
    const picked = pickReviewSettingsNotice([
      ...text.carried,
      ...(fieldNotice === undefined ? [] : [fieldNotice]),
      ...session.noticesSinceScreen,
      ...(fieldError === undefined ? [] : [fieldError]),
    ]);
    return { picked, fieldOwned: picked !== undefined && (picked === fieldNotice || picked === fieldError) };
  }

  /**
   * One settings text edit in the shared field, unclipped in value; multi-line
   * unless hinted one line. Its ONE notice is {@link reviewSettingsTextNotice}:
   * it keeps the field its minimum rows — when it does not fit, its leading
   * rows end with the reader cue, or the cue joins the header or footer when
   * no notice row is left. No section help repeats here.
   */
  private renderReviewSettingsTextPane(
    session: ReviewSettingsSession,
    text: NonNullable<ReviewSettingsSession["text"]>,
    header: string,
    cols: number,
    rows: number,
  ): SettingsPaneFrame {
    const { title, multiline } = text;
    const field = this.formField;
    if (field === undefined) return this.renderTooSmall(cols, rows);
    const titleLines = wrapNoticeLines(title, cols);
    const footerLines = wrapHintLines([
      `${this.formHints.submit} done`,
      `${this.formHints.cancel} cancel`,
      // A single-line value has no newline chord to advertise.
      ...(multiline ? ["ctrl+j newline"] : []),
      `${this.formHints.externalEditor} external editor`,
      `${this.formHints.clear} clear`,
    ], cols);
    if (footerLines === undefined) return this.renderTooSmall(cols, rows);
    const { picked, fieldOwned } = this.reviewSettingsTextNotice(session, text);
    const readerKey = this.noticeReaderKey("review-settings");
    // The field keeps its minimum three rows; the notice gets the rest.
    const fit = picked === undefined
      ? undefined
      : this.reviewSettingsNoticeFit(picked, cols, rows - 1 - titleLines.length - footerLines.length - 3, readerKey);
    const noticeLines = fit?.lines ?? [];
    const fieldRows = rows - 1 - titleLines.length - noticeLines.length - footerLines.length;
    if (fieldRows < 3) return this.renderTooSmall(cols, rows);
    const frame = field.render(cols, fieldRows);
    if (!frame.cursor.visible || frame.lines.length === 0) return this.renderTooSmall(cols, rows);
    const fieldLines = labeledFieldRows(frame, Math.min(fieldRows, frame.lines.length), "", 0, cols);
    if (fieldLines === undefined) return this.renderTooSmall(cols, rows);
    if (fit?.clipped === true) this.noticeReaderOffer = this.currentNoticeAnchor("review-settings");
    const drawnHeader = fit?.cueInChrome === true ? this.noticeReaderChrome(header, footerLines, readerKey, cols) : header;
    const lines: string[] = [wrapRow(drawnHeader, cols, this.paint("header"))];
    for (const line of titleLines) lines.push(wrapRow(line, cols, this.paint("accent")));
    const noticeRole = picked?.type === "info" && !fieldOwned ? "secondary" : "error";
    for (const line of noticeLines) lines.push(wrapRow(line, cols, this.paint(noticeRole)));
    const fieldTop = lines.length;
    lines.push(...fieldLines);
    // The shared #714 caret route: this complete render's field region.
    this.captureFormTextFieldDisplay(field, frame, "", 0, fieldTop, fieldLines.length, cols, rows);
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.paint("hint")));
    this.markNoticeReaderReturnDrawn("review-settings", cols, rows, lines);
    return {
      lines,
      cursor: { column: Math.min(frame.cursor.column, cols - 1), row: fieldTop + frame.cursor.row },
    };
  }

  /** Pointer activation inside the drawn Settings submenu. */
  private activateSettingsAtFrom(
    shown: DisplayedSettingsRows | undefined,
    column: number,
    row: number,
    cols: number,
    rows: number,
  ): boolean {
    if (!this._visible || this._focus !== "form" || this.formKind !== "settings"
      || !validHitGeometry(column, row, cols, rows)) return false;
    if (shown === undefined || shown.cols !== cols || shown.rows !== rows) return false;
    const live = this.settingsDisplay;
    if (live === undefined || live.signature !== shown.signature
      || live.cols !== shown.cols || live.rows !== shown.rows) return false;
    const clicked = shown.entries.find((candidate) => candidate.paneRow === row);
    if (clicked === undefined) return false;
    const drawn = live.entries.find((candidate) => candidate.paneRow === row);
    if (drawn === undefined || !sameSettingsPaneRow(drawn.row, clicked.row)) return false;
    const current = this.drawnSettingsRow(drawn.row.key);
    if (current === undefined || !sameSettingsPaneRow(current, drawn.row)) return false;
    this.settingsSelectedKey = current.key;
    this.openSettingsRowPane(current);
    return true;
  }

  // --- Theme: the host's own appearance choice, persisted by Main. ---

  private openThemePane(): void {
    if (!this.settingsAvailable) return;
    this.formKind = "theme";
    this.formError = undefined;
    this._focus = "form";
    this.themePane.open();
    this.onInvalidate?.();
  }

  private closeThemePane(): void {
    this.themePane.close();
    this.formKind = undefined;
    this.formError = undefined;
  }

  /** Back to the Settings submenu that opened Theme, preserving its place. */
  private escapeThemePane(): void {
    this.formEscapeClaimed = true;
    this.closeThemePane();
    this.returnToSettingsMenu();
  }

  /**
   * Apply a completed appearance save: the new palette is live immediately,
   * with no restart and no write to any child, native Pi theme, or config. A
   * save can finish after its pane closed; it still applies, and returns false.
   */
  completeThemeSave(requestId: number, theme: SidebarThemeId): boolean {
    const validated = parseSidebarThemeId(theme);
    this.themeId = validated;
    this.palette = sidebarPaletteFor(validated);
    this.themeNoticeValue = undefined;
    const paneOpen = this.themePane.completeSave(requestId);
    if (paneOpen) this.formError = undefined;
    this.onInvalidate?.();
    return paneOpen;
  }

  /** A refused read or write keeps the previous palette active and says so; false when its pane has closed. */
  failThemeSave(requestId: number, message: string): boolean {
    if (!this.themePane.failSave(requestId)) return false;
    this.formError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    this.onInvalidate?.();
    return true;
  }

  /**
   * Shows and focuses the Host shortcuts editor directly, for Main to call when
   * the stored shortcuts could not be used and defaults are active. `warning`
   * must not quote the stored values; it stays in the editor until a save
   * succeeds. Escape returns to the roster. Does nothing when shortcuts cannot
   * be saved.
   */
  openShortcutSettings(warning: string): void {
    if (!this.settingsAvailable) return;
    this.shortcutWarning = sanitizeBounded(warning, ERROR_TEXT_MAX_CODEPOINTS);
    this.showForCorrection();
    this.openHostShortcutForm();
  }

  /** Clears the way for an editor Main opens itself: a visible pane, no other form, Back to the roster. */
  private showForCorrection(): void {
    if (!this._visible) {
      this._visible = true;
      this.emit({ type: "visibility", visible: true });
    }
    this.abandonForm();
    this.pendingSavedOpen = undefined;
    this.settingsPaneReturn = false;
  }

  private createShortcutPane(): ShortcutPane {
    return new ShortcutPane({
      field: () => this.formField,
      captureField: (field, frame, prefix, prefixWidth, top, drawnRows, cols, rows) =>
        this.captureFormTextFieldDisplay(field, frame, prefix, prefixWidth, top, drawnRows, cols, rows),
      hints: () => this.formHints,
      legacyToggleLabel: () => this.legacyToggleOverride ? this.toggleLabel : undefined,
      errors: () => [this.shortcutWarning, this.formError].filter((text) => text !== undefined),
      saving: () => this.pendingShortcutSave !== undefined,
      paint: (role) => this.paint(role),
      renderTooSmall: (cols, rows) => this.renderTooSmall(cols, rows),
    });
  }

  private openHostShortcutForm(): void {
    this.forgetDisplayedRoster();
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.formKind = "shortcuts";
    this.editTarget = undefined;
    this.shortcutPane.load(this.configuredShortcuts);
    this.formError = undefined;
    this.noticeError = undefined;
    this._focus = "form";
    this.createFormField(this.shortcutPane.activeValue);
  }

  /**
   * Apply a completed atomic Save without changing session ownership. A save can
   * finish after its editor closed; it still applies, and returns false.
   */
  completeHostShortcutSave(requestId: number, bindings: HostShortcutBindings): boolean {
    const configured = normalizeHostShortcutBindings(bindings);
    const effectiveToggle = this.legacyToggleOverride ? this.toggleKey : configured.toggle;
    assertHostShortcutsDistinct(effectiveToggle, configured.returnToMain);
    this.shortcutWarning = undefined;
    this.configuredShortcuts = configured;
    if (!this.legacyToggleOverride) {
      this.toggleKey = configured.toggle;
      this.toggleLabel = toggleDisplayName(configured.toggle);
    }
    this.returnToMainKey = configured.returnToMain;
    this.returnToMainLabel = toggleDisplayName(configured.returnToMain);
    if (this.pendingShortcutSave?.requestId !== requestId || this.formKind !== "shortcuts") {
      this.onInvalidate?.();
      return false;
    }
    this.pendingShortcutSave = undefined;
    this.shortcutPane.load(configured);
    this.disposeFormField();
    this.formKind = undefined;
    this.formError = undefined;
    this._focus = "sidebar";
    this.onInvalidate?.();
    return true;
  }

  /** A refused validation/write leaves the same editor open and the active chords unchanged; false when it has closed. */
  failHostShortcutSave(requestId: number, message: string): boolean {
    if (this.pendingShortcutSave?.requestId !== requestId || this.formKind !== "shortcuts") return false;
    this.pendingShortcutSave = undefined;
    this.formError = sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
    this.createFormField(this.shortcutPane.activeValue);
    this.onInvalidate?.();
    return true;
  }

  private switchShortcutField(): void {
    if (this.formKind !== "shortcuts" || this.pendingShortcutSave !== undefined) return;
    this.shortcutPane.storeActive(this.formField?.getValue());
    this.shortcutPane.switchField();
    this.formError = undefined;
    this.createFormField(this.shortcutPane.activeValue);
  }

  private submitHostShortcutForm(): void {
    if (this.formKind !== "shortcuts" || this.pendingShortcutSave !== undefined) return;
    this.shortcutPane.storeActive(this.formField?.getValue());
    let bindings: HostShortcutBindings;
    try {
      bindings = this.shortcutPane.validate(this.legacyToggleOverride ? this.toggleKey : undefined);
    } catch (error) {
      this.formError = sanitizeBounded(error instanceof Error ? error.message : "Shortcut settings are invalid", ERROR_TEXT_MAX_CODEPOINTS);
      this.createFormField(this.shortcutPane.activeValue);
      this.onInvalidate?.();
      return;
    }
    const requestId = this.nextRequestId++;
    this.pendingShortcutSave = { requestId };
    this.formError = undefined;
    this.emit({ type: "host-shortcuts-save", requestId, bindings });
  }

  /**
   * Shows and focuses the Logging editor directly, for Main to call when the
   * stored settings could not be used. `warning` must not quote the stored
   * values; it stays in the editor until a save succeeds. Escape returns to the
   * roster. Does nothing when no logging settings were supplied.
   */
  openLoggingSettings(warning?: string, shortcutWarning?: string): void {
    if (this.loggingSettings === undefined) return;
    if (warning !== undefined) this.loggingPane.setWarning(sanitizeBounded(warning, ERROR_TEXT_MAX_CODEPOINTS));
    if (shortcutWarning !== undefined) this.shortcutWarning = sanitizeBounded(shortcutWarning, ERROR_TEXT_MAX_CODEPOINTS);
    this.showForCorrection();
    this.openLoggingForm();
  }

  private openLoggingForm(): void {
    const saved = this.loggingSettings;
    if (saved === undefined) return;
    this.forgetDisplayedRoster();
    this.disposeFormField();
    this.formKind = "logging";
    this.formError = undefined;
    this.noticeError = undefined;
    this._focus = "form";
    this.loggingPane.open(saved);
  }

  private createThemePane(): ThemePane {
    return new ThemePane({
      ownsInput: () => this.formKind === "theme" && this._focus === "form" && this._visible,
      theme: () => this.themeId,
      settingsAvailable: () => this.settingsAvailable,
      toggleLabel: () => this.toggleLabel,
      notice: () => this.themeNoticeValue,
      error: () => this.formError,
      sanitizeError: (message) => sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS),
      setError: (message) => {
        this.formError = message === undefined ? undefined : sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
      },
      nextRequestId: () => this.nextRequestId++,
      emitSave: (requestId, theme) => this.emit({ type: "theme-save", requestId, theme }),
      invalidate: () => this.onInvalidate?.(),
      paint: (role) => this.paint(role),
      renderTooSmall: (cols, rows) => this.renderTooSmall(cols, rows),
      unblockLoneEscape: (data) => this.unblockLoneEscape(data),
      routeBracketedPaste: (data) => this.routeBracketedPaste(data),
      consumeReservedInput: (data) => this.consumeReservedMenuInput(data, () => this.closeThemePane()),
      escape: () => this.escapeThemePane(),
    });
  }

  private createLoggingPane(overrides: Partial<LoggingSettings>): LoggingPane {
    return new LoggingPane({
      isOpen: () => this.formKind === "logging",
      ownsInput: () => this.formKind === "logging" && this._focus === "form" && this._visible,
      field: () => this.formField,
      fieldGeneration: () => this.formGeneration,
      openField: (initialText) => this.createFormField(initialText),
      disposeField: () => this.disposeFormField(),
      captureField: (field, frame, prefix, prefixWidth, top, drawnRows, cols, rows) =>
        this.captureFormTextFieldDisplay(field, frame, prefix, prefixWidth, top, drawnRows, cols, rows),
      useMenuKeybindings: () => this.useMenuKeybindings(),
      cancelMatcher: () => this.formMatchesCancel,
      submitMatcher: () => this.formMatchesSubmit,
      hints: () => this.formHints,
      unblockLoneEscape: (data) => this.unblockLoneEscape(data),
      routeBracketedPaste: (data) => this.routeBracketedPaste(data),
      pasteInProgress: () => this.formPasteActive || this.formPasteCarry.length > 0,
      pasteState: () => [this.formPasteActive, this.formPasteCarry],
      consumeReservedInput: (data) => this.consumeReservedMenuInput(data),
      claimHeldAction: (matches) => this.claimHeldAction(matches),
      escape: () => this.escapeFromForm(),
      error: () => this.formError,
      setError: (message) => {
        this.formError = message === undefined ? undefined : sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS);
      },
      nextRequestId: () => this.nextRequestId++,
      emitSave: (requestId, logging) => this.emit({ type: "logging-save", requestId, logging }),
      invalidate: () => this.onInvalidate?.(),
      paint: (role) => this.paint(role),
      renderTooSmall: (cols, rows) => this.renderTooSmall(cols, rows),
    }, overrides);
  }

  /** The held-key claims and reserved chords that outrank a form menu's own keys. */
  private consumeReservedMenuInput(
    data: string,
    beforeToggle: () => void = () => this.abandonForm(),
  ): boolean {
    if (this.consumeFormEscapeClaim(data)) return true;
    if (this.consumeClaimedReturnChord(data)) return true;
    if (this.handleReservedToggle(data, beforeToggle)) return true;
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return true;
    }
    return this.consumeSavedActionClaim(data);
  }

  /** Resolve a field's Cancel and Submit chords for a menu that has no native field open. */
  private useMenuKeybindings(): void {
    this.formHints = DEFAULT_FORM_HINTS;
    this.formMatchesCancel = (data) => matchesKey(data, "escape");
    this.formMatchesSubmit = (data) => matchesKey(data, "enter");
    try {
      const manager = this.reviewSettingsHost?.loadKeybindings?.().manager;
      if (manager === undefined) return;
      const bindings = resolveSessionHostFieldBindings(manager);
      this.formMatchesCancel = bindings.matchesCancel;
      this.formMatchesSubmit = bindings.matchesSubmit;
      this.formHints = bindings.hints;
    } catch {
      // The defaults above keep Escape/Enter available if native keybindings
      // cannot be read; no settings value is involved in this fallback.
    }
  }

  /**
   * Main saved these defaults. Returns false for any request but the
   * outstanding one. An editor cancelled meanwhile stays closed and focus stays
   * where the operator moved it.
   */
  completeLoggingSave(requestId: number, logging: LoggingSettings): boolean {
    if (!this.loggingPane.completeSave(requestId)) return false;
    this.loggingSettings = logging;
    if (this.formKind === "logging") {
      this.abandonForm();
      this.formError = undefined;
      if (this._focus === "form") this._focus = "sidebar";
    }
    this.onInvalidate?.();
    return true;
  }

  /** A refused write keeps the saved defaults and leaves an open editor's draft to correct; false when it has closed. */
  failLoggingSave(requestId: number, message: string): boolean {
    return this.loggingPane.failSave(requestId, message);
  }

  private createFormField(initialText: string): void {
    this.disposeFormField();
    // A refused submit rebuilds the workspace field so the next Enter is a
    // fresh gesture again (#493 pattern), and re-arms any Git clone field
    // the same way (#857).
    this.rearmCloneFields();
    // Network listen/destination fields are plain data, never filesystem
    // paths: they use the bounded single-line name field, not the path
    // completer, so nothing is resolved or rewritten.
    //
    // A New form whose Host line names a REMOTE destination is plain OWNER text:
    // the workspace belongs to that owner's filesystem (a POSIX or Windows path,
    // relative or absolute, with spaces or Unicode), so it keeps the workspace
    // text bound and installs NO local completer at all — this machine neither
    // reads nor lists anything on its behalf. Only the LOCAL New form keeps the
    // ordinary path editor and its startup-cwd completion base.
    //
    // A review-settings value (#653) is one generic settings text: every
    // settings field edits through it, with the shared field's own bound. It
    // is multi-line unless the open edit's request hinted one strict line.
    const kind: SidebarFieldFactoryOptions["kind"] = this.formKind === "review-settings"
      ? "text"
      : this.formKind === "edit"
        || this.formKind === "shortcuts" || this.formKind === "logging" || this.formKind === "peer-field"
        ? "name"
        : this.formKind === "new" && this.newFormHostIsRemote()
          ? "plain"
          : "path";
    const generation = this.formGeneration;
    const fieldOptions: SidebarFieldFactoryOptions = {
      kind,
      ...(kind === "text" ? { multiline: this.reviewSettingsSession?.text?.multiline ?? true } : {}),
      initialText,
      onInvalidate: () => {
        if (generation === this.formGeneration) this.onInvalidate?.();
      },
      onSubmit: (submission) => {
        if (generation !== this.formGeneration) return;
        if (this.formKind === "edit") this.submitRename(submission);
        else if (this.formKind === "new") {
          // Only the Create session button creates; see leaveNewFormField.
          this.createFormField(submission.value);
          this.stepNewFormFocus("workspace", 1);
        }
        else if (this.formKind === "shortcuts") this.submitHostShortcutForm();
        else if (this.formKind === "logging") this.loggingPane.submit();
        else if (this.formKind === "peer-field") this.submitPeerField(submission);
        else if (this.formKind === "review-settings") this.settleReviewSettingsText(submission.value);
      },
      onCancel: () => {
        if (generation !== this.formGeneration) return;
        if (this.formKind === "review-settings") this.settleReviewSettingsText(undefined);
        else this.escapeFromForm();
      },
      onChange: () => {
        // #653: a review-settings field's rejection is that pane's one error;
        // an accepted changed value supersedes it, and the reflowed pane
        // revokes any frame drawn before.
        if (generation !== this.formGeneration || !this.reviewSettingsTextOwnsField()) return;
        this.reviewSettingsViewRevision += 1;
        if (this.formError === undefined) return;
        this.formError = undefined;
        this.onInvalidate?.();
      },
      onReject: (reason) => {
        if (generation === this.formGeneration) {
          this.formError = fieldRejectionNotice(reason);
          if (this.formKind === "review-settings") this.reviewSettingsViewRevision += 1;
          this.onInvalidate?.();
        }
      },
    };
    try {
      const created: SidebarFieldFactoryResult = this.createTextField
        ? this.createTextField(fieldOptions)
        : {
          field: kind === "plain"
            ? createPlainOwnerWorkspaceField({
              initialText, workspaceBasePath: this.workspaceBasePath,
              onInvalidate: fieldOptions.onInvalidate, onSubmit: fieldOptions.onSubmit,
              onCancel: fieldOptions.onCancel, onReject: fieldOptions.onReject,
            })
            : kind === "path"
              ? createSessionHostTextField({
                kind: "path", initialText, workspaceBasePath: this.workspaceBasePath,
                onInvalidate: fieldOptions.onInvalidate, onSubmit: fieldOptions.onSubmit,
                onCancel: fieldOptions.onCancel, onReject: fieldOptions.onReject,
              })
              : kind === "text"
                ? createSessionHostTextField({
                  kind: "text", multiline: fieldOptions.multiline === true, initialText,
                  onInvalidate: fieldOptions.onInvalidate, onSubmit: fieldOptions.onSubmit,
                  onCancel: fieldOptions.onCancel, onReject: fieldOptions.onReject,
                  onChange: fieldOptions.onChange,
                })
                : createSessionHostTextField({
                kind: "name", initialText, onInvalidate: fieldOptions.onInvalidate,
                onSubmit: fieldOptions.onSubmit, onCancel: fieldOptions.onCancel,
                onReject: fieldOptions.onReject,
              }),
        };
      this.formField = created.field;
      this.formMatchesCancel = created.matchesCancel ?? ((data) => matchesKey(data, "escape"));
      this.formMatchesSubmit = created.matchesSubmit ?? ((data) => matchesKey(data, "enter"));
      this.formHints = created.hints ?? DEFAULT_FORM_HINTS;
      this.formNotice = created.notice
        ? sanitizeBounded(created.notice, ERROR_TEXT_MAX_CODEPOINTS)
        : undefined;
    } catch {
      this.formField = undefined;
      this.formError = "Session host field could not be opened";
    }
    this.onInvalidate?.();
  }

  private disposeFormField(): void {
    this.closeFormHostPicker();
    this.formGeneration += 1;
    try { this.formField?.dispose(); } catch { /* independent field cleanup */ }
    this.formField = undefined;
    this.formTextFieldDisplays = [];
    this.loggingPane.forgetDisplay();
    this.formMatchesCancel = (data) => matchesKey(data, "escape");
    this.formMatchesSubmit = (data) => matchesKey(data, "enter");
    // Disposing a field revokes delivery, not ownership of the remaining
    // bytes: an open clone-paste stream keeps the framing state alive until
    // its closer drains it (#857 review).
    if (this.clonePaste === undefined) {
      this.formPasteActive = false;
      this.formPasteCarry = "";
    }
    this.formHints = DEFAULT_FORM_HINTS;
    this.formNotice = undefined;
  }

  private submitCreate(submission: SessionHostFieldSubmission): void {
    if (this.pendingCreate || this.formKind !== "new") return;
    const provider = this.newFormProvider;
    const refuseProvider = (notice: string): void => {
      this.formError = notice;
      // Every refusal re-arms the settled editors, clone fields included
      // (#857 review), so an Enter from any row can retry.
      this.workspaceDraft = submission.value;
      this.createFormField(submission.value);
      this.onInvalidate?.();
    };
    // The owner did not negotiate the blank Pi create: nothing is sent, and the
    // request is never turned into a native or local create.
    const noPi = `${this.currentNewFormHostLabel()} cannot start a Pi session; choose Local or another provider`;
    if (provider === undefined || this.offeredNewFormProvider() === undefined) {
      this.newFormProviderRefusal = provider === undefined ? noPi
        : `Still checking whether ${this.currentNewFormHostLabel()} offers ${provider.label}; nothing was sent`;
      return refuseProvider(this.newFormProviderRefusal);
    }
    if (provider.backend === "pi" && this.newFormCloneWorkspace && this.newFormHostIsRemote()
      && this.newFormCloneWorkspaceSupported() && !this.newFormPeerPiCloneLaneSupported()) return refuseProvider(noPi);
    if (this.newFormCreateWorkspace && !this.newFormCreateWorkspaceSupported()) {
      this.formError = createWorkspaceUnsupportedNotice(this.currentNewFormHostLabel());
      this.workspaceDraft = submission.value;
      this.createFormField(submission.value);
      return;
    }
    if (this.newFormCloneWorkspace && !this.newFormCloneWorkspaceSupported()) {
      this.formError = cloneWorkspaceUnsupportedNotice(this.currentNewFormHostLabel());
      this.workspaceDraft = submission.value;
      this.createFormField(submission.value);
      return;
    }
    let cloneIntent: WorkspaceClone | undefined;
    if (this.newFormCloneWorkspace) {
      cloneIntent = this.currentCloneRequest();
      if (cloneIntent === undefined) {
        // Drawn URL or branch-or-tag text that is not one well-formed value is
        // refused with fixed text (#857): never echoed, never trimmed or
        // repaired, and never quietly sent as a directory-creating or ordinary
        // create. Both drafts survive for the operator to correct.
        this.formError = CLONE_WORKSPACE_INVALID_NOTICE;
        this.workspaceDraft = submission.value;
        this.createFormField(submission.value);
        return;
      }
    }
    const workspace = submission.value;
    const refuse = (message: string): void => {
      this.formError = message;
      this.createFormField(this.workspaceDraft);
    };
    this.workspaceDraft = workspace;
    if (!workspace) {
      this.focusNewForm("workspace");
      return refuse("Workspace is required");
    }
    if (sanitizeCellText(workspace) !== workspace || countCodePoints(workspace) > PATH_FIELD_MAX_CODEPOINTS) {
      this.workspaceDraft = this.formField?.getValue() ?? "";
      this.focusNewForm("workspace");
      return refuse(`Path exceeds ${PATH_FIELD_MAX_CODEPOINTS} characters or contains unsafe text`);
    }

    // Remote paths are passed verbatim. Only the selected owner resolves them.
    const remote = this.newFormHostIsRemote();
    const native = remote && provider.backend !== "pi"
      ? { backend: provider.backend, targetId: provider.targetId ?? "" } : undefined;
    let owner: { hostId: string; hostRunId: string } | undefined;
    if (remote) {
      const target = this.currentNewFormHostOption();
      if (target?.kind !== "remote" || !target.connected) {
        return refuse(CREATE_ON_PEER_TARGET_CHANGED_NOTICE);
      }
      if (!target.hostRunId) return refuse(CREATE_ON_PEER_NO_RUN_NOTICE);
      owner = { hostId: target.hostId, hostRunId: target.hostRunId };
    }

    // All remote requests and explicit creation choices require the exact
    // written form. After clearing Clone or an automatic provider change, wait for that too.
    const creation = cloneIntent ?? (this.newFormCreateWorkspace ? true : undefined);
    let frame: { formGeneration: number; renderToken: number } | undefined;
    if (owner || creation || this.cloneWasSelected || this.newFormProviderReselected) {
      const drawn = this.createFormCandidate;
      if (!drawn) return refuse(CREATE_ON_PEER_UNWRITTEN_NOTICE);
      if (creation === true && drawn.createWorkspace === undefined) return refuse(CREATE_WORKSPACE_NOT_DRAWN_NOTICE);
      if (cloneIntent && (!drawn.clone?.urlDrawn || !drawn.clone.branchDrawn)) {
        return refuse(CLONE_WORKSPACE_NOT_DRAWN_NOTICE);
      }
      if (native && drawn.providerKey === undefined) return refuse(NATIVE_PROVIDER_NOT_DRAWN_NOTICE);
      const providerMatches = drawn.providerKey === undefined
        ? provider.backend === "pi" : drawn.providerKey === this.newFormProviderKey();
      const intentMatches = cloneIntent
        ? drawn.clone && this.drawnCloneMatches(drawn.clone, cloneIntent)
        : !drawn.clone && (drawn.createWorkspace === true) === (creation === true);
      if (!drawn.written || drawn.formGeneration !== this.formGeneration || drawn.workspace !== workspace
        || drawn.hostKind !== (owner ? "remote" : "local")
        || (owner && (drawn.hostId !== owner.hostId || drawn.hostRunId !== owner.hostRunId))
        || !providerMatches || !intentMatches) {
        return refuse(CREATE_ON_PEER_UNWRITTEN_NOTICE);
      }
      frame = { formGeneration: drawn.formGeneration, renderToken: drawn.token };
    }

    const requestId = this.nextRequestId++;
    const intent: { createWorkspace?: true | WorkspaceClone } = creation === undefined ? {} : { createWorkspace: creation };
    const peer = owner && frame ? { ...owner, ...frame, workspace } : undefined;
    this.pendingCreate = { requestId, ...intent, ...(peer ? { peer: { ...peer, ...native } } : {}) };
    this.formError = undefined;
    this.newFormProviderNotice = undefined;
    const submitKey = this.formInputSubmitKey;
    this.formSubmitClaim = submitKey === undefined ? undefined : data => matchesKey(data, submitKey);
    if (peer) {
      this.emit(native
        ? { type: "create-native-on-peer", requestId, ...peer, ...native, ...intent }
        : { type: "create-on-peer", requestId, ...peer, ...intent });
    } else {
      this.emit({
        type: "create", requestId, workspace,
        ...(provider.backend === "pi" ? {} : { backend: provider.backend, ...(provider.targetId === undefined
          ? {} : { nativeCliTarget: provider.targetId }) }),
        ...(creation ? { ...intent, ...frame } : {}),
      });
    }
  }

  /**
   * Resolves one remote New submission that the OWNER reported started. Nothing
   * local is created or accepted: no row is added to this roster and no local
   * manager is touched. The returned owner run must be the exact run that was
   * submitted, and the display selection is emitted only while this exact
   * request still owns the form — a late reply never steals a newer form, a
   * newer selection, or the panes the operator moved on to.
   */
  completeCreateOnPeer(requestId: number, facts: { readonly hostRunId: string; readonly rowId: string }): void {
    const pending = this.pendingCreate;
    if (pending === undefined || pending.requestId !== requestId || pending.peer === undefined) return;
    const target = pending.peer;
    if (facts.hostRunId !== target.hostRunId) {
      this.failCreateOnPeer(requestId, CREATE_ON_PEER_OTHER_RUN_NOTICE);
      return;
    }
    this.pendingCreate = undefined;
    if (this.formKind === "new" && this.formField) this.workspaceDraft = this.formField.getValue();
    this.disposeFormField();
    this.formKind = undefined;
    this.formError = undefined;
    this.formHostFocused = false;
    this.formProviderFocused = false;
    this.formModeFocused = false;
    this.formCreateFocused = false;
    this.resetNewFormWorkspaceMode();
    this.invalidateFormPanePresentations();
    if (this._focus !== "form") return; // the request no longer owns the pane
    this._focus = "main";
    this.emit({
      type: "select-remote",
      hostId: target.hostId,
      hostRunId: facts.hostRunId,
      rowId: facts.rowId,
    });
  }

  /** Fails one remote New submission only while that exact request still owns it. */
  failCreateOnPeer(requestId: number, message: string): void {
    this.failCreate(requestId, message);
  }

  private submitRename(submission: SessionHostFieldSubmission): void {
    if (this.pendingRename || this.formKind !== "edit" || !this.editTarget
      || this.editTarget.kind === "claude-read-only") return;
    const name = submission.value;
    if (this.editTarget.kind === "owned-codex" && this.editTarget.admission === undefined) {
      this.editTarget.outcome ??= "refused";
      this.editDraft = name;
      this.createFormField(name);
      return;
    }
    if (!isValidRenameName(name)) {
      this.formError = submission.value.length === 0 ? "New name is required" : "New name must be valid and at most 1024 UTF-8 bytes";
      this.editDraft = name;
      this.createFormField(name);
      return;
    }
    if (this.editTarget.kind === "remote-codex" || this.editTarget.kind === "owned-codex") {
      // Both Codex paths use the native name bound; an invalid
      // draft emits nothing and does not consume the form's admission.
      if (!isNativeDisplayName(name)) {
        this.formError = `Name must be one line of at most ${MAX_NATIVE_DISPLAY_NAME_CHARS} characters`;
        this.editDraft = name;
        this.createFormField(name);
        return;
      }
      if (this.editTarget.kind === "remote-codex") {
        this.submitCodexRenameOnPeer(name);
        return;
      }
      const requestId = this.nextRequestId++;
      this.pendingRename = { requestId };
      this.editDraft = name;
      this.formError = undefined;
      this.emit({ type: "rename-owned-codex", requestId, name });
      return;
    }
    if (this.editTarget.kind === "remote") {
      this.submitRenameOnPeer(name);
      return;
    }
    const requestId = this.nextRequestId++;
    this.pendingRename = { requestId };
    this.editDraft = name;
    this.formError = undefined;
    this.emit({
      type: "rename", requestId, id: this.editTarget.id,
      expectedSessionId: this.editTarget.nativeSession.sessionId,
      expectedSessionEpoch: this.editTarget.nativeSession.epoch, name,
    });
  }

  /**
   * One deliberate REMOTE rename of the OWNER's session name. Nothing is sent
   * unless the live projection still names this exact row on this exact owner
   * run with this same native tuple and a rename-supporting connected owner, and
   * unless the form this renderer drew completely is the one the writer reported
   * written with this same draft. A too-small, covered, queued, held, stale, or
   * since-changed frame sends nothing, and a refusal never substitutes another
   * row, run, destination, or a local rename.
   */
  private submitRenameOnPeer(name: string): void {
    const target = this.editTarget;
    if (target === undefined || target.kind !== "remote") return;
    const selected = this.currentEntry()?.remote;
    if (selected?.hostId !== target.hostId || selected.hostRunId !== target.hostRunId
      || selected.row.id !== target.rowId || !this.remoteEditRowStillProjected(target)) {
      this.formError = REMOTE_EDIT_CHANGED_NOTICE;
      this.createFormField(name);
      return;
    }
    const drawn = this.editFormCandidate;
    if (drawn === undefined || drawn.kind !== "pi"
      || !drawn.written
      || drawn.formGeneration !== this.formGeneration
      || drawn.hostId !== target.hostId
      || drawn.hostRunId !== target.hostRunId
      || drawn.rowId !== target.rowId
      || drawn.nativeSessionId !== target.nativeSession.sessionId
      || drawn.nativeSessionEpoch !== target.nativeSession.epoch
      || drawn.name !== name) {
      // The exact displayed form is the only thing that may submit.
      this.formError = REMOTE_EDIT_UNWRITTEN_NOTICE;
      this.createFormField(name);
      return;
    }
    const requestId = this.nextRequestId++;
    this.pendingRename = { requestId };
    this.editDraft = name;
    this.formError = undefined;
    this.emit({
      type: "rename-remote",
      requestId,
      formGeneration: drawn.formGeneration,
      renderToken: drawn.token,
      hostId: target.hostId,
      hostRunId: target.hostRunId,
      rowId: target.rowId,
      nativeSessionId: target.nativeSession.sessionId,
      nativeSessionEpoch: target.nativeSession.epoch,
      name,
    });
  }

  /** Only a written draft for the still-current Codex selection can submit. */
  private submitCodexRenameOnPeer(name: string): void {
    const target = this.editTarget;
    if (target?.kind !== "remote-codex") return;
    const selected = this.currentEntry()?.remote;
    if (target.retired || selected?.hostId !== target.hostId || selected.hostRunId !== target.hostRunId
      || selected.row.id !== target.rowId || !this.remoteNativeEditRowStillProjected(target)) {
      this.formError = REMOTE_EDIT_CHANGED_NOTICE;
      this.createFormField(name);
      return;
    }
    const drawn = this.editFormCandidate;
    if (drawn === undefined || drawn.kind !== "codex"
      || !drawn.written
      || drawn.formGeneration !== this.formGeneration
      || drawn.hostId !== target.hostId
      || drawn.hostRunId !== target.hostRunId
      || drawn.rowId !== target.rowId
      || drawn.backend !== target.backend
      || drawn.nativeNameSelection !== target.nativeNameSelection
      || drawn.name !== name) {
      this.formError = REMOTE_EDIT_UNWRITTEN_NOTICE;
      this.createFormField(name);
      return;
    }
    const requestId = this.nextRequestId++;
    this.pendingRename = { requestId };
    this.editDraft = name;
    this.formError = undefined;
    this.emit({
      type: "rename-codex-remote",
      requestId,
      formGeneration: drawn.formGeneration,
      renderToken: drawn.token,
      hostId: target.hostId,
      hostRunId: target.hostRunId,
      rowId: target.rowId,
      backend: target.backend,
      nativeNameSelection: target.nativeNameSelection,
      name,
    });
  }

  private escapeFromForm(): void {
    if (this.formKind === "host-resources") {
      this.formEscapeClaimed = true;
      this.dismissHostResourcesPane();
      return;
    }
    if (this.formKind === "logging" && this.loggingPane.levelMenuOpen) {
      // Escape backs out of the level choices without discarding the draft;
      // a second Escape cancels the Logging editor itself.
      this.formEscapeClaimed = true;
      this.loggingPane.closeLevelMenu();
      return;
    }
    if (this.formKind === "peer-field") {
      // A cancelled listen/destination draft returns to the network pane. The
      // held Escape is claimed so its repeat/release cannot hide the roster.
      this.formEscapeClaimed = true;
      this.closePeerFieldForm();
      return;
    }
    const backToSettings = this.settingsPaneReturn
      && (this.formKind === "shortcuts" || this.formKind === "logging");
    const pendingShortcutCorrection = this.formKind === "logging" && !backToSettings && this.shortcutWarning;
    this.abandonForm();
    // New and Edit cancellations are both LOCAL: return to the VISIBLE roster
    // without hiding and without forwarding anything to the child. The active
    // Main owner, native process, native input draft, persisted name,
    // selection, and geometry are all preserved; abandonForm retains the
    // workspace/name draft. Claim the Escape so a held key's repeat/release
    // does not bubble into the roster's Escape-hide or leak into the child as
    // native input; a fresh roster Escape still hides (existing semantics).
    this.formEscapeClaimed = true;
    if (pendingShortcutCorrection) {
      this.openHostShortcutForm();
      return;
    }
    if (backToSettings) {
      // Cancel still cancels: no save is emitted and the active chords stay in
      // force. Only the return target changes, because the operator entered
      // this editor through the grouped Settings menu.
      this.returnToSettingsMenu();
      return;
    }
    this._focus = "sidebar";
    this.onInvalidate?.();
  }

  private abandonForm(): void {
    if (this.formKind === "new" && this.formField) this.workspaceDraft = this.formField.getValue();
    if (this.formKind === "edit" && this.formField) this.editDraft = this.formField.getValue();
    if (this.formKind === "shortcuts") this.shortcutPane.storeActive(this.formField?.getValue());
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.peerFieldTarget = undefined;
    this.formHostFocused = false;
    this.formProviderFocused = false;
    this.formModeFocused = false;
    this.formCreateFocused = false;
    this.resetNewFormWorkspaceMode();
    this.invalidateFormPanePresentations();
    this.disposeFormField();
    this.loggingPane.close();
    this.formKind = undefined;
    this.editTarget = undefined;
  }

  // --- Confirm focus: explicit quit or stop confirmation. ---

  private handleConfirmInput(data: string): void {
    // Streamed bracketed paste is opaque in the network dialogs: a pasted body
    // chunk that merely equals Enter/y can never approve a settled consent
    // frame, remove a destination, or revoke a receiving grant. Only the new
    // network confirmations take this route; existing confirmation semantics
    // are unchanged.
    if ((this.confirmPurpose === "peer-consent"
      || this.confirmPurpose === "peer-repair"
      || this.confirmPurpose === "peer-remove"
      || this.confirmPurpose === "peer-revoke"
      || this.confirmPurpose === "remote-close"
      // A REMOTE Saved delete confirmation is equally opaque to pasted bodies:
      // a pasted Enter/y/Escape can never confirm or cancel it. The local
      // Saved-delete dialog keeps its existing input semantics unchanged.
      || (this.confirmPurpose === "saved-delete" && this.remoteSavedDeleteTarget !== undefined))
      && this.routeBracketedPaste(data)) return;
    // Fence the held Escape that canceled only a host-owned form across focus
    // domains until its release or a fresh Escape press.
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    // The reserved toggle takes precedence over the separate return chord.
    if (this.handleReservedToggle(data, () => {
      if (this.confirmPurpose === "saved-delete") this.dismissSavedPane();
    })) {
      return;
    }
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return;
    }
    if (this.consumeSavedActionClaim(data)) return;
    if (isKeyRelease(data)) {
      return;
    }
    if (this.confirmPurpose === "saved-delete") {
      this.handleSavedDeleteConfirmInput(data);
      return;
    }
    if (this.confirmPurpose === "peer-consent") {
      this.handlePeerConsentInput(data);
      return;
    }
    if (this.confirmPurpose === "peer-repair") {
      this.handlePeerRepairInput(data);
      return;
    }
    if (this.confirmPurpose === "peer-remove" || this.confirmPurpose === "peer-revoke") {
      this.handlePeerConfirmInput(data);
      return;
    }
    if (this.confirmPurpose === "stop-remove") {
      this.handleStopRemoveConfirmInput(data);
      return;
    }
    if (this.confirmPurpose === "remote-close") {
      this.handleRemoteCloseConfirmInput(data);
      return;
    }
    if (matchesKey(data, "escape")) {
      // Cancel the confirmation and restore the main frame.
      this._focus = "sidebar";
      this.hide();
      return;
    }
    if (matchesKey(data, "enter")) {
      this.confirmQuit();
      return;
    }
    const printable = printableOf(data);
    if (printable === "y" || printable === "Y") {
      this.confirmQuit();
      return;
    }
    if (printable === "n" || printable === "N") {
      this._focus = "sidebar";
    }
  }

  private handleSavedDeleteConfirmInput(data: string): void {
    if (this.consumeSavedActionClaim(data)) return;
    if (isKeyRepeat(data) || isKeyRelease(data)) return;
    // Closed discriminator: a remote owner target has its own confirm route and
    // never reaches the local `saved-delete` emission below (or the reverse).
    if (this.remoteSavedDeleteTarget !== undefined) {
      this.handleRemoteSavedDeleteConfirmInput(data);
      return;
    }
    if (this.savedMatches(data, "tui.select.cancel")) {
      this.claimSavedAction(this.savedActionMatcher("tui.select.cancel"));
      if (matchesKey(data, "escape")) this.formEscapeClaimed = true;
      this.cancelSavedDeleteConfirmation();
      return;
    }
    if (!this.savedDeleteConfirmationDisplayed || !this.savedMatches(data, "tui.select.confirm")) return;
    const target = this.savedDeleteTarget;
    if (!target || this.savedPickerId !== target.pickerId) return;
    this.savedDeleteOperation = target;
    this.claimSavedAction(this.savedActionMatcher("tui.select.confirm"));
    this.emit({
      type: "saved-delete",
      pickerId: target.pickerId,
      requestId: target.requestId,
      id: target.id,
      file: target.file,
      revision: target.revision,
    });
  }

  private cancelSavedDeleteConfirmation(): void {
    this.savedDeleteTarget = undefined;
    this.savedDeleteOperation = undefined;
    // Cancelling releases this dialog's UI ownership only; an already emitted
    // remote delete is never cancelled on the owner.
    this.remoteSavedDeleteTarget = undefined;
    this.remoteSavedDeleteOperation = undefined;
    this.invalidateSavedDeleteConfirmationDisplay();
    this.confirmPurpose = "quit";
    this._focus = "form";
    this.onInvalidate?.();
  }

  /**
   * Stop confirmation: deliberate initial presses only. Confirm acts on the
   * frozen target id; cancel keeps the highlighted row and sidebar input
   * ownership without sending any native input or hiding the pane.
   */
  private handleStopRemoveConfirmInput(data: string): void {
    // Held keys never confirm or cancel twice; releases are already consumed.
    if (isKeyRepeat(data)) return;
    if (matchesKey(data, "escape")) {
      this.cancelStopRemove();
      return;
    }
    const printable = printableOf(data);
    if (printable === "n" || printable === "N") {
      // Cancellation stays available even while the warning is not displayed.
      this.cancelStopRemove();
      return;
    }
    // A stop is only confirmable while the complete warning is on screen.
    if (!this.stopConfirmDisplayed) return;
    if (matchesKey(data, "enter")) {
      this.confirmStopRemove();
      return;
    }
    if (printable === "y" || printable === "Y") {
      this.confirmStopRemove();
    }
  }

  private confirmQuit(): void {
    this._focus = "sidebar";
    this.emit({ type: "quit" });
  }

  /**
   * Remote Close confirmation: deliberate initial presses only. Cancel sends no
   * owner request and keeps the highlighted row and roster focus; confirm is
   * accepted only while the complete dialog frame is on screen and written.
   */
  private handleRemoteCloseConfirmInput(data: string): void {
    if (this.consumeSavedActionClaim(data)) return;
    if (isKeyRepeat(data) || isKeyRelease(data)) return;
    if (matchesKey(data, "escape")) {
      this.formEscapeClaimed = true;
      this.cancelRemoteCloseConfirmation();
      return;
    }
    const printable = printableOf(data);
    if (printable === "n" || printable === "N") {
      this.cancelRemoteCloseConfirmation();
      return;
    }
    if (!matchesKey(data, "enter") && printable !== "y" && printable !== "Y") return;
    if (!this.remoteCloseRendered) return;
    this.applyRemoteCloseConfirmation(data);
  }

  // --- Network pane, incoming consent, and metadata-only remote rows. ---

  /** Pending requests, oldest first, bounded; ordering never latches a target. */
  private orderedPeerConsents(): readonly PeerUiConsent[] {
    const consents = this.peerUiSnapshot?.consents ?? [];
    return [...consents]
      .sort((left, right) => left.requestedAt - right.requestedAt || left.id.localeCompare(right.id))
      .slice(0, PEER_MAX_CONSENTS);
  }

  private peerPendingConsentCount(): number {
    return this.peerUiSnapshot?.consents.length ?? 0;
  }

  /**
   * The latched request's live state, re-derived from the current snapshot.
   * A removed request or any changed identity fact ends this latch; expiry is
   * decided by the injected clock, never assumed.
   */
  private peerConsentPendingState(latch: PeerConsentLatch): "current" | "ended" | "expired" {
    const pending = this.peerUiSnapshot?.consents.find((consent) => consent.id === latch.id);
    if (pending === undefined) return "ended";
    if (pending.kind !== latch.kind || pending.label !== latch.label
      || pending.fingerprint !== latch.fingerprint
      || pending.endpoint !== latch.endpoint
      || pending.expiresAt !== latch.expiresAt) return "ended";
    const now = this.now();
    if (!Number.isFinite(now) || now >= latch.expiresAt) return "expired";
    return "current";
  }

  /**
   * The exact semantic target identity: latched request facts + decision + pane
   * geometry + decision-control rows. Unrelated snapshot metadata is
   * deliberately absent, so an unchanged dialog keeps its token and its written
   * proof, while a moved control can never keep the old target mapping.
   */
  private peerConsentFrameIdentity(
    latch: PeerConsentLatch,
    choice: "approve" | "deny",
    cols: number,
    rows: number,
    approveRow: number,
    denyRow: number,
  ): string {
    return JSON.stringify([
      latch.id, latch.kind, latch.label, latch.fingerprint, latch.endpoint,
      latch.expiresAt, choice, cols, rows, approveRow, denyRow,
    ]);
  }

  /** Full frame bytes are part of the token identity as well. */
  private peerConsentFrameKey(identity: string, lines: readonly string[]): string {
    return `${identity}\n${lines.join("\n")}`;
  }

  private peerConsentWindowText(latch: PeerConsentLatch): string {
    const remaining = latch.expiresAt - this.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return "approval window: ended";
    return `approval window: ${Math.max(1, Math.ceil(remaining / 1000))}s remaining`;
  }

  /**
   * Latches ONE request's immutable identity. A later request never replaces
   * this dialog in place; it can only be opened after this view is closed.
   */
  private openPeerConsentReview(consent: PeerUiConsent): void {
    if (this.peerUiSnapshot === undefined) return;
    this.forgetDisplayedRoster();
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.pendingSavedOpen = undefined;
    this.formKind = undefined;
    this.peerDisplay = undefined;
    this.peerConfirmDisplayed = false;
    this.peerRemoveTarget = undefined;
    this.peerRevokeTarget = undefined;
    this.peerConsentLatch = Object.freeze({
      id: consent.id,
      kind: consent.kind,
      label: consent.label,
      fingerprint: consent.fingerprint,
      endpoint: consent.endpoint,
      requestedAt: consent.requestedAt,
      expiresAt: consent.expiresAt,
    });
    this.peerConsentChoice = "deny";
    this.peerConsentLocalNotice = undefined;
    this.invalidatePeerConsentDisplay();
    this.confirmPurpose = "peer-consent";
    this._focus = "confirm";
    this.onInvalidate?.();
  }

  /**
   * Closes the view without inventing any decision. The coordinator still owns
   * the request lifecycle; the persistent alert keeps showing it while pending.
   */
  private dismissPeerConsentReview(): void {
    this.peerConsentLatch = undefined;
    this.peerConsentLocalNotice = undefined;
    this.invalidatePeerConsentDisplay();
    this.confirmPurpose = "quit";
    this._focus = "sidebar";
    this.onInvalidate?.();
  }

  /**
   * Complete consent dialog: the full identity and both decision controls must
   * fit. A too-small frame mints no candidate token, so nothing can be approved
   * or denied from a partial or invisible presentation.
   */
  private renderPeerConsentPane(cols: number, rows: number): { lines: string[] } {
    // A frame that cannot show the complete identity and both controls is a
    // dropped frame: it revokes the candidate token and any written proof so
    // neither a smaller render nor a later re-render can inherit authority.
    const tooSmall = (): { lines: string[] } => {
      this.invalidatePeerConsentDisplay();
      return this.renderTooSmall(cols, rows);
    };
    const latch = this.peerConsentLatch;
    if (latch === undefined) return tooSmall();
    const incoming = latch.kind === "incoming";
    const header = incoming ? " Approve incoming connection? " : " Trust this server key? ";
    const identity: ReadonlyArray<readonly [string, string]> = [
      ["name", latch.label],
      ["key", latch.fingerprint],
      ["from", latch.endpoint === null ? "endpoint not provided" : latch.endpoint],
    ];
    const identityLines: string[] = [];
    for (const [label, value] of identity) {
      // Never ellipsize identity: an unshowable label/key/endpoint is too small.
      const wrapped = wrapExactField(`${label}: ${sanitizeCellText(value)}`, cols, 4);
      if (wrapped === undefined) return tooSmall();
      identityLines.push(...wrapped);
    }
    const windowLines = wrapHintLines([this.peerConsentWindowText(latch)], cols);
    const warningLines = wrapHintLines([
      incoming
        ? "Approving allows this peer to connect here until you revoke it."
        : "Approving trusts this server key until you remove the destination.",
      "The bounded window is the approval window, not the grant lifetime.",
    ], cols);
    const hintLines = wrapHintLines(["up/down choose", "enter apply", "esc close"], cols);
    if (windowLines === undefined || warningLines === undefined || hintLines === undefined
      || visibleWidth(header) > cols) {
      return tooSmall();
    }
    const noticeLines = this.peerConsentLocalNotice === undefined
      ? []
      : wrapHintLines([`! ${this.peerConsentLocalNotice}`], cols) ?? [];
    const bodyRows = 1 + identityLines.length + windowLines.length + warningLines.length
      + noticeLines.length + 2 + hintLines.length;
    if (bodyRows > rows) return tooSmall();

    const lines: string[] = [wrapRow(header, cols, this.paint("header"))];
    for (const line of identityLines) lines.push(wrapRow(line, cols, this.paint("secondary")));
    for (const line of windowLines) lines.push(wrapRow(line, cols));
    for (const line of warningLines) lines.push(wrapRow(line, cols));
    for (const line of noticeLines) lines.push(wrapRow(line, cols, this.paint("notice")));
    const approveRow = lines.length;
    lines.push(wrapRow(`${this.peerConsentChoice === "approve" ? "> " : "  "}Approve`, cols,
      this.peerConsentChoice === "approve" ? this.paint("selected") : undefined));
    const denyRow = lines.length;
    lines.push(wrapRow(`${this.peerConsentChoice === "deny" ? "> " : "  "}Deny`, cols,
      this.peerConsentChoice === "deny" ? this.paint("selected") : undefined));
    lines.push(...blankLines(Math.max(0, rows - lines.length - hintLines.length)));
    for (const line of hintLines) lines.push(wrapRow(line, cols));

    if (this.peerConsentPendingState(latch) !== "current") {
      // Ended/expired: the frame names no token and authorizes nothing.
      this.invalidatePeerConsentDisplay();
      return { lines };
    }
    const frameIdentity = this.peerConsentFrameIdentity(
      latch, this.peerConsentChoice, cols, rows, approveRow, denyRow,
    );
    // The live countdown is display metadata, not identity: it changes every
    // second and must not revoke a proven frame. Control positions are already
    // covered by the decision rows, so this placeholder cannot hide a shift.
    const windowRow = 1 + identityLines.length;
    const keyLines = lines.map((line, index) =>
      index >= windowRow && index < windowRow + windowLines.length ? "<approval-window>" : line);
    const key = this.peerConsentFrameKey(frameIdentity, keyLines);
    if (this.peerConsentDisplay !== undefined && this.peerConsentDisplay.key === key) {
      // Identical identity/decision/geometry/bytes: keep the token that was
      // already written instead of constantly revoking an unchanged frame.
      this.peerConsentRendered = true;
      return { lines };
    }
    const token = this.peerConsentTokenSequence++;
    this.peerConsentDisplay = {
      identity: frameIdentity,
      key,
      token,
      consentId: latch.id,
      choice: this.peerConsentChoice,
      cols,
      rows,
      approveRow,
      denyRow,
    };
    this.peerConsentWrittenToken = undefined;
    this.peerConsentRendered = true;
    return { lines };
  }

  private handlePeerConsentInput(data: string): void {
    if (this.consumeSavedActionClaim(data)) return;
    // Only deliberate initial presses decide; held repeats/releases never do.
    if (isKeyRelease(data) || isKeyRepeat(data)) return;
    if (matchesKey(data, "escape")) {
      this.formEscapeClaimed = true;
      this.dismissPeerConsentReview();
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "tab")) {
      this.setPeerConsentChoice(this.peerConsentChoice === "approve" ? "deny" : "approve");
      return;
    }
    if (matchesKey(data, "enter")) {
      this.applyPeerConsentDecision(data);
      return;
    }
    const printable = printableOf(data);
    if (printable === "y" || printable === "Y") {
      this.setPeerConsentChoice("approve");
      return;
    }
    if (printable === "n" || printable === "N") this.setPeerConsentChoice("deny");
  }

  /**
   * The semantic decision target changed: the previous frame token and any
   * written proof named the other choice, so Apply stays refused until the new
   * exact frame has been written.
   */
  private setPeerConsentChoice(choice: "approve" | "deny"): void {
    if (this.peerConsentChoice === choice) return;
    this.peerConsentChoice = choice;
    this.invalidatePeerConsentDisplay();
    this.peerConsentLocalNotice = "Decision changed; apply becomes available once this frame is written";
    this.onInvalidate?.();
  }

  /**
   * Emits one consent decision only for the exact CURRENT frame that Main
   * already settled with an actual writer receipt. No render, capture, arrival,
   * or too-small frame can reach this point, and the held key is fenced so a
   * repeat/release cannot emit a second decision.
   */
  private applyPeerConsentDecision(data: string): void {
    const display = this.peerConsentDisplay;
    const latch = this.peerConsentLatch;
    if (display === undefined || latch === undefined || !this.isPeerConsentRenderCurrent(display.token)) {
      this.peerConsentLocalNotice = "No current dialog frame; no decision was sent";
      this.onInvalidate?.();
      return;
    }
    if (this.peerConsentWrittenToken !== display.token) {
      this.peerConsentLocalNotice = "No written receipt for this frame yet; no decision was sent";
      this.onInvalidate?.();
      return;
    }
    const consentId = latch.id;
    const decision = this.peerConsentChoice;
    const renderToken = display.token;
    this.claimHeldAction(this.peerConsentActionMatcher(data));
    // Dispatch while this exact frame is still current: Main's independent
    // synchronous guard rechecks the token during its onAction handling and
    // must observe a live, current consent presentation.
    this.emit({ type: "peer-consent", consentId, decision, renderToken });
    // Close only the same view this decision came from. A callback that
    // already replaced it (a newer review, dismissal, hide, or snapshot
    // invalidation) keeps its own state untouched.
    if (this.peerConsentLatch === latch) this.dismissPeerConsentReview();
  }

  private peerConsentActionMatcher(data: string): (candidate: string) => boolean {
    const key = parseKey(data) as KeyId | undefined;
    if (key !== undefined) return (candidate) => matchesKey(candidate, key);
    const printable = printableOf(data);
    return (candidate) => printable !== undefined && printableOf(candidate) === printable;
  }

  // --- Storage permission repair confirmation (Refs #494). ---

  /**
   * Whether the latest snapshot still offers exactly the frozen assessment:
   * same generation, platform, and fixed target statuses. Anything else ends
   * the latch; it is never retargeted to a newer offer.
   */
  private peerRepairStillOffered(latch: PeerRepairLatch): boolean {
    const storage = this.peerUiSnapshot?.storage;
    if (storage === undefined || storage === null) return false;
    const repair = storage.repair;
    return repair.state === "offered" && repair.generation === latch.generation
      && storage.platform === latch.platform
      && JSON.stringify(repair.targets) === JSON.stringify(latch.targets);
  }

  private peerRepairFrameIdentity(
    latch: PeerRepairLatch,
    choice: "repair" | "cancel",
    cols: number,
    rows: number,
    repairRow: number,
    cancelRow: number,
  ): string {
    return JSON.stringify([
      latch.generation, latch.platform, JSON.stringify(latch.targets), choice, cols, rows, repairRow, cancelRow,
    ]);
  }

  /** Latches the offered assessment and opens its confirmation; sends nothing. */
  private openPeerRepairReview(): void {
    const storage = this.peerUiSnapshot?.storage;
    if (storage === undefined || storage === null || storage.repair.state !== "offered") {
      this.peerPaneError = "The permission repair is not offered now; nothing was sent";
      this.onInvalidate?.();
      return;
    }
    const repair = storage.repair;
    this.forgetDisplayedRoster();
    this.disposeFormField();
    this.formKind = undefined;
    this.peerDisplay = undefined;
    this.peerConfirmDisplayed = false;
    this.peerRemoveTarget = undefined;
    this.peerRevokeTarget = undefined;
    this.peerRepairLatch = Object.freeze({
      generation: repair.generation,
      platform: storage.platform,
      targets: Object.freeze(repair.targets.map((target) => Object.freeze({ ...target }))),
    });
    this.peerRepairChoice = "cancel";
    this.peerRepairLocalNotice = undefined;
    this.invalidatePeerRepairDisplay();
    this.confirmPurpose = "peer-repair";
    this._focus = "confirm";
    this.onInvalidate?.();
  }

  /**
   * Closes the confirmation without requesting anything. `returnToPane` keeps
   * the Network pane open (keyboard cancel); otherwise the whole pane closes.
   */
  private dismissPeerRepairReview(returnToPane: boolean, notice: string | undefined): void {
    this.peerRepairLatch = undefined;
    this.peerRepairLocalNotice = undefined;
    this.invalidatePeerRepairDisplay();
    this.confirmPurpose = "quit";
    if (returnToPane && this.peerUiSnapshot !== undefined) {
      this.formKind = "peer";
      this._focus = "form";
      this.peerPaneError = undefined;
      this.peerPaneNotice = notice;
    } else {
      this.closePeerPane();
      this._focus = "sidebar";
    }
    this.onInvalidate?.();
  }

  private peerRepairTargetText(target: PeerUiStorageTarget): string {
    const name = PEER_UI_STORAGE_OBJECT_NAMES[target.target];
    switch (target.status) {
      case "repairable":
        return target.reason === "extended-acl"
          ? `- ${name}: granting ACL entry will be removed`
          : `- ${name}: protection will be repaired`;
      case "protected":
        return `- ${name}: already protected, left unchanged`;
      case "absent":
        return `- ${name}: absent, not created`;
      case "not-assessed":
        return `- ${name}: not checked, left unchanged`;
      default:
        return `- ${name}: refused`;
    }
  }

  /**
   * The complete repair confirmation: fixed targets, protection rule, what is
   * preserved and excluded, the prior-access warning, and the deliberate
   * restart, plus Repair/Cancel. Nothing is ellipsized: a frame that cannot show
   * all of it mints no token, so nothing partial can authorize a repair.
   */
  private renderPeerRepairPane(cols: number, rows: number): { lines: string[] } {
    const tooSmall = (): { lines: string[] } => {
      this.invalidatePeerRepairDisplay();
      return this.renderTooSmall(cols, rows);
    };
    const latch = this.peerRepairLatch;
    if (latch === undefined) return tooSmall();
    const header = " Repair Network storage permissions? ";
    const targetLines: string[] = [];
    for (const target of latch.targets) {
      const wrapped = wrapExactField(this.peerRepairTargetText(target), cols, 4);
      if (wrapped === undefined) return tooSmall();
      targetLines.push(...wrapped);
    }
    const intro = wrapSentenceLines([
      "Only the protection of these existing items in the Pi agent directory changes:",
    ], cols);
    const body = wrapSentenceLines([
      latch.platform === "windows"
        ? "New protection: a protected access list for only your account, SYSTEM, and Administrators."
        : "New protection: owner-only access for your account (directories 0700, files 0600) with no ACL entry granting another account.",
      "Contents, the identity key, pins, receiving grants, saved settings, and destinations stay byte for byte; ownership is not changed.",
      "The agent directory, its parent folders, and every other file are not touched; nothing is created, deleted, or swept.",
      "Repair cannot undo earlier access: if another account could read these files, replace the identity key separately (see the manual identity replacement guide) and pair again.",
      "Afterwards Network stays unavailable until you restart Pi; nothing hosts or connects by itself.",
    ], cols);
    const hintLines = wrapHintLines(["up/down choose", "enter apply", "esc cancel"], cols);
    if (intro === undefined || body === undefined || hintLines === undefined || visibleWidth(header) > cols) {
      return tooSmall();
    }
    const noticeLines = this.peerRepairLocalNotice === undefined
      ? []
      : wrapHintLines([`! ${this.peerRepairLocalNotice}`], cols) ?? [];
    const bodyRows = 1 + intro.length + targetLines.length + body.length + noticeLines.length + 2 + hintLines.length;
    if (bodyRows > rows) return tooSmall();

    const lines: string[] = [wrapRow(header, cols, this.paint("header"))];
    for (const line of intro) lines.push(wrapRow(line, cols));
    for (const line of targetLines) lines.push(wrapRow(line, cols));
    for (const line of body) lines.push(wrapRow(line, cols));
    for (const line of noticeLines) lines.push(wrapRow(line, cols, this.paint("notice")));
    const repairRow = lines.length;
    lines.push(wrapRow(`${this.peerRepairChoice === "repair" ? "> " : "  "}Repair permissions`, cols,
      this.peerRepairChoice === "repair" ? this.paint("selected") : undefined));
    const cancelRow = lines.length;
    lines.push(wrapRow(`${this.peerRepairChoice === "cancel" ? "> " : "  "}Cancel`, cols,
      this.peerRepairChoice === "cancel" ? this.paint("selected") : undefined));
    lines.push(...blankLines(Math.max(0, rows - lines.length - hintLines.length)));
    for (const line of hintLines) lines.push(wrapRow(line, cols));

    if (!this.peerRepairStillOffered(latch)) {
      // A frozen assessment the coordinator no longer offers names no token.
      this.invalidatePeerRepairDisplay();
      return { lines };
    }
    const frameIdentity = this.peerRepairFrameIdentity(latch, this.peerRepairChoice, cols, rows, repairRow, cancelRow);
    const key = `${frameIdentity}\n${lines.join("\n")}`;
    if (this.peerRepairDisplay !== undefined && this.peerRepairDisplay.key === key) {
      this.peerRepairRendered = true;
      return { lines };
    }
    const token = this.peerRepairTokenSequence++;
    this.peerRepairDisplay = {
      identity: frameIdentity,
      key,
      token,
      generation: latch.generation,
      choice: this.peerRepairChoice,
      cols,
      rows,
      repairRow,
      cancelRow,
    };
    this.peerRepairWrittenToken = undefined;
    this.peerRepairRendered = true;
    return { lines };
  }

  private handlePeerRepairInput(data: string): void {
    if (this.consumeSavedActionClaim(data)) return;
    // Only deliberate initial presses act; held repeats/releases never do.
    if (isKeyRelease(data) || isKeyRepeat(data)) return;
    if (matchesKey(data, "escape")) {
      this.formEscapeClaimed = true;
      this.dismissPeerRepairReview(true, "Repair cancelled; nothing was changed");
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "tab")) {
      this.setPeerRepairChoice(this.peerRepairChoice === "repair" ? "cancel" : "repair");
      return;
    }
    if (matchesKey(data, "enter")) {
      this.applyPeerRepairChoice(data);
      return;
    }
    const printable = printableOf(data);
    if (printable === "y" || printable === "Y") {
      this.setPeerRepairChoice("repair");
      return;
    }
    if (printable === "n" || printable === "N") this.setPeerRepairChoice("cancel");
  }

  private setPeerRepairChoice(choice: "repair" | "cancel"): void {
    if (this.peerRepairChoice === choice) return;
    this.peerRepairChoice = choice;
    this.invalidatePeerRepairDisplay();
    this.peerRepairLocalNotice = choice === "repair"
      ? "Repair chosen; apply becomes available once this frame is written"
      : undefined;
    this.onInvalidate?.();
  }

  /**
   * Cancel closes the dialog and sends nothing. Repair emits one request only
   * for the exact CURRENT frame Main already settled with an actual writer
   * receipt; the held key is fenced so a repeat/release cannot send twice.
   */
  private applyPeerRepairChoice(data: string): void {
    if (this.peerRepairChoice === "cancel") {
      this.dismissPeerRepairReview(true, "Repair cancelled; nothing was changed");
      return;
    }
    const display = this.peerRepairDisplay;
    const latch = this.peerRepairLatch;
    if (display === undefined || latch === undefined || !this.isPeerRepairRenderCurrent(display.token)) {
      this.peerRepairLocalNotice = "No current dialog frame; no repair was requested";
      this.onInvalidate?.();
      return;
    }
    if (this.peerRepairWrittenToken !== display.token) {
      this.peerRepairLocalNotice = "No written receipt for this frame yet; no repair was requested";
      this.onInvalidate?.();
      return;
    }
    const generation = latch.generation;
    const renderToken = display.token;
    this.claimHeldAction(this.peerConsentActionMatcher(data));
    // Dispatch while this exact frame is still current: Main's synchronous
    // guard rechecks the written frame during its onAction handling.
    this.emit({ type: "peer-storage-repair", generation, renderToken });
    if (this.peerRepairLatch === latch) {
      this.dismissPeerRepairReview(true, "Repair requested; the coordinator reports the outcome");
    }
  }

  /**
   * The semantic intent one actionable network row acts on, read at the moment
   * the row is built. Toggles flip the opposite of the drawn state and Apply rows
   * send the current local drafts, so availability, the drawn toggle states, and
   * the exact draft values are all part of what a press was allowed to do.
   */
  private peerPaneRowIntent(kind: PeerActionRowKind): PeerPaneRowIntent {
    const settings = this.peerUiSnapshot?.settings ?? null;
    const known = settings !== null;
    const bindHost = this.peerBindHostDraft;
    const bindPort = this.peerBindPortDraft;
    const add = this.peerAddDraft;
    switch (kind) {
      // Both hosting rows send the drawn listen endpoint together with the
      // opposite-or-remembered hosting state the row displayed.
      case "toggle-hosting":
      case "apply-hosting":
        return [kind, known, settings?.hostingEnabled ?? null, bindHost, bindPort];
      case "edit-bind-host":
        return [kind, known, bindHost];
      case "edit-bind-port":
        return [kind, known, bindPort];
      case "toggle-auto":
        return [kind, known, settings?.autoReconnect ?? null];
      case "toggle-bell":
        return [kind, known, settings?.bellEnabled ?? null];
      case "toggle-viewer-input":
        return [kind, known, settings?.viewerNativeInputEnabled ?? null];
      case "toggle-history-delete":
        return [kind, known, settings?.remoteHistoryDeleteEnabled ?? null];
      case "toggle-remote-review-settings":
        return [kind, known, settings?.remoteReviewSettingsEnabled ?? null];
      case "toggle-bidirectional-sync":
        return [kind, known, settings?.bidirectionalSyncEnabled ?? null];
      case "toggle-relay-hosts":
        return [kind, known, settings?.relayHostsEnabled ?? null];
      case "toggle-allow-host-relay":
        return [kind, known, settings?.allowHostRelay ?? null];
      case "toggle-inter-session-communication":
        return [kind, known, settings?.interSessionCommunicationEnabled ?? null];
      case "repair-storage": {
        // The row opens a review of exactly the offered assessment it drew.
        const repair = this.peerUiSnapshot?.storage?.repair;
        return repair?.state === "offered"
          ? [kind, repair.generation, JSON.stringify(repair.targets)]
          : [kind, null, null];
      }
      // Opening the menu shows the whole draft, so the whole draft is its intent.
      case "add-host":
      case "apply-add":
        return [kind, add.label, add.host, add.port];
      case "edit-add-label":
        return [kind, add.label];
      case "edit-add-host":
        return [kind, add.host];
      case "edit-add-port":
        return [kind, add.port];
      // The address-edit rows carry the frozen destination endpoint the form
      // drew, so a captured frame can only ever emit the edit it displayed.
      case "edit-host-address":
        return [kind, this.peerEditHostDraft];
      case "apply-edit-host": {
        const target = this.peerEditTarget;
        return target === undefined
          ? [kind, null]
          : [kind, target.hostId, target.host, target.port, this.peerEditHostDraft];
      }
    }
  }

  /** Selectable network-panel rows, built fresh from the attached snapshot. */
  private buildPeerPaneRows(): readonly PeerPaneRow[] {
    // The Add-destination menu is its own field menu: the draft's three fields
    // and one explicit Add action, reachable in any order like the Listen rows.
    if (this.peerAddMenuOpen) {
      return (["edit-add-label", "edit-add-host", "edit-add-port", "apply-add"] as const)
        .map((kind) => ({ key: kind, kind, intent: this.peerPaneRowIntent(kind) }));
    }
    // The address edit is its own field menu on one frozen destination: the
    // address field and the single Save address and reconnect action. The port
    // is displayed as fixed and is never an editable row.
    if (this.peerEditMenuOpen) {
      return (["edit-host-address", "apply-edit-host"] as const)
        .map((kind) => ({ key: kind, kind, intent: this.peerPaneRowIntent(kind) }));
    }
    const rows: PeerPaneRow[] = [];
    // The storage repair row exists only while the coordinator offers it.
    if (this.peerUiSnapshot?.storage?.repair.state === "offered") {
      rows.push({ key: "repair-storage", kind: "repair-storage", intent: this.peerPaneRowIntent("repair-storage") });
    }
    rows.push(...([
      "toggle-hosting",
      "edit-bind-host",
      "edit-bind-port",
      "apply-hosting",
      "toggle-auto",
      "toggle-bell",
      "toggle-viewer-input",
      "toggle-history-delete",
      "toggle-remote-review-settings",
      "toggle-bidirectional-sync",
      "toggle-relay-hosts",
      "toggle-allow-host-relay",
      "toggle-inter-session-communication",
      "add-host",
    ] as const).map((kind) => ({ key: kind, kind, intent: this.peerPaneRowIntent(kind) })));
    const snapshot = this.peerUiSnapshot;
    if (snapshot === undefined) return rows;
    // Destination management (#788) draws the saved direct destinations, which
    // the coordinator reports separately only when they diverge from the logical
    // hosts. Owner facts (the remote roster rows) always come from `hosts`.
    const logicalHosts = snapshot.hosts ?? [];
    const logicalById = new Map(logicalHosts.map((host) => [host.id, host] as const));
    const managedHosts = peerManagedHosts(snapshot) ?? [];
    const pushRemoteRows = (host: PeerUiHost): void => {
      const rosterRows = host.roster.rows;
      // rows === null is "no complete observation": never fabricate empty rows.
      if (rosterRows === null) return;
      const rosterState = host.roster.state === "stale" ? "stale" : "current";
      for (const row of rosterRows) {
        rows.push({
          key: `remote:${host.id}:${row.id}`,
          kind: "remote",
          hostId: host.id,
          hostLabel: host.label,
          rosterState,
          row,
          ...(host.relayLabel === undefined ? {} : { relayLabel: host.relayLabel }),
          ...(host.roster.backendReported === false ? { backendReported: false } : {}),
        });
      }
    };
    const shown = new Set<string>();
    for (const host of managedHosts) {
      rows.push({ key: `host:${host.id}`, kind: "host", host });
      // Each destination carries its own drawn Edit address row, so the whole
      // edit is reachable by Enter and by an ordinary press on that written row.
      // A route-only entry has no endpoint of its own to edit.
      if (!peerHostRouteOnly(host)) rows.push({ key: `edit-host:${host.id}`, kind: "edit-host", host });
      const logical = logicalById.get(host.id);
      if (logical !== undefined) {
        shown.add(host.id);
        pushRemoteRows(logical);
      }
    }
    // Logical hosts with no saved destination (relayed, route-only) contribute
    // only their informational roster rows: no Connect/Disconnect/Remove/Edit row.
    for (const host of logicalHosts) {
      if (!shown.has(host.id)) pushRemoteRows(host);
    }
    for (const peer of snapshot.trustedPeers ?? []) {
      rows.push({ key: `trusted:${peer.id}`, kind: "trusted", peer });
    }
    for (const consent of this.orderedPeerConsents()) {
      rows.push({ key: `consent:${consent.id}`, kind: "consent", consent });
    }
    return rows;
  }

  private peerPaneRowKeys(): string {
    return this.buildPeerPaneRows().map((row) => row.key).join("|");
  }

  private normalizePeerSelection(paneRows: readonly PeerPaneRow[]): number {
    if (paneRows.length === 0) {
      this.peerSelectedKey = undefined;
      return -1;
    }
    const index = paneRows.findIndex((row) => row.key === this.peerSelectedKey);
    if (index >= 0) return index;
    this.peerSelectedKey = paneRows[0]?.key;
    return 0;
  }

  private peerScrollWindow(selectedIndex: number, listRows: number, count: number): number {
    const maxTop = Math.max(0, count - 1);
    let top = Math.min(Math.max(this.peerPaneTop, 0), maxTop);
    if (selectedIndex < top) {
      top = selectedIndex;
    } else if (selectedIndex >= top + listRows) {
      top = selectedIndex - listRows + 1;
    }
    this.peerPaneTop = top;
    return top;
  }

  private movePeerSelection(delta: number): void {
    const paneRows = this.buildPeerPaneRows();
    if (paneRows.length === 0) return;
    const current = paneRows.findIndex((row) => row.key === this.peerSelectedKey);
    const next = current < 0
      ? (delta > 0 ? 0 : paneRows.length - 1)
      : (current + delta + paneRows.length) % paneRows.length;
    this.peerSelectedKey = paneRows[next]?.key;
    this.peerPaneError = undefined;
  }

  private peerStatusSegments(snapshot: PeerUiSnapshot): string[] {
    const settings = snapshot.settings;
    const segments = [
      settings === null
        ? "hosting: unknown (settings unavailable)"
        : `hosting: ${settings.hostingEnabled ? "enabled" : "disabled"}`,
    ];
    const listener = snapshot.listener;
    if (listener.state === "listening") {
      // A bound IPv6 address is bracketed so the endpoint reads `[::]:8088`
      // rather than the ambiguous `:::8088`. Display-only formatting.
      const host = listener.host === null ? "" : ` on ${peerBracketHost(listener.host)}`;
      const port = listener.port === null ? "" : `:${listener.port}`;
      segments.push(`listener: listening${host}${port}`);
    } else if (listener.state === "error") {
      const message = listener.message === null
        ? ""
        : ` (${sanitizeBounded(listener.message, ERROR_TEXT_MAX_CODEPOINTS)})`;
      segments.push(`listener: error${message}`);
    } else {
      segments.push(`listener: ${listener.state}`);
    }
    segments.push(`auto: ${settings === null ? "unknown" : settings.autoReconnect ? "on" : "off"}`);
    segments.push(`bell: ${settings === null ? "unknown" : settings.bellEnabled ? "on" : "off"}`);
    const managedHosts = peerManagedHosts(snapshot);
    segments.push(managedHosts === null
      ? "destinations: unavailable"
      : `destinations: ${managedHosts.length}`);
    segments.push(snapshot.trustedPeers === null
      ? "receiving: unavailable"
      : `receiving: ${snapshot.trustedPeers.length}`);
    return segments;
  }

  private peerIdentityText(snapshot: PeerUiSnapshot): string {
    if (snapshot.identityFingerprint === null) {
      return snapshot.status === "loading" ? "identity key: loading" : "identity key: unavailable";
    }
    return `identity key: ${sanitizeBounded(snapshot.identityFingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS)}`;
  }

  private relayMarker(): string {
    return `${this.paint("secondary")}~\x1b[0m`;
  }

  private peerPaneRowText(row: PeerPaneRow, cols: number, selected = false): string {
    const settings = this.peerUiSnapshot?.settings ?? null;
    switch (row.kind) {
      case "toggle-hosting":
        return `Hosting: ${settings === null ? "unknown" : settings.hostingEnabled ? "enabled" : "disabled"} (enter to ${settings?.hostingEnabled === true ? "disable" : "enable"})`;
      case "edit-bind-host":
        return `Listen address: ${this.peerBindHostDraft.length > 0 ? sanitizeBounded(this.peerBindHostDraft, PEER_ADDRESS_MAX_CODEPOINTS) : "(not set)"} (enter to edit)`;
      case "edit-bind-port":
        return `Listen port: ${this.peerBindPortDraft.length > 0 ? sanitizeBounded(this.peerBindPortDraft, 16) : "(not set)"} (enter to edit)`;
      case "apply-hosting":
        return `Apply listen address/port${this.peerBindDirty ? " (unsaved changes)" : ""}`;
      case "toggle-auto":
        return `Auto reconnect: ${settings === null ? "unknown" : settings.autoReconnect ? "on" : "off"} (enter to toggle)`;
      case "toggle-bell":
        return `Incoming bell: ${settings === null ? "unknown" : settings.bellEnabled ? "on" : "off"} (enter to toggle)`;
      case "toggle-viewer-input":
        return `Remote input/copy: ${settings === null ? "unknown" : settings.viewerNativeInputEnabled ? "on" : "off"} (enter to toggle)`;
      case "toggle-history-delete":
        return `Allow remote history deletion: ${settings === null ? "unknown" : settings.remoteHistoryDeleteEnabled ? "on" : "off"} (enter to toggle)`;
      case "toggle-remote-review-settings": {
        // At the narrow pane used by an 80-column terminal the full label would be
        // clipped before On/Off. Keep the setting identity and its state visible by
        // drawing a compact row there; if even that is clipped, this row's frame
        // carries `complete: false` and authorizes nothing.
        const state = settings === null
          ? "unknown"
          : settings.remoteReviewSettingsEnabled === undefined
            ? "off (unavailable here)"
            : `${settings.remoteReviewSettingsEnabled ? "on" : "off"} (enter to toggle)`;
        const full = `Allow remote configuration of review settings: ${state}`;
        if (visibleWidth(`  ${full}`) <= cols) return full;
        const compactState = settings === null
          ? "unknown"
          : settings.remoteReviewSettingsEnabled === undefined
            ? "unavailable"
            : `${settings.remoteReviewSettingsEnabled ? "on" : "off"} (enter)`;
        return `Remote review settings: ${compactState}`;
      }
      case "toggle-bidirectional-sync":
      case "toggle-relay-hosts":
      case "toggle-allow-host-relay":
      case "toggle-inter-session-communication": {
        // Same compact rule as the remote-review row: the exact label is drawn
        // whenever it fits; a narrow pane keeps identity and state visible with a
        // shorter label, and a still-clipped frame carries `complete: false` and
        // authorizes nothing.
        const text = PEER_NETWORK_OPT_IN_TEXT[row.kind];
        const value = settings === null ? null : settings[text.setting];
        const state = settings === null
          ? "unknown"
          : value === undefined
            ? "off (unavailable here)"
            : `${value ? "on" : "off"} (enter to toggle)`;
        const full = `${text.label}: ${state}`;
        if (visibleWidth(`  ${full}`) <= cols) return full;
        const compactState = settings === null
          ? "unknown"
          : value === undefined
            ? "unavailable"
            : `${value ? "on" : "off"} (enter)`;
        return `${text.compact}: ${compactState}`;
      }
      case "repair-storage":
        return "Repair Network storage permissions... (enter to review)";
      case "add-host":
        return "Add destination";
      case "edit-host":
        return "Edit address (enter to edit)";
      case "edit-add-label":
        return `Name: ${this.peerAddDraft.label.length > 0 ? sanitizeBounded(this.peerAddDraft.label, PEER_LABEL_MAX_CODEPOINTS) : "(not set)"} (enter to edit)`;
      case "edit-add-host":
        return `Host: ${this.peerAddDraft.host.length > 0 ? sanitizeBounded(this.peerAddDraft.host, PEER_ADDRESS_MAX_CODEPOINTS) : "(not set)"} (enter to edit)`;
      case "edit-add-port":
        return `Port: ${this.peerAddDraft.port.length > 0 ? sanitizeBounded(this.peerAddDraft.port, 16) : "(not set)"} (enter to edit)`;
      case "apply-add":
        return "Add destination (enter to add)";
      case "edit-host-address":
        return `Address: ${this.peerEditHostDraft.length > 0 ? sanitizeBounded(this.peerEditHostDraft, PEER_ADDRESS_MAX_CODEPOINTS) : "(not set)"} (enter to edit)`;
      case "apply-edit-host":
        return "Save address and reconnect (enter to save)";
      case "host": {
        const host = row.host;
        const endpoint = peerHostRouteOnly(host)
          ? host.relayLabel === undefined
            ? "(no saved address)"
            : `via ${sanitizeBounded(host.relayLabel, PEER_LABEL_MAX_CODEPOINTS)}`
          : `${peerBracketHost(host.host)}:${host.port}`;
        const fingerprint = host.fingerprint === null
          ? "key unknown"
          : `key ${sanitizeBounded(host.fingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS)}`;
        const roster = host.roster.state === "current"
          ? `roster current (${host.roster.rows === null ? "unknown" : host.roster.rows.length})`
          : host.roster.state === "stale"
            ? `roster stale (${host.roster.rows === null ? "rows unknown" : `${host.roster.rows.length} last seen`})`
            : "roster never observed";
        const flags = [
          host.previouslyConnected ? "" : "never connected",
          host.reconnectSuppressed ? "auto retry suppressed until Connect" : "",
          host.message === null ? "" : sanitizeBounded(host.message, ERROR_TEXT_MAX_CODEPOINTS),
        ].filter((flag) => flag.length > 0);
        const suffix = flags.length === 0 ? "" : ` — ${flags.join(" | ")}`;
        return `${sanitizeBounded(host.label, PEER_LABEL_MAX_CODEPOINTS)} ${endpoint} — ${host.state} — ${fingerprint} — ${roster}${suffix}`;
      }
      case "trusted":
        return `${sanitizeBounded(row.peer.label, PEER_LABEL_MAX_CODEPOINTS)} — receiving grant ${row.peer.hasInboundGrant ? "allowed" : "none observed"} — key ${sanitizeBounded(row.peer.fingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS)}`;
      case "consent": {
        const endpoint = row.consent.endpoint === null
          ? "endpoint not provided"
          : sanitizeBounded(row.consent.endpoint, PEER_ENDPOINT_MAX_CODEPOINTS);
        return `! ${sanitizeBounded(row.consent.label, PEER_LABEL_MAX_CODEPOINTS)} — from ${endpoint} — ${this.peerConsentWindowText(row.consent)} (enter to review)`;
      }
      case "remote": {
        const facts = remoteSessionStatusFacts(row.row, row.backendReported);
        const stale = row.rosterState === "stale" ? " [stale]" : "";
        const error = row.row.error === undefined
          ? ""
          : ` | error: ${sanitizeBounded(row.row.error, ERROR_TEXT_MAX_CODEPOINTS)}`;
        const title = sanitizeBounded(row.row.label, ITEM_LABEL_INPUT_MAX_CODEPOINTS);
        const workspace = sanitizeBounded(row.row.workspace, SAVED_WORKSPACE_MAX_CODEPOINTS);
        const hostLabel = sanitizeBounded(row.hostLabel, PEER_LABEL_MAX_CODEPOINTS);
        const details = ` | ${cardStatusText(facts)} | ${cardBackgroundText(facts)} | ${workspace}${error}`;
        if (row.relayLabel === undefined) return `- ${hostLabel}: ${title}${stale}${details}`;
        // Keep the marker at all widths. A highlighted row keeps its selection color.
        const owner = (selected ? "~" : this.relayMarker()) + hostLabel;
        const wide = `- ${owner} via ${sanitizeBounded(row.relayLabel, PEER_LABEL_MAX_CODEPOINTS)}: ${title}${stale}`;
        const summary = visibleWidth(`  ${wide}`) <= cols ? wide : `- ${owner}: ${title}${stale}`;
        if (stale === "") return `${summary}${details}`;
        // Keep the stale marker even when the compact summary itself overflows,
        // and clip only the details (never the summary) when it just fits.
        const remaining = cols - visibleWidth(`  ${summary}`);
        if (remaining < 0) return `- [stale] ${owner}: ${title}${details}`;
        return remaining < 4 ? summary : `${summary}${truncateToWidth(details, remaining, "...")}`;
      }
    }
  }

  private renderPeerPane(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    this.peerDisplay = undefined;
    // Every render re-derives the opt-in candidate; an early too-small return
    // leaves none, so no older written highlight can authorize Enter.
    const previousOptIn = this.peerOptInDisplay;
    this.peerOptInDisplay = undefined;
    const snapshot = this.peerUiSnapshot;
    if (snapshot === undefined) return this.renderTooSmall(cols, rows);
    const addMenu = this.peerAddMenuOpen;
    const editMenu = this.peerEditMenuOpen && !addMenu;
    const header = addMenu
      ? " Add destination "
      : editMenu
        ? " Edit address "
        : " Network ";
    const statusLines = wrapHintLines(this.peerStatusSegments(snapshot), cols);
    const identityLines = wrapBoundedField(this.peerIdentityText(snapshot), cols, 2);
    // Sanitized storage why/mitigation lines: fixed text from closed facts only.
    const storageLines = addMenu || editMenu || snapshot.storage === undefined || snapshot.storage === null
      ? []
      : wrapSentenceLines(describePeerUiStorage(snapshot.storage), cols) ?? [];
    // The edit menu always names the one destination it acts on, with its fixed
    // port, so the operator can never be unsure which endpoint the edit replaces.
    const editIdentityLines = editMenu
      ? wrapHintLines([this.peerEditIdentityText()], cols)
      : ([] as string[]);
    const noticeLinesFor = (localNotice: string | undefined): string[] => {
      const notices = [snapshot.notice, this.peerPaneError, localNotice]
        .filter((message): message is string => typeof message === "string" && message.trim().length > 0)
        .map((message) => `! ${sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS)}`);
      return notices.length === 0 ? [] : wrapHintLines(notices, cols) ?? [];
    };
    const footerLines = wrapHintLines(addMenu || editMenu
      ? [
        `${this.toggleLabel} toggle`,
        "up/down select",
        "enter edit",
        "esc back",
      ]
      : [
        `${this.toggleLabel} toggle`,
        "up/down select",
        "enter open",
        "c connect",
        "x disconnect",
        "r remove",
        "v revoke",
        "esc back",
      ], cols);
    if (statusLines === undefined || footerLines === undefined || editIdentityLines === undefined) {
      return this.renderTooSmall(cols, rows);
    }
    const fixedRows = 1 + statusLines.length + identityLines.length + storageLines.length
      + editIdentityLines.length + footerLines.length;
    let noticeLines = noticeLinesFor(this.peerPaneNotice);
    // A scoped opt-in's own local request acknowledgement (#1020) must never take
    // the line its selected control needs for the scope help: omit only that
    // acknowledgement when doing so restores room for the row and its scope.
    // Coordinator notices and errors are always kept, and the scope is still
    // required to be drawn before the control can act.
    const selectedKind = this.peerSelectedKey;
    const selectedText = !addMenu && !editMenu && selectedKind !== undefined
      && isPeerOptInRowKind(selectedKind as PeerPaneRow["kind"])
      ? PEER_NETWORK_OPT_IN_TEXT[selectedKind as PeerOptInRowKind]
      : undefined;
    if (selectedText !== undefined && selectedText.scope !== null && selectedText.requested !== null
      && this.peerPaneNotice === selectedText.requested && rows - fixedRows - noticeLines.length < 2) {
      const withoutRequest = noticeLinesFor(undefined);
      if (rows - fixedRows - withoutRequest.length >= 2) noticeLines = withoutRequest;
    }
    const listRows = rows - fixedRows - noticeLines.length;
    if (listRows < 1) return this.renderTooSmall(cols, rows);
    const paneRows = this.buildPeerPaneRows();
    const selectedIndex = this.normalizePeerSelection(paneRows);
    let top = this.peerScrollWindow(Math.max(0, selectedIndex), listRows, paneRows.length);
    // A row with scope help (#1020) also needs the help line under it: when that
    // row falls inside the window, re-derive the window one line shorter so the
    // help never pushes the highlighted row out of the drawn list.
    const helpIndex = paneRows.findIndex((row) => peerPaneRowScope(row) !== null);
    if (listRows > 1 && helpIndex >= top && helpIndex < top + listRows) {
      top = this.peerScrollWindow(Math.max(0, selectedIndex), listRows - 1, paneRows.length);
    }
    const lines: string[] = [wrapRow(header, cols, this.paint("header"))];
    // The pane's own status segments (hosting, listener, auto, bell, counts)
    // are host-owned text: they read as secondary rows, and their WORDS stay
    // the whole meaning — no state is conveyed by color alone.
    for (const line of statusLines) lines.push(wrapRow(line, cols, this.paint("secondary")));
    for (const line of identityLines) lines.push(wrapRow(line, cols, this.paint("secondary")));
    for (const line of storageLines) lines.push(wrapRow(line, cols, this.paint("secondary")));
    for (const line of noticeLines) lines.push(wrapRow(line, cols, this.paint("notice")));
    for (const line of editIdentityLines) lines.push(wrapRow(line, cols, this.paint("secondary")));
    const drawn: DisplayedPeerRow[] = [];
    let used = 0;
    for (let index = top; index < paneRows.length && used < listRows; index += 1) {
      const row = paneRows[index];
      const selected = index === selectedIndex;
      const prefix = selected ? "> " : "  ";
      const rowText = this.peerPaneRowText(row, cols, selected);
      // Scope help is drawn on the next line, before the control can act: a row
      // whose help has no room or no fitting variant is not complete.
      const scope = peerPaneRowScope(row);
      const help = scope === null || used + 1 >= listRows
        ? undefined
        : scope.find((variant) => visibleWidth(`${PEER_SCOPE_HELP_INDENT}${variant}`) <= cols);
      const complete = visibleWidth(`${prefix}${rowText}`) <= cols && (scope === null || help !== undefined);
      // Record the written row position so a pointer target is the geometry the
      // operator actually saw, never an index a later snapshot could reuse. A
      // truncated row records that it did not carry its whole text.
      drawn.push({ paneRow: lines.length, row, complete });
      lines.push(wrapRow(
        `${prefix}${rowText}`,
        cols,
        selected ? this.paint("selected") : undefined,
      ));
      used += 1;
      if (help !== undefined) {
        // Informational only: no entry is recorded, so a press here acts on nothing.
        lines.push(wrapRow(`${PEER_SCOPE_HELP_INDENT}${help}`, cols, this.paint("secondary")));
        used += 1;
      }
    }
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols));
    this.peerDisplay = {
      cols,
      rows,
      signature: paneRows.map((row) => row.key).join("|"),
      selectedKey: paneRows[selectedIndex]?.key,
      entries: drawn,
    };
    this.recordPeerOptInDisplay(cols, rows, paneRows[selectedIndex]?.key, drawn, previousOptIn);
    return { lines };
  }

  /**
   * Keeps the opt-in token for an identical drawn highlight (so an ordinary
   * repaint keeps its written receipt) and mints a fresh one for any change of
   * row, intent, text, position, completeness, or geometry.
   */
  private recordPeerOptInDisplay(
    cols: number,
    rows: number,
    selectedKey: string | undefined,
    drawn: readonly DisplayedPeerRow[],
    previous: DisplayedPeerOptIn | undefined,
  ): void {
    const entry = selectedKey === undefined || this.peerAddMenuOpen || this.peerEditMenuOpen
      ? undefined
      : drawn.find((candidate) => candidate.row.key === selectedKey);
    if (entry === undefined || !isPeerOptInRowKind(entry.row.kind) || !entry.complete) {
      this.peerOptInDisplay = undefined;
      return;
    }
    const identity = this.peerOptInIdentity(entry, cols, rows);
    this.peerOptInDisplay = previous?.identity === identity
      ? previous
      : { token: this.nextPeerOptInToken++, identity };
  }

  private handlePeerPaneInput(data: string): void {
    // There is no text target in this pane: pasted bodies are opaque.
    if (this.routeBracketedPaste(data)) return;
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    if (this.handleReservedToggle(data, () => this.closePeerPane())) return;
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return;
    }
    if (this.consumeSavedActionClaim(data)) return;
    if (isKeyRelease(data)) return;
    if (matchesKey(data, "up")) {
      this.movePeerSelection(-1);
      this.onInvalidate?.();
      return;
    }
    if (matchesKey(data, "down")) {
      this.movePeerSelection(1);
      this.onInvalidate?.();
      return;
    }
    if (matchesKey(data, "escape")) {
      this.formEscapeClaimed = true;
      if (this.peerAddMenuOpen) {
        // Escape leaves the Add-destination menu for the network pane. The
        // local draft is kept, nothing is sent, and the held key is claimed so
        // its repeat/release cannot hide the roster.
        this.closePeerAddMenu();
        return;
      }
      if (this.peerEditMenuOpen) {
        // Escape cancels the address edit the same way: the destination keeps
        // its saved address, no command is emitted, and no reconnect happens.
        this.closePeerEditMenu();
        return;
      }
      this.closePeerPane();
      if (this.settingsPaneReturn) {
        // Entered from the grouped Settings menu, so Back returns THROUGH that
        // menu. A directly opened Network pane (a programmatic seam) keeps its
        // existing straight-to-roster behavior.
        this.returnToSettingsMenu();
        return;
      }
      this._focus = "sidebar";
      this.onInvalidate?.();
      return;
    }
    if (matchesKey(data, "enter")) {
      if (isKeyRepeat(data)) return;
      this.activatePeerPaneRow();
      return;
    }
    if (isKeyRepeat(data)) return;
    const printable = printableOf(data);
    // The Add-destination and address-edit menus show no destination or
    // permission row, so the host-action keys are not offered there and do
    // nothing; Enter, Up/Down, and Escape are their whole navigation surface.
    if (this.peerAddMenuOpen || this.peerEditMenuOpen) return;
    if (printable === "c" || printable === "C") {
      this.requestPeerConnect();
      return;
    }
    if (printable === "x" || printable === "X") {
      this.requestPeerDisconnect();
      return;
    }
    if (printable === "r" || printable === "R") {
      this.requestPeerRemoveConfirmation();
      return;
    }
    if (printable === "v" || printable === "V") {
      this.requestPeerRevokeConfirmation();
    }
  }

  /** Acts only on a row the last complete network-pane render actually drew. */
  private selectedPeerPaneRow(): PeerPaneRow | undefined {
    const display = this.peerDisplay;
    // The keyboard acts on the drawn highlight only: a newer highlight the
    // current frame never drew is not a target.
    if (display === undefined || display.selectedKey !== this.peerSelectedKey) return undefined;
    return this.drawnPeerPaneRow(display.selectedKey ?? "");
  }

  /** The row the current complete network render actually drew for `key`. */
  private drawnPeerPaneRow(key: string): PeerPaneRow | undefined {
    const display = this.peerDisplay;
    if (display === undefined || this.formKind !== "peer" || this._focus !== "form" || !this._visible) {
      return undefined;
    }
    if (display.signature !== this.peerPaneRowKeys()) return undefined;
    const entry = display.entries.find((candidate) => candidate.row.key === key);
    const drawn = entry?.row;
    if (entry === undefined || drawn === undefined) return undefined;
    // The remote-review opt-in is the one row whose state can otherwise be
    // clipped away while the row stays actionable; a truncated frame draws only
    // an unavailable/unknown-looking line and must never toggle anything.
    if (drawn.kind === "toggle-remote-review-settings" && !entry.complete) return undefined;
    // The Network opt-ins (#788) are protected the same way.
    if (isPeerOptInRowKind(drawn.kind) && !entry.complete) return undefined;
    // The row the current state would draw must still carry the same immutable
    // identity and the same semantic intent the operator was shown: a toggle
    // never flips the opposite of the drawn state, and an Apply never sends a
    // draft or endpoint the drawn frame never displayed. Stale intents refuse
    // rather than reinterpret the row.
    const current = this.buildPeerPaneRows().find((row) => row.key === key);
    if (current === undefined || !samePeerPaneRow(current, drawn)) return undefined;
    return drawn;
  }

  private activatePeerPaneRow(): void {
    const row = this.selectedPeerPaneRow();
    if (row === undefined) {
      this.peerPaneError = "The network pane changed; review it before acting";
      this.onInvalidate?.();
      return;
    }
    // A Network opt-in (#788) toggles from the keyboard only when the exact
    // highlight, complete row, and intent were actually written: a newer
    // candidate held behind the writer never acts on what the operator saw.
    if (isPeerOptInRowKind(row.kind) && !this.peerOptInWritten()) {
      this.peerPaneError = "The network pane changed or is not yet displayed; review it before acting";
      this.onInvalidate?.();
      return;
    }
    this.performPeerPaneAction(row);
  }

  /**
   * The network pane's single row-activation routine. The Enter key (on the
   * drawn highlight) and a pointer press (on a drawn row) both arrive here with
   * an already-authorized row, so neither path duplicates a menu action.
   * Consent rows only OPEN their review, host/trusted/remote rows stay
   * informational, and removal and revoke stay on their own explicitly
   * confirmed keyboard paths.
   */
  private performPeerPaneAction(row: PeerPaneRow): void {
    const settings = this.peerUiSnapshot?.settings ?? null;
    switch (row.kind) {
      case "toggle-hosting":
        this.requestPeerListener(settings?.hostingEnabled !== true);
        return;
      case "edit-bind-host":
        this.openPeerFieldForm("bind-host");
        return;
      case "edit-bind-port":
        this.openPeerFieldForm("bind-port");
        return;
      case "apply-hosting":
        this.requestPeerListener(settings?.hostingEnabled === true);
        return;
      case "toggle-auto":
        this.emit({ type: "peer-auto-reconnect", enabled: settings?.autoReconnect !== true });
        this.peerPaneNotice = "Auto reconnect change requested; the coordinator reports the saved setting";
        this.peerPaneError = undefined;
        this.onInvalidate?.();
        return;
      case "toggle-bell":
        this.emit({ type: "peer-bell", enabled: settings?.bellEnabled !== true });
        this.peerPaneNotice = "Bell change requested; the coordinator reports the saved setting";
        this.peerPaneError = undefined;
        this.onInvalidate?.();
        return;
      case "toggle-viewer-input":
        // Viewer side only: this sidebar's own remote pane. The drawn known state
        // is required, so an unknown or unavailable settings fact sends nothing.
        if (settings === null) {
          this.peerPaneError = "Network settings are unavailable; no remote input/copy change was sent";
          this.onInvalidate?.();
          return;
        }
        this.emit({ type: "peer-viewer-native-input", enabled: !settings.viewerNativeInputEnabled });
        this.peerPaneNotice = "Remote input/copy change requested for this viewer only; the coordinator reports the saved setting";
        this.peerPaneError = undefined;
        this.onInvalidate?.();
        return;
      case "toggle-history-delete":
        // Owner side only: what this host exposes to its paired viewers. It never
        // changes local Saved deletion here.
        if (settings === null) {
          this.peerPaneError = "Network settings are unavailable; no history deletion change was sent";
          this.onInvalidate?.();
          return;
        }
        this.emit({ type: "peer-remote-history-delete", enabled: !settings.remoteHistoryDeleteEnabled });
        this.peerPaneNotice = "Remote history deletion policy change requested for this host; the coordinator reports the saved setting";
        this.peerPaneError = undefined;
        this.onInvalidate?.();
        return;
      case "toggle-remote-review-settings":
        // Owner side only: this host's opt-in for later remote Review-settings
        // configuration. An older DTO without the fact is unavailable, never Off
        // authority to guess.
        if (settings === null || settings.remoteReviewSettingsEnabled === undefined) {
          this.peerPaneError = "Remote review configuration settings are unavailable; nothing was sent";
          this.onInvalidate?.();
          return;
        }
        this.emit({ type: "peer-remote-review-settings", enabled: !settings.remoteReviewSettingsEnabled });
        this.peerPaneNotice = "Remote review configuration change requested for this host; the coordinator reports the saved setting";
        this.peerPaneError = undefined;
        this.onInvalidate?.();
        return;
      case "toggle-bidirectional-sync":
      case "toggle-relay-hosts":
      case "toggle-allow-host-relay":
      case "toggle-inter-session-communication": {
        // Saved Network opt-ins (#788, #1020). An older DTO without the fact is
        // unavailable, never Off authority to guess, and sends nothing.
        const text = PEER_NETWORK_OPT_IN_TEXT[row.kind];
        const value = settings === null ? undefined : settings[text.setting];
        if (value === undefined) {
          this.peerPaneError = `${text.label} is unavailable; nothing was sent`;
          this.onInvalidate?.();
          return;
        }
        this.emit({ type: text.command, enabled: !value });
        this.peerPaneNotice = text.requested
          ?? `${text.label} change requested; the coordinator reports the saved setting`;
        this.peerPaneError = undefined;
        this.onInvalidate?.();
        return;
      }
      case "repair-storage":
        this.openPeerRepairReview();
        return;
      case "add-host":
        this.openPeerAddMenu();
        return;
      case "edit-add-label":
        this.openPeerFieldForm("add-label");
        return;
      case "edit-add-host":
        this.openPeerFieldForm("add-host");
        return;
      case "edit-add-port":
        this.openPeerFieldForm("add-port");
        return;
      case "apply-add":
        this.requestPeerAdd();
        return;
      case "edit-host-address":
        this.openPeerFieldForm("edit-host");
        return;
      case "apply-edit-host":
        this.requestPeerEditHost();
        return;
      case "host": {
        const label = sanitizeBounded(row.host.label, PEER_LABEL_MAX_CODEPOINTS);
        this.peerPaneError = undefined;
        this.peerPaneNotice = `Selected ${label}; c connect, x disconnect, r remove`;
        this.onInvalidate?.();
        return;
      }
      case "edit-host":
        // The row carries the destination it was drawn for, so the frozen edit
        // target is the row the operator activated, never whatever is
        // highlighted now.
        this.openPeerEditMenu(row.host);
        return;
      case "trusted": {
        const label = sanitizeBounded(row.peer.label, PEER_LABEL_MAX_CODEPOINTS);
        const grant = row.peer.hasInboundGrant ? "" : " (no grant observed)";
        this.peerPaneNotice = `Receiving permission for ${label}${grant}; v revoke`;
        this.peerPaneError = undefined;
        this.onInvalidate?.();
        return;
      }
      case "consent":
        this.openPeerConsentReview(row.consent);
        return;
      case "remote":
        // Metadata-only: no local select/resume/create/stop/remove/rename
        // action, no focus change, and the native content owner is untouched.
        this.peerPaneError = undefined;
        this.peerPaneNotice = `Remote session metadata only (${row.rosterState}): local display is not available in this version`;
        this.onInvalidate?.();
        return;
    }
  }

  private requestPeerListener(enabled: boolean): void {
    // Fail closed on availability, not just on text shape: an unknown,
    // unavailable, or unsafe settings document is never authority for a
    // listener request, even when a valid local draft (including the prefilled
    // suggestion) is retained for display.
    const settings = this.peerUiSnapshot === undefined ? null : this.peerUiSnapshot.settings;
    if (settings === null || settings === undefined) {
      this.peerPaneError = "Network settings are unavailable; no hosting change was sent";
      this.onInvalidate?.();
      return;
    }
    const host = this.peerBindHostDraft.trim();
    const port = this.peerBindPortDraft.trim();
    const error = peerHostFieldError(host, "Listen address") ?? peerPortFieldError(port, "Listen port");
    if (error !== undefined) {
      this.peerPaneError = error;
      this.onInvalidate?.();
      return;
    }
    this.peerPaneError = undefined;
    this.peerPaneNotice = enabled
      ? "Listen request sent; the coordinator reports the actual binding"
      : "Hosting disable requested; the remembered settings stay saved";
    this.emit({ type: "peer-listener", enabled, host, port });
    this.onInvalidate?.();
  }

  private requestPeerConnect(): void {
    const row = this.selectedPeerPaneRow();
    if (row?.kind !== "host") {
      this.peerPaneError = "Select a destination to connect";
      this.onInvalidate?.();
      return;
    }
    if (row.host.state === "connected") {
      this.peerPaneError = "This destination is already connected";
      this.onInvalidate?.();
      return;
    }
    if (row.host.state === "pairing" || row.host.state === "connecting") {
      this.peerPaneError = "This destination is already connecting";
      this.onInvalidate?.();
      return;
    }
    this.peerPaneError = undefined;
    const label = sanitizeBounded(row.host.label, PEER_LABEL_MAX_CODEPOINTS);
    const action = row.host.reconnectSuppressed || row.host.previouslyConnected ? "Retry" : "Connect";
    this.peerPaneNotice = `${action} requested for ${label}; the coordinator decides the outcome`;
    this.emit({ type: "peer-connect", hostId: row.host.id });
    this.onInvalidate?.();
  }

  private requestPeerDisconnect(): void {
    const row = this.selectedPeerPaneRow();
    if (row?.kind !== "host") {
      this.peerPaneError = "Select a destination to disconnect";
      this.onInvalidate?.();
      return;
    }
    const state = row.host.state;
    if (state !== "connected" && state !== "connecting" && state !== "pairing" && state !== "retrying") {
      this.peerPaneError = "This destination is not connected";
      this.onInvalidate?.();
      return;
    }
    this.peerPaneError = undefined;
    this.peerPaneNotice = `Disconnect requested for ${sanitizeBounded(row.host.label, PEER_LABEL_MAX_CODEPOINTS)}; the association and its suppression are kept`;
    this.emit({ type: "peer-disconnect", hostId: row.host.id });
    this.onInvalidate?.();
  }

  private requestPeerRemoveConfirmation(): void {
    const row = this.selectedPeerPaneRow();
    if (row?.kind !== "host") {
      this.peerPaneError = "Select a destination to remove";
      this.onInvalidate?.();
      return;
    }
    this.openPeerRemoveConfirmation(row.host);
  }

  private requestPeerRevokeConfirmation(): void {
    const row = this.selectedPeerPaneRow();
    if (row?.kind !== "trusted") {
      this.peerPaneError = "Select a receiving permission to revoke";
      this.onInvalidate?.();
      return;
    }
    if (!row.peer.hasInboundGrant) {
      this.peerPaneError = "No receiving grant is observed for this peer";
      this.onInvalidate?.();
      return;
    }
    this.openPeerRevokeConfirmation(row.peer);
  }

  private openPeerRemoveConfirmation(host: PeerUiHost): void {
    this.forgetDisplayedRoster(); // the confirmation replaces the pane
    this.disposeFormField();
    this.formKind = undefined;
    this.peerDisplay = undefined;
    this.peerConfirmDisplayed = false;
    this.peerRevokeTarget = undefined;
    this.peerRemoveTarget = Object.freeze({
      hostId: host.id,
      label: sanitizeBounded(host.label, PEER_LABEL_MAX_CODEPOINTS),
      endpoint: `${sanitizeBounded(host.host, PEER_ADDRESS_MAX_CODEPOINTS)}:${host.port}`,
    });
    this.confirmPurpose = "peer-remove";
    this._focus = "confirm";
    this.onInvalidate?.();
  }

  private openPeerRevokeConfirmation(peer: PeerUiTrustedPeer): void {
    this.forgetDisplayedRoster();
    this.disposeFormField();
    this.formKind = undefined;
    this.peerDisplay = undefined;
    this.peerConfirmDisplayed = false;
    this.peerRemoveTarget = undefined;
    this.peerRevokeTarget = Object.freeze({
      peerId: peer.id,
      label: sanitizeBounded(peer.label, PEER_LABEL_MAX_CODEPOINTS),
      fingerprint: sanitizeBounded(peer.fingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS),
    });
    this.confirmPurpose = "peer-revoke";
    this._focus = "confirm";
    this.onInvalidate?.();
  }

  private renderPeerRemoveConfirmPane(cols: number, rows: number): { lines: string[] } {
    this.peerConfirmDisplayed = false;
    const target = this.peerRemoveTarget;
    const header = " Remove destination? ";
    const hints = wrapHintLines(["enter/y = remove", "esc/n = cancel"], cols);
    const warnings = wrapHintLines([
      "The saved destination and its local remembered key are forgotten.",
      "The other host's receiving grant and its sessions are not changed.",
    ], cols);
    if (target === undefined || hints === undefined || warnings === undefined || visibleWidth(header) > cols) {
      return this.renderTooSmall(cols, rows);
    }
    const nameLines = wrapExactField(`name: ${target.label}`, cols, 4);
    const endpointLines = wrapExactField(`destination: ${target.endpoint}`, cols, 4);
    if (nameLines === undefined || endpointLines === undefined) return this.renderTooSmall(cols, rows);
    const targetLines = [...nameLines, ...endpointLines];
    if (1 + targetLines.length + warnings.length + hints.length > rows) return this.renderTooSmall(cols, rows);
    const lines = [wrapRow(header, cols, this.paint("header"))];
    for (const line of targetLines) lines.push(wrapRow(line, cols));
    for (const line of warnings) lines.push(wrapRow(line, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - hints.length)));
    for (const line of hints) lines.push(wrapRow(line, cols));
    this.peerConfirmDisplayed = true;
    return { lines };
  }

  private renderPeerRevokeConfirmPane(cols: number, rows: number): { lines: string[] } {
    this.peerConfirmDisplayed = false;
    const target = this.peerRevokeTarget;
    const header = " Revoke receiving permission? ";
    const hints = wrapHintLines(["enter/y = revoke", "esc/n = cancel"], cols);
    const warnings = wrapHintLines([
      "This host may no longer connect here until it is approved again.",
      "No session is stopped and the opposite direction is unchanged.",
    ], cols);
    if (target === undefined || hints === undefined || warnings === undefined || visibleWidth(header) > cols) {
      return this.renderTooSmall(cols, rows);
    }
    const nameLines = wrapExactField(`name: ${target.label}`, cols, 4);
    const keyLines = wrapExactField(`key: ${target.fingerprint}`, cols, 4);
    if (nameLines === undefined || keyLines === undefined) return this.renderTooSmall(cols, rows);
    const targetLines = [...nameLines, ...keyLines];
    if (1 + targetLines.length + warnings.length + hints.length > rows) return this.renderTooSmall(cols, rows);
    const lines = [wrapRow(header, cols, this.paint("header"))];
    for (const line of targetLines) lines.push(wrapRow(line, cols));
    for (const line of warnings) lines.push(wrapRow(line, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - hints.length)));
    for (const line of hints) lines.push(wrapRow(line, cols));
    this.peerConfirmDisplayed = true;
    return { lines };
  }

  private handlePeerConfirmInput(data: string): void {
    if (isKeyRepeat(data) || isKeyRelease(data)) return;
    if (matchesKey(data, "escape")) {
      this.cancelPeerConfirmation();
      return;
    }
    const printable = printableOf(data);
    if (printable === "n" || printable === "N") {
      this.cancelPeerConfirmation();
      return;
    }
    if (!this.peerConfirmDisplayed) return;
    if (!matchesKey(data, "enter") && printable !== "y" && printable !== "Y") return;
    const removeTarget = this.peerRemoveTarget;
    const revokeTarget = this.peerRevokeTarget;
    const purpose = this.confirmPurpose;
    this.cancelPeerConfirmation();
    if (purpose === "peer-remove" && removeTarget !== undefined) {
      this.peerPaneNotice = `Remove requested for ${removeTarget.label}; the coordinator forgets the saved destination and local key`;
      this.emit({ type: "peer-remove", hostId: removeTarget.hostId });
      return;
    }
    if (purpose === "peer-revoke" && revokeTarget !== undefined) {
      this.peerPaneNotice = `Revoke requested for ${revokeTarget.label}; the coordinator reports the current receiving permission`;
      this.emit({ type: "peer-revoke", peerId: revokeTarget.peerId });
    }
  }

  private cancelPeerConfirmation(): void {
    this.peerConfirmDisplayed = false;
    this.peerRemoveTarget = undefined;
    this.peerRevokeTarget = undefined;
    this.confirmPurpose = "quit";
    this.formKind = this.peerUiSnapshot === undefined ? undefined : "peer";
    this._focus = this.formKind === "peer" ? "form" : "sidebar";
    this.onInvalidate?.();
  }

  private closePeerPane(): void {
    this.disposeFormField();
    this.formKind = undefined;
    this.peerFieldTarget = undefined;
    this.peerAddMenuOpen = false;
    this.peerEditMenuOpen = false;
    this.peerEditTarget = undefined;
    this.peerEditHostDraft = "";
    this.peerDisplay = undefined;
    this.peerPaneError = undefined;
    this.peerPaneNotice = undefined;
    this.peerConfirmDisplayed = false;
    this.peerRemoveTarget = undefined;
    this.peerRevokeTarget = undefined;
  }

  /**
   * Opens the local Add-destination field menu. Opening it sends nothing: the
   * draft is edited one field at a time and only the menu's Add action emits a
   * command. The network rows stay reachable by leaving the menu.
   */
  private openPeerAddMenu(): void {
    this.peerAddMenuOpen = true;
    this.peerPaneError = undefined;
    this.peerSelectedKey = "edit-add-label";
    this.onInvalidate?.();
  }

  /**
   * Returns from the Add-destination menu (or one of its field editors) to the
   * network pane. A draft left half-edited stays local and unsent, so the
   * operator can revisit any field later; nothing is emitted here.
   */
  private closePeerAddMenu(): void {
    this.peerAddMenuOpen = false;
    this.peerPaneError = undefined;
    this.peerSelectedKey = "add-host";
    this.onInvalidate?.();
  }

  /** The one line that names the destination an open address edit acts on. */
  private peerEditIdentityText(): string {
    const target = this.peerEditTarget;
    if (target === undefined) return "No destination is selected for an address edit";
    const label = sanitizeBounded(target.label, PEER_LABEL_MAX_CODEPOINTS);
    const endpoint = `${peerBracketHost(target.host)}:${target.port}`;
    return `${label} ${endpoint} — name, port, history, and remembered key stay fixed`;
  }

  /**
   * Opens the address edit for one destination row the operator actually
   * activated. Opening it sends nothing: the destination's saved address
   * prefills the one editable field, and the change is emitted only by the
   * menu's single Save address and reconnect action.
   */
  private openPeerEditMenu(host: PeerUiHost): void {
    this.peerEditTarget = Object.freeze({
      hostId: host.id,
      label: sanitizeBounded(host.label, PEER_LABEL_MAX_CODEPOINTS),
      host: host.host,
      port: host.port,
    });
    this.peerEditHostDraft = host.host;
    this.peerEditMenuOpen = true;
    this.peerPaneError = undefined;
    this.peerPaneNotice = undefined;
    this.peerSelectedKey = "edit-host-address";
    this.onInvalidate?.();
  }

  /**
   * Leaves the address edit. Cancelling and saving both return here: the
   * destination keeps whatever address the coordinator actually holds, the
   * local draft is discarded, and this path never emits a command.
   */
  private closePeerEditMenu(): void {
    const hostId = this.peerEditTarget?.hostId;
    this.peerEditMenuOpen = false;
    this.peerEditTarget = undefined;
    this.peerEditHostDraft = "";
    this.peerPaneError = undefined;
    this.peerSelectedKey = hostId === undefined ? "add-host" : `edit-host:${hostId}`;
    this.onInvalidate?.();
  }

  /**
   * The one Save address and reconnect action: validate the drawn address with
   * the existing host field rule, then emit exactly one command carrying the
   * frozen endpoint the form was drawn with, so a destination that was removed,
   * replaced, or re-addressed while the form was open cannot be retargeted. An
   * invalid or missing address is refused locally and sends nothing.
   */
  private requestPeerEditHost(): void {
    const target = this.peerEditTarget;
    if (target === undefined) {
      this.peerPaneError = "Select a destination to edit its address";
      this.onInvalidate?.();
      return;
    }
    const host = this.peerEditHostDraft;
    const error = peerHostFieldError(host, "Destination address");
    if (error !== undefined) {
      this.peerPaneError = error;
      this.onInvalidate?.();
      return;
    }
    this.peerPaneError = undefined;
    this.peerPaneNotice = `Address change requested for ${target.label}; the coordinator saves it and reconnects`;
    this.closePeerEditMenu();
    this.emit({
      type: "peer-edit-host",
      hostId: target.hostId,
      expectedHost: target.host,
      expectedPort: target.port,
      host,
    });
  }

  /**
   * The one Add action: validate the whole local draft with the existing field
   * rules, then emit exactly one unchanged peer-add. An invalid or incomplete
   * draft is refused locally with its fixed message and sends nothing, so a
   * partially edited draft can never be sent.
   */
  private requestPeerAdd(): void {
    const draft = {
      label: this.peerAddDraft.label,
      host: this.peerAddDraft.host,
      port: this.peerAddDraft.port,
    };
    const error = peerLabelFieldError(draft.label)
      ?? peerHostFieldError(draft.host, "Destination host")
      ?? peerPortFieldError(draft.port, "Port");
    if (error !== undefined) {
      this.peerPaneError = error;
      this.onInvalidate?.();
      return;
    }
    this.peerAddDraft = { label: "", host: "", port: "" };
    this.peerPaneError = undefined;
    this.peerPaneNotice = "Destination add requested; the coordinator validates and saves it";
    this.closePeerAddMenu();
    this.emit({ type: "peer-add", label: draft.label, host: draft.host, port: draft.port });
  }

  /** Opens one bounded text editor for an explicit listen value or one Add-destination field. */
  private openPeerFieldForm(purpose: PeerFieldPurpose): void {
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.formKind = "peer-field";
    this.peerFieldTarget = { purpose };
    this.formError = undefined;
    this._focus = "form";
    this.createFormField(this.peerFieldValue(purpose));
  }

  private peerFieldValue(purpose: PeerFieldPurpose): string {
    switch (purpose) {
      case "bind-host":
        return this.peerBindHostDraft;
      case "bind-port":
        return this.peerBindPortDraft;
      case "add-label":
        return this.peerAddDraft.label;
      case "add-host":
        return this.peerAddDraft.host;
      case "add-port":
        return this.peerAddDraft.port;
      case "edit-host":
        return this.peerEditHostDraft;
    }
  }

  private closePeerFieldForm(): void {
    this.abandonForm();
    this.formKind = this.peerUiSnapshot === undefined ? undefined : "peer";
    this._focus = this.formKind === "peer" ? "form" : "sidebar";
    this.onInvalidate?.();
  }

  private submitPeerField(submission: SessionHostFieldSubmission): void {
    const purpose = this.peerFieldTarget?.purpose;
    if (purpose === undefined) return;
    const value = submission.value;
    if (purpose === "bind-host") {
      const error = peerHostFieldError(value, "Listen address");
      if (error !== undefined) {
        this.formError = error;
        this.createFormField(value);
        return;
      }
      this.peerBindHostDraft = value;
      this.peerBindDirty = true;
      this.peerPaneNotice = "Listen address updated locally; choose Apply to request it";
      this.peerPaneError = undefined;
      this.closePeerFieldForm();
      return;
    }
    if (purpose === "bind-port") {
      const error = peerPortFieldError(value, "Listen port");
      if (error !== undefined) {
        this.formError = error;
        this.createFormField(value);
        return;
      }
      this.peerBindPortDraft = value;
      this.peerBindDirty = true;
      this.peerPaneNotice = "Listen port updated locally; choose Apply to request it";
      this.peerPaneError = undefined;
      this.closePeerFieldForm();
      return;
    }
    const addField = peerAddFieldOf(purpose);
    if (addField === undefined) {
      if (purpose !== "edit-host") return;
      const addressError = peerHostFieldError(value, "Destination address");
      if (addressError !== undefined) {
        // The field keeps its own text and the fixed local data-shape message;
        // an unusable address is never stored in the draft and nothing is sent.
        this.formError = addressError;
        this.createFormField(value);
        return;
      }
      this.peerEditHostDraft = value;
      this.peerPaneNotice = "Address updated locally; choose Save address and reconnect";
      this.peerPaneError = undefined;
      // The edit returns to its menu: the change is sent only by that menu's
      // single Save action.
      this.closePeerFieldForm();
      return;
    }
    const error = addField === "label"
      ? peerLabelFieldError(value)
      : addField === "host"
        ? peerHostFieldError(value, "Destination host")
        : peerPortFieldError(value, "Port");
    if (error !== undefined) {
      // The field keeps its own text and the fixed local data-shape message; an
      // unusable value is never stored in the draft and nothing is sent.
      this.formError = error;
      this.createFormField(value);
      return;
    }
    this.peerAddDraft[addField] = value;
    this.peerPaneNotice = `${peerAddFieldLabel(addField)} updated locally; choose Add destination to request it`;
    this.peerPaneError = undefined;
    // A saved field returns to the Add-destination menu with no command: the
    // destination is sent only by that menu's single Add action.
    this.closePeerFieldForm();
  }

  private renderPeerFieldPane(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    const target = this.peerFieldTarget;
    const field = this.formField;
    const purpose = target?.purpose;
    if (target === undefined || field === undefined || purpose === undefined) return this.renderTooSmall(cols, rows);
    const addField = peerAddFieldOf(purpose);
    const editingAddress = purpose === "edit-host";
    const header = editingAddress
      ? " Edit address "
      : addField === undefined
        ? " Network settings "
        : " Add destination ";
    const activeLabel = purpose === "bind-host"
      ? "Listen address"
      : purpose === "bind-port"
        ? "Listen port"
        : editingAddress
          ? "Address"
          : peerAddFieldLabel(addField ?? "label");
    const contextLines = wrapHintLines([editingAddress
      ? `${this.peerEditIdentityText()}. Only the address changes; saving it saves the new address and reconnects explicitly, and a changed server key is still refused.`
      : addField !== undefined
        ? "The destination is display data; the coordinator validates and saves it."
        : "Address and port are separate fields. \"*\" asks for one dual-stack listener (IPv4 and IPv6); \"0.0.0.0\" is IPv4 only. New hosts start with Hosting off. Edits stay local until Apply or Enable; no other address or port is substituted.",
    ], cols);
    const errorLines = this.formError === undefined ? [] : wrapHintLines([`! ${this.formError}`], cols);
    // One editor holds and shows only the chosen field: Enter saves that field
    // to the local draft and goes back; there is no field cycling, no implicit
    // submit of anything, and no read-only sibling rows beside the input.
    const hints = [`${this.formHints.submit} save`, `${this.formHints.cancel} cancel`];
    const footerLines = wrapHintLines(hints, cols);
    if (contextLines === undefined || errorLines === undefined || footerLines === undefined
      || visibleWidth(header) > cols) return this.renderTooSmall(cols, rows);
    const fixedRows = 1 + contextLines.length + 1 + errorLines.length + footerLines.length;
    const activeRows = rows - fixedRows;
    if (activeRows < 1) return this.renderTooSmall(cols, rows);
    const prefix = `> ${activeLabel}: `;
    const prefixWidth = Math.min(visibleWidth(prefix), cols - 1);
    const fieldWidth = Math.max(1, cols - prefixWidth);
    const fieldFrame = field.render(fieldWidth, activeRows);
    if (!fieldFrame.cursor.visible || fieldFrame.lines.length === 0) return this.renderTooSmall(cols, rows);
    const labeledRows = labeledFieldRows(
      fieldFrame,
      Math.min(activeRows, fieldFrame.lines.length),
      prefix,
      prefixWidth,
      cols,
    );
    if (labeledRows === undefined) return this.renderTooSmall(cols, rows);

    const lines = [wrapRow(header, cols, this.paint("header"))];
    for (const line of contextLines) lines.push(wrapRow(line, cols));
    const fieldTopRow = lines.length;
    lines.push(...labeledRows);
    this.captureFormTextFieldDisplay(field, fieldFrame, prefix, prefixWidth, fieldTopRow, labeledRows.length, cols, rows);
    lines.push(wrapRow(errorLines[0] ?? "", cols));
    for (const line of errorLines.slice(1)) lines.push(wrapRow(line, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols));
    return {
      lines,
      cursor: {
        column: Math.min(prefixWidth + fieldFrame.cursor.column, cols - 1),
        row: fieldTopRow + fieldFrame.cursor.row,
      },
    };
  }

  // --- Visibility. ---

  /**
   * Hides the pane. This is a pure visibility action: it never stops or
   * pauses any instance; the backend only reflows the main frame.
   */
  private hide(): void {
    if (!this._visible) {
      return;
    }
    this.forgetDisplayedRoster();
    // A hidden pane cannot hold an open stop confirmation or remote close.
    this.confirmPurpose = "quit";
    this.stopRemoveTargetId = undefined;
    this.stopConfirmDisplayed = false;
    this.remoteCloseTarget = undefined;
    this.remoteCloseNotice = undefined;
    this.invalidateRemoteCloseConfirmationDisplay();
    // A hidden pane also holds no consent dialog, network confirmation, or
    // drawn peer-row map: none of them may authorize anything off-screen.
    this.peerConsentLatch = undefined;
    this.peerConsentLocalNotice = undefined;
    this.invalidatePeerConsentDisplay();
    this.peerRepairLatch = undefined;
    this.peerRepairLocalNotice = undefined;
    this.invalidatePeerRepairDisplay();
    this.peerConfirmDisplayed = false;
    this.peerRemoveTarget = undefined;
    this.peerRevokeTarget = undefined;
    this.peerDisplay = undefined;
    this.peerFieldTarget = undefined;
    // A hidden pane also holds no Add-destination menu: reopening Network shows
    // the network rows, and an unseen menu can never authorize an Add.
    this.peerAddMenuOpen = false;
    // Nor an address edit: a menu the operator can no longer see can never
    // authorize a save-and-reconnect, and its local draft is discarded.
    this.peerEditMenuOpen = false;
    this.peerEditTarget = undefined;
    this.peerEditHostDraft = "";
    // Nor does it hold a Settings submenu, a Theme pane, or the grouping's
    // return routing: none of them may authorize anything off-screen.
    this.settingsDisplay = undefined;
    this.themePane.forgetDisplay();
    this.themePane.clearPending();
    this.settingsPaneReturn = false;
    // A hidden resources pane retires its request just like any other form;
    // no late sample may repaint after the pane becomes visible again.
    if (this.formKind === "host-resources") this.abandonForm();
    // #653: a hidden pane holds no review-settings open; its unsaved draft is
    // discarded and every outstanding screen/edit settles as a cancel.
    if (this.formKind === "review-settings") this.formKind = undefined;
    this._visible = false;
    this._focus = "main";
    this.emit({ type: "visibility", visible: false });
  }

  /**
   * Reserved shortcut, two-step:
   * - hidden: show the pane and focus the roster picker (visibility action);
   * - visible with MAIN focus: focus the roster picker only — no visibility
   *   action, so the layout is neither hidden nor resized;
   * - visible with sidebar-owned focus (roster, form, picker, confirm): hide
   *   and return focus to main. Form/picker callers run their own
   *   cancellation fence (abandonForm/dismissSavedPane) before this.
   */
  private toggle(): void {
    if (!this._visible) {
      this._visible = true;
      this._focus = "sidebar";
      this.emit({ type: "visibility", visible: true });
      return;
    }
    if (this._focus === "main") {
      this._focus = "sidebar";
      // Focus moved without a layout change; ask the host for a redraw.
      this.onInvalidate?.();
      return;
    }
    this.hide();
  }

  private emit(action: SidebarAction): void {
    this.onAction?.(action);
  }

  // --- Entry bookkeeping. ---

  private rebuildEntries(): void {
    const selectedBefore = this.currentEntry()?.remote;
    this.entries = [
      ...this.applySessionOrder([
        ...this.rowStore.map(
          (item): SidebarEntry => ({ key: ITEM_KEY_PREFIX + item.id, kind: "item", item }),
        ),
        // Remote cards are a display projection of the SAME attached peer
        // snapshot the Network pane renders. Local rows keep their existing order
        // and the projection preserves the DTO's host order and each host's own
        // row order: no sorting, deduplication, cache, or new authority.
        ...this.projectRemoteEntries(),
      ]),
      // Non-session rows keep their existing relative order AFTER every session
      // card, whatever the session order is: they are never reordered, grouped,
      // or moved by a move mode, a drag, or Main's order view.
      ...(this.diagnosticsWarning === undefined
        ? []
        : [{ key: ENTRY_DIAGNOSTICS_KEY, kind: "diagnostics" as const, warning: this.diagnosticsWarning }]),
      { key: ENTRY_SAVED_KEY, kind: "saved" },
      { key: ENTRY_NEW_KEY, kind: "new" },
      // ONE grouped Settings entry (#613): Theme, Network, and Host shortcuts
      // are its submenus, so no independent top-level Network or Host
      // shortcuts row exists any more. It appears exactly when at least one of
      // the entry points it would offer is available under its EXISTING
      // authority — the attached peer snapshot for Network, the canonical
      // native agent directory for Theme and Host shortcuts — and nothing else
      // decides its presence. It sits between New session and Quit host, so the
      // destructive host action stays the LAST row.
      ...(this.settingsEntryAvailable()
        ? [{ key: ENTRY_SETTINGS_KEY, kind: "settings" as const }]
        : []),
      { key: ENTRY_QUIT_KEY, kind: "quit" },
    ];
    this.followRecoveredRemoteSelection(selectedBefore);
    this.pruneVanishedRemoteSelection();
    this.pruneRemoteExpansionMemory();
    this.reconcileSessionMove();
  }

  /**
   * #922: an owner that reopens a session replaces its row id but keeps its slot,
   * so a highlight on that card stays on it, retries included. Only the highlight
   * moves: activation still needs the card as it was last drawn.
   */
  private followRecoveredRemoteSelection(before: SidebarRemoteEntry | undefined): void {
    const slot = before?.row.rosterSlotId;
    if (before === undefined || slot === undefined || this.selectedEntryKey === undefined
      || before.row.hasLiveProcess === true
      || this.entries.some((entry) => entry.key === this.selectedEntryKey)) return;
    const matches = this.entries.filter((entry) => entry.remote?.hostId === before.hostId
      && entry.remote.hostRunId === before.hostRunId && entry.remote.row.rosterSlotId === slot);
    if (matches.length === 1) this.selectedEntryKey = matches[0]!.key;
  }

  /**
   * Projects Main's read-only order view onto the session cards this rebuild
   * already derived. The callback names runtime identities, never slots: named
   * identities that have a card are placed in the callback's order, identities
   * it names without a card add nothing (a card is never invented), and cards it
   * does not name — a first-observed row, a card whose owner run changed — keep
   * their existing source order after the named ones. Nothing is stored, so a
   * later rebuild re-derives the same order from the same callback.
   */
  private applySessionOrder(sessions: SidebarEntry[]): SidebarEntry[] {
    const view = this.readSessionOrderView();
    if (view.length === 0) return sessions;
    const byOwner = new Map<string, SidebarEntry>();
    for (const entry of sessions) {
      const owner = ownerKeyForSessionEntry(entry);
      if (owner === undefined) continue;
      const key = sessionOrderKey(owner);
      if (!byOwner.has(key)) byOwner.set(key, entry);
    }
    const ordered: SidebarEntry[] = [];
    const placed = new Set<string>();
    for (const owner of view) {
      const entry = byOwner.get(sessionOrderKey(owner));
      if (entry === undefined || placed.has(entry.key)) continue;
      placed.add(entry.key);
      ordered.push(entry);
    }
    for (const entry of sessions) {
      if (!placed.has(entry.key)) ordered.push(entry);
    }
    return ordered;
  }

  /** One defensive read of Main's order view; anything unusable means "no reordering". */
  private readSessionOrderView(): readonly SidebarMainOwnerKey[] {
    const getter = this.getSessionOrder;
    if (getter === undefined) return [];
    let value: unknown;
    try {
      value = getter();
    } catch {
      // A failing host view is not permission to invent an order: the existing
      // source order stands, and no state is written.
      return [];
    }
    if (!Array.isArray(value)) return [];
    const keys: SidebarMainOwnerKey[] = [];
    try {
      for (const candidate of value) {
        const owner = normalizeSessionOrderKey(candidate);
        if (owner !== undefined) keys.push(owner);
      }
    } catch {
      // The view must never be able to break a rebuild or partially reorder it.
      return [];
    }
    return keys;
  }

  /**
   * A live move preview survives display-only roster updates and retires the
   * moment the roster's session membership or any owner run changes: a card was
   * added, removed, or replaced anywhere, not only on either move side. The
   * committed order (re-derived from Main's view) is never touched by this, and
   * nothing is emitted. A pending press that has not started a preview is
   * retired by the same baseline check.
   */
  private reconcileSessionMove(): void {
    const move = this.sessionMove;
    const pointer = this.sessionPointer;
    if (move !== undefined && !this.sessionMembershipMatches(move.membershipBaseline)) {
      this.clearSessionMoveState();
      this.cancelSessionPointer();
      return;
    }
    if (pointer !== undefined && !this.sessionMembershipMatches(pointer.membershipBaseline)) {
      this.cancelSessionPointer();
      return;
    }
    if (move === undefined) return;
    if (this.liveSessionEntryForKey(move.sourceKey, move.sourceOrderKey) === undefined) {
      this.clearSessionMoveState();
      return;
    }
    if (move.targetKey !== undefined
      && this.liveSessionEntryForKey(move.targetKey, move.targetOrderKey) === undefined) {
      // Only the previewed position is retired; the interaction itself stays, so
      // the operator picks a new destination instead of losing the move.
      move.targetKey = undefined;
      move.targetOrderKey = undefined;
      move.placement = undefined;
      move.endDrop = false;
    }
  }

  /**
   * Collision-safe signature of the session cards this rebuild produced. It is
   * only compared with a transient move baseline; it never stores an order and
   * never becomes a second roster.
   */
  private sessionMembershipSignature(): string {
    const keys: string[] = [];
    for (const entry of this.entries) {
      const owner = ownerKeyForSessionEntry(entry);
      if (owner !== undefined) keys.push(sessionOrderKey(owner));
    }
    keys.sort();
    return keys.map((key) => `${key.length}:${key}`).join("");
  }

  /** True only while the roster still has exactly the baseline members and runs. */
  private sessionMembershipMatches(baseline: string): boolean {
    return this.sessionMembershipSignature() === baseline;
  }

  /** The live session card one frozen move side still names, or undefined. */
  private liveSessionEntryForKey(key: string | undefined, orderKey: string | undefined): SidebarEntry | undefined {
    if (key === undefined || orderKey === undefined) return undefined;
    const entry = this.entries.find((candidate) => candidate.key === key);
    if (!isSessionRosterEntry(entry)) return undefined;
    const owner = ownerKeyForSessionEntry(entry);
    if (owner === undefined || sessionOrderKey(owner) !== orderKey) return undefined;
    return entry;
  }

  /**
   * One typed card per observed remote roster row. `rows: null` means "no
   * complete observation" and contributes no cards at all; a `stale` host
   * projection is marked stale rather than refreshed, reconnected, or guessed.
   * This derives every rebuild from the existing snapshot and keeps no second
   * authoritative row store.
   */
  private projectRemoteEntries(): SidebarEntry[] {
    const snapshot = this.peerUiSnapshot;
    if (snapshot === undefined) return [];
    const entries: SidebarEntry[] = [];
    for (const host of snapshot.hosts ?? []) {
      const rows = host.roster.rows;
      if (rows === null) continue;
      const rosterState: "current" | "stale" = host.roster.state === "stale" ? "stale" : "current";
      const hostRunId = peerHostRosterRunId(host);
      for (const row of rows) {
        entries.push({
          key: remoteRosterEntryKey(host.id, row.id),
          kind: "remote",
          remote: {
            hostId: host.id,
            hostLabel: host.label,
            hostRunId,
            rosterState,
            row,
            ...(host.relayLabel === undefined ? {} : { relayLabel: host.relayLabel }),
            ...(host.roster.backendReported === false ? { backendReported: false } : {}),
          },
        });
      }
    }
    return entries;
  }

  /**
   * A remote card that a metadata update removed or replaced loses only the
   * left highlight. Focus, visibility, an open pane/draft, Main's actual
   * content owner, and every local row are untouched, and nothing is
   * retargeted to whatever now happens to sit near the old position.
   */
  private pruneVanishedRemoteSelection(): void {
    const key = this.selectedEntryKey;
    if (key === undefined || !key.startsWith(REMOTE_ENTRY_KEY_PREFIX)) return;
    if (this.entries.some((entry) => entry.key === key)) return;
    this.selectedEntryKey = undefined;
  }

  /** Keeps per-card expansion memory bounded to the currently projected cards. */
  private pruneRemoteExpansionMemory(): void {
    if (this.collapsedRemoteEntryKeys.size === 0) return;
    const live = new Set(
      this.entries.filter((entry) => entry.kind === "remote").map((entry) => entry.key),
    );
    for (const key of [...this.collapsedRemoteEntryKeys]) {
      if (!live.has(key)) this.collapsedRemoteEntryKeys.delete(key);
    }
  }

  private findItemEntry(id: string): SidebarEntry | undefined {
    return this.entries.find(
      (entry) => entry.kind === "item" && entry.item !== undefined && entry.item.id === id,
    );
  }

  /**
   * Whether the `e edit name` hint applies to the current highlight. Local rows
   * and every non-remote highlight keep their existing behavior; a REMOTE
   * highlight shows the hint when a name edit could actually be requested for that
   * drawn card, on either of its two independent lanes: a Pi rename (current
   * observation, exact owner run, connected owner that reports rename support, and
   * an observed native tuple), a proved Codex selection with negotiated support,
   * or read-only Claude Edit. All require the current observation and exact owner run. An ineligible card shows no affordance it cannot honor. A remembered native
   * placeholder is the local case of the same rule: `E` there would only refuse, so
   * the hint is not drawn for it (issue #277).
   */
  private editHintAppliesToHighlight(): boolean {
    const entry = this.currentEntry();
    if (entry === undefined || entry.kind !== "remote") {
      // A remembered native placeholder is not a session this Edit can open,
      // so it advertises no naming affordance it would refuse (issue #277).
      const item = entry?.kind === "item" ? entry.item : undefined;
      return !(item !== undefined && isNativeCliBackend(item.backend) && item.unavailable === true);
    }
    const remote = entry.remote;
    if (remote === undefined) return false;
    if (remote.rosterState !== "current") return false;
    if (typeof remote.hostRunId !== "string" || remote.hostRunId.length === 0) return false;
    if (isNativeCliBackend(remote.row.backend)) {
      return this.remoteNativeEditRowStillProjected({
        hostId: remote.hostId, hostRunId: remote.hostRunId, rowId: remote.row.id,
        backend: remote.row.backend,
        ...(remote.row.nativeNameSelection === undefined ? {} : { nativeNameSelection: remote.row.nativeNameSelection }),
      });
    }
    if (remote.row.nativeSession === null) return false;
    return this.remoteRenameHost(remote.hostId, remote.hostRunId) !== undefined;
  }

  // --- Rendering. ---

  private renderTooSmall(cols: number, rows: number): { lines: string[]; tooSmall: true } {
    const message = cols >= 26 ? ` pane ${cols}x${rows} too small ` : "too small";
    const lines = [wrapRow(message, cols, "\x1b[1;7m")];
    for (let row = 1; row < rows; row += 1) {
      lines.push("");
    }
    return { lines, tooSmall: true };
  }

  private renderRosterPane(cols: number, rows: number): { lines: string[] } {
    const header = ` Sessions (${this.rowStore.length}) `;
    // While the keyboard move mode owns the roster its hints replace the row
    // actions it deliberately does not act on, so the operator always sees what
    // the keys in front of them do. Nothing else about the pane changes.
    const moveHints = this.sessionMoveMode;
    let noticeLines = this.noticeError === undefined
      ? []
      : wrapHintLines([`! ${this.noticeError}`], cols);
    // #912: a notice that cannot be word-wrapped at this width (a single word
    // wider than the pane) must not hide the flagged Retry card that reported
    // it. The exception is limited to the notice `failRowResume` set for THIS
    // highlighted row's Retry: the tag carries that row id and is cleared by any
    // other notice, so an unrelated notice — a host error, or another row's
    // failure — keeps its existing fallback exactly. The notice stays in state,
    // the complete-card requirement below still decides what is drawn, and a
    // pane that fits nothing is still the truthful too-small message.
    const retryFailureNotice = this.retryFailureNotice;
    const highlightedRetryItem = this.currentEntry()?.item;
    if (noticeLines === undefined && retryFailureNotice !== undefined
      && highlightedRetryItem !== undefined
      && offersNativeRowRetry(highlightedRetryItem)
      && highlightedRetryItem.id === retryFailureNotice.rowId) {
      noticeLines = [];
    }
    // The pending-consent band is reserved ABOVE the scrolling list, so a later
    // selected row can never scroll it out of view. It is the same bounded,
    // notification-only presentation as renderPeerAlert: no confirmation
    // control, no authority, and no focus/selection change.
    const alertLines = this.peerAlertLines(cols, PEER_CONSENT_ALERT_ROWS);
    // One wrapped hint line, with the move key advertised in its own segment
    // when that is affordable (below). The move segment sits with the other
    // row-target actions so it never reorders or displaces another hint.
    const ordinaryFooter = (withMoveKey: boolean) => [
      `${this.toggleLabel} toggle`,
      "enter open",
      // An ineligible card shows no Edit affordance it cannot honour.
      ...(this._focus === "sidebar" && this.editHintAppliesToHighlight() ? ["e edit name"] : []),
      ...(this._focus === "sidebar"
        ? ["d stop/remove"]
        : []),
      ...(withMoveKey ? ["m move"] : []),
      "esc hide",
      "q quit",
      ...(this._focus === "sidebar" && this.hasExpandableCards() ? ["space expand"] : []),
      // The configured return chord focuses the existing Main owner (roster-only);
      // it never activates the highlighted row. Shown only while the roster
      // owns focus, where the key actually acts.
      ...(this._focus === "sidebar" ? [`${this.returnToMainLabel.toLowerCase()} main`] : []),
    ];
    let footerLines = wrapHintLines(
      moveHints
        ? [
            `${this.toggleLabel} toggle`,
            "up/down place",
            "enter drop",
            "esc cancel",
            ...(this._focus === "sidebar" ? [`${this.returnToMainLabel.toLowerCase()} main`] : []),
          ]
        : ordinaryFooter(false),
      cols,
    );
    // `m`/`M` is advertised while the roster owns focus and the list really
    // holds a movable session card, exactly like the edit, stop/remove, and
    // expansion hints are. It is width- and height-safe on drawn geometry, not
    // on roster size: when the extra segment wraps into no additional row the
    // footer costs nothing at all, so an overflowing roster keeps its
    // affordance; when it does add rows, they are taken only while the smaller
    // list window still shows the highlighted entry COMPLETELY and still holds
    // at least one entry row. The hint therefore never clips the card the
    // operator is looking at, never drops the highlighted entry below the
    // complete-card requirement, and never turns a showing pane into the
    // truthful too-small message (which a pane too narrow for the wrapped hints
    // still uses instead of a partial one).
    if (!moveHints && footerLines !== undefined && noticeLines !== undefined
      && this._focus === "sidebar" && this.hasMovableSessions()) {
      const withMoveKey = wrapHintLines(ordinaryFooter(true), cols);
      if (withMoveKey !== undefined) {
        const listRowsWithMoveKey = rows - 1 - alertLines.length - noticeLines.length
          - withMoveKey.length;
        const highlightedHeight = this.entryHeight(this.currentEntry());
        if (withMoveKey.length <= footerLines.length
          || (listRowsWithMoveKey >= 1 && listRowsWithMoveKey >= highlightedHeight)) {
          footerLines = withMoveKey;
        }
      }
    }
    if (footerLines === undefined || noticeLines === undefined || visibleWidth(header) > cols) {
      return this.renderRosterTooSmall(cols, rows);
    }
    let listRows = rows - 1 - alertLines.length - noticeLines.length - footerLines.length;
    // The entries THIS render draws: the committed order with at most one
    // unfinished move applied as a pure projection. The committed list, Main's
    // order view, and every action identity stay untouched by it.
    const rosterEntries = this.previewRosterEntries();
    const move = this.sessionMove;
    // The card being moved is marked as soon as a move exists, so entering the
    // keyboard move mode names its source BEFORE any destination is previewed.
    // A pointer press alone (no motion, no preview) is still an ordinary click
    // and marks nothing.
    const movingKey = move !== undefined && (this.sessionMoveMode || move.targetKey !== undefined)
      ? move.sourceKey
      : undefined;
    // The destination card marks which side of IT the moved card lands on. An
    // end-of-list drop has no destination-card marker: it marks its own blank
    // row instead (below), and a move onto itself marks nothing.
    const insertionTargetKey = move !== undefined && !move.endDrop
      && move.targetKey !== undefined && move.placement !== undefined
      && move.targetKey !== move.sourceKey
      ? move.targetKey
      : undefined;
    const selectedIndex = rosterEntries.findIndex((entry) => entry.key === this.selectedEntryKey);
    const selectedHeight = selectedIndex >= 0 ? this.entryHeight(rosterEntries[selectedIndex]) : 1;
    // #912: a flagged Retry card the pane already showed keeps its place when a
    // bounded notice arrives after activation. When dropping ONLY that separate
    // notice is what makes the COMPLETE card fit, the card — with its on-row
    // affordance and reason — wins, and the notice is retained in state so it
    // renders on the next frame that has room for both. Unflagged cards, the
    // alert band, the footer, and the whole-card activation guard below are all
    // unchanged: this never authorizes acting on a clipped card.
    const selectedItem = rosterEntries[selectedIndex]?.item;
    if (selectedItem !== undefined && offersNativeRowRetry(selectedItem)
      && listRows < selectedHeight && listRows + noticeLines.length >= selectedHeight) {
      listRows += noticeLines.length;
      noticeLines = [];
    }
    // At least one entry row is required, and the highlighted entry (a local
    // card is 3 or 5 rows, a remote card 4 or 6) must fit completely: a picker whose selected target is
    // invisible or clipped would let Enter act on something not shown.
    if (listRows < 1 || listRows < selectedHeight) {
      return this.renderRosterTooSmall(cols, rows);
    }
    const lines: string[] = [wrapRow(header, cols, this.paint("header"))];
    lines.push(...alertLines);
    const top = this.scrollWindow(selectedIndex, listRows, rosterEntries, cols, rows);
    const listStart = 1 + alertLines.length;
    // The scrollbar (#613) describes THIS window and nothing else. Its range is
    // the roster's own whole-card range: `totalHeight` is every entry's rows,
    // and the largest representable offset is the cumulative entry rows BEFORE
    // the last usable `listTop` the renderer's own tail rule lands on — never
    // `totalHeight - listRows`, which would let the thumb point at a window the
    // renderer refuses to draw. `offset` is the cumulative rows before the one
    // viewport position. A list that fits, a window with no travel, or a track
    // with no room produces `undefined`, and no bar is painted.
    const bound = this.rosterUsableTopBound(rosterEntries, listRows);
    let traversed = 0;
    for (let index = 0; index < bound.lastTop; index += 1) traversed += this.entryHeight(rosterEntries[index]);
    const maxOffset = traversed;
    let currentOffset = 0;
    for (let index = 0; index < top; index += 1) currentOffset += this.entryHeight(rosterEntries[index]);
    const scrollbar = sidebarScrollbarGeometry(
      cols - 1, listStart, listRows, bound.totalHeight, currentOffset, maxOffset,
    );
    // A held drag is bound to the content and range it was pressed against, not
    // merely to the existence of a track (#613). A frame that added, removed,
    // reordered, or resized an entry — or that painted a different track — retires
    // the gesture HERE, on the render that changed the range, so Main's frame
    // boundary restores the ordinary mouse reporting immediately instead of
    // leaving the outer terminal in temporary drag reporting until the next mouse
    // packet happens to arrive. Colours, the highlight, and the current window
    // position are deliberately not part of the baseline, so an ordinary repaint
    // or a live appearance change keeps the hold the operator still has.
    if (scrollbar === undefined
      || (this.scrollbarDrag !== undefined
        && this.scrollbarDrag.baseline !== this.scrollbarDragBaseline(rosterEntries, scrollbar))) {
      this.cancelScrollbarDrag();
    }
    // The last column belongs to the track whenever a track is painted, so the
    // list's own fixed-height card/action rows are clipped to the remaining
    // columns. Nothing else moves: the row budget, the footer, the entry
    // heights, the entry order, and the usable range are exactly what they were,
    // and no entry is hidden or capped to manufacture the overflow.
    const listCols = scrollbar === undefined ? cols : cols - 1;
    const listLines: string[] = [];
    const displayed = new Map<string, number>();
    const regions = new Map<string, DisplayedRosterRegion>();
    let y = 0;
    let lastDrawnSession: SidebarEntry | undefined;
    for (let index = top; index < rosterEntries.length; index += 1) {
      const entry = rosterEntries[index];
      const entryLines = this.renderEntryLines(
        entry,
        index === selectedIndex,
        listCols,
        entry.key === movingKey,
        entry.key === insertionTargetKey ? move?.placement : undefined,
      );
      // Only complete entries are drawn; a partially clipped card would
      // misrepresent its status.
      if (y + entryLines.length > listRows) {
        break;
      }
      listLines.push(...entryLines);
      displayed.set(entry.key, entryLines.length);
      regions.set(entry.key, {
        row: listStart + listLines.length - entryLines.length,
        height: entryLines.length,
        entry,
      });
      if (isSessionRosterEntry(entry)) lastDrawnSession = entry;
      y += entryLines.length;
    }
    // A previewed end-of-list drop marks its own position in one row the window
    // already leaves blank, directly under the drawn session cards. It is drawn
    // only when the last drawn session card really is the end of the session
    // list this render draws, so a remainder under a clipped non-final card of
    // an overflowing window never claims to be the end. No row is added: the
    // marker replaces blank padding, and the hit map keeps reporting that row
    // as blank space rather than as an entry.
    if (move !== undefined && move.endDrop && move.targetKey !== undefined
      && move.sourceKey !== move.targetKey && lastDrawnSession !== undefined
      && y < listRows
      && sessionListTailKey(rosterEntries) === lastDrawnSession.key) {
      listLines.push(wrapRow(INSERTION_MARKER_END, listCols));
      y += 1;
    }
    if (scrollbar === undefined) {
      lines.push(...listLines);
    } else {
      // The track spans the whole list window — the drawn cards and the blank
      // remainder below them — and never a header, notice, or footer row. The
      // thumb sits where this window's offset lands; while the operator holds
      // it, the same cell is drawn with the block glyph, which is the only
      // "active" state the drag needs (no hover tracking anywhere).
      while (listLines.length < listRows) listLines.push(wrapRow("", listCols));
      const thumbStart = scrollbar.thumbTop - scrollbar.trackTop;
      for (let row = 0; row < listRows; row += 1) {
        const inThumb = row >= thumbStart && row < thumbStart + scrollbar.thumbHeight;
        lines.push(listLines[row] + (inThumb
          ? this.scrollbarCell(this.scrollbarDragActive
            ? SCROLLBAR_ACTIVE_THUMB_GLYPH
            : SCROLLBAR_THUMB_GLYPH, "scrollbarThumb")
          : this.scrollbarCell(SCROLLBAR_TRACK_GLYPH, "scrollbarTrack")));
      }
    }
    this.displayedRoster = {
      signature: this.rosterSignature(),
      heights: displayed,
      regions,
      cols,
      rows,
      listRows,
      focus: this._focus,
      selectedKey: this.selectedEntryKey,
      selectedIndex,
      listStart,
      listTop: top,
      scrollbar,
    };
    for (const noticeLine of noticeLines) {
      lines.push(wrapRow(noticeLine, cols, this.paint("notice")));
    }
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const footerLine of footerLines) {
      lines.push(wrapRow(footerLine, cols, this.paint("hint")));
    }
    return { lines };
  }

  /**
   * Too-small roster fallback: no entry is displayed (the hit map stays empty,
   * so no roster target can act), but a pending request keeps its bounded,
   * notification-only presentation instead of vanishing behind a generic
   * message. With nothing pending the legacy too-small message is unchanged.
   */
  private renderRosterTooSmall(cols: number, rows: number): { lines: string[] } {
    // No entry row and therefore no painted track exists at this geometry, so no
    // lane gesture may survive into it: the drag ends on the render that drew the
    // fallback, not on the next mouse packet.
    this.cancelScrollbarDrag();
    this.displayedRoster = {
      signature: this.rosterSignature(),
      heights: new Map(),
      regions: new Map(),
      cols,
      rows,
      // Nothing was showable, so no entry-row window exists at this geometry.
      listRows: 0,
      focus: this._focus,
      selectedKey: undefined,
      selectedIndex: -1,
      listStart: 0,
      listTop: 0,
      // Nothing was drawn, so no track exists to press.
      scrollbar: undefined,
    };
    const alertLines = this.peerAlertLines(cols, rows);
    return alertLines.length === 0 ? this.renderTooSmall(cols, rows) : { lines: alertLines };
  }

  /**
   * Variable-height scroll: keeps the complete highlighted entry inside the
   * list window, moves the top only when needed, and pulls the window back
   * up when the whole tail fits (e.g. after a card collapses).
   *
   * `listTop` is the roster's ONE viewport position (an entry index), and this
   * method is the only place that normalizes it, so no second scroll position
   * or mirror field exists to keep in sync.
   */
  private scrollWindow(
    selectedIndex: number,
    listRows: number,
    entries: readonly SidebarEntry[],
    cols: number,
    rows: number,
  ): number {
    const heights = entries.map((entry) => this.entryHeight(entry));
    const maxTop = Math.max(0, entries.length - 1);
    let top = Math.min(Math.max(this.listTop, 0), maxTop);
    if (this.sessionPointerScroll) {
      // A session drag owns the window while it scrolls an overflowing list, so
      // the moving card may deliberately leave the window and an offscreen
      // position stays reachable. Bounds stay enforced and nothing else changes;
      // the ordinary selection-driven behaviour returns with the interaction.
      this.listTop = top;
      return top;
    }
    const selectedKey = selectedIndex >= 0 ? entries[selectedIndex]?.key : undefined;
    const shown = this.displayedRoster;
    // A wheel notch over the drawn roster moves this viewport away from the
    // highlighted entry on purpose (#439). The selection-following rules below
    // therefore re-engage only when something OTHER than that deliberate
    // scroll changed the drawn layout: a different highlighted entry (every
    // keyboard step), a changed roster projection (a reorder can move the
    // highlighted entry to a place the retained window would not draw), a pane
    // size or available list height the previous roster render did not draw, or
    // a different rendered height for the highlighted card. Nothing else may
    // silently undo an operator's scroll.
    // A move preview (#477) is the one projection change the committed-order
    // signature cannot see, because it never touches the committed order. The
    // index the retained render recorded for the highlighted entry IN ITS OWN
    // PROJECTION does tell them apart: a keyboard step or a drag preview moves
    // that card to a different index than that render had it at, so the window
    // follows it and the card being moved, with its insertion marker, is never
    // left off-screen — including after a wheel scroll had moved the window past
    // it. A wheel notch moves only the window, never the card, so it stays
    // untouched.
    const drawnIndex = shown === undefined ? undefined
      : this.drawnIndexOfKey(shown, selectedKey);
    const previewMovedSelection = drawnIndex !== undefined
      ? drawnIndex !== selectedIndex
      // The retained map drew neither the committed order nor the projection
      // this render draws, so it is behind the live preview: re-follow rather
      // than leave an in-progress move invisible.
      : this.sessionMove !== undefined;
    const followsSelection = previewMovedSelection
      || shown === undefined
      || shown.selectedKey !== selectedKey
      || shown.signature !== this.rosterSignature()
      || shown.cols !== cols
      || shown.rows !== rows
      || shown.listRows !== listRows
      || (selectedKey !== undefined
        && shown.selectedKey === selectedKey
        && shown.heights.get(selectedKey) !== undefined
        && shown.heights.get(selectedKey) !== heights[selectedIndex]);
    if (followsSelection && selectedIndex >= 0) {
      // While the KEYBOARD move mode previews a move, the window keeps the card
      // being moved AND the destination card its insertion marker sits on
      // drawable WHEN BOTH FIT, or the operator could commit a move whose
      // preview they never saw. The two cards are adjacent in the previewed
      // projection, so the window budgets from the earlier to the later of them;
      // when their combined height does not fit, the COMPLETE moving card wins
      // instead. A pointer drag owns its own viewport anchor rather than this
      // rule (the early return above and its anchor re-proof), so a drag is
      // never fought here.
      const move = this.sessionMove;
      const targetIndex = move?.via === "keyboard" && move.targetKey !== undefined
        ? entries.findIndex((entry) => entry.key === move.targetKey)
        : -1;
      let followIndex = targetIndex >= 0 ? Math.min(selectedIndex, targetIndex) : selectedIndex;
      let followEnd = targetIndex >= 0 ? Math.max(selectedIndex, targetIndex) : selectedIndex;
      const pairHeight = heights
        .slice(followIndex, followEnd + 1)
        .reduce((sum, height) => sum + height, 0);
      if (targetIndex >= 0 && pairHeight > listRows) {
        followIndex = selectedIndex;
        followEnd = selectedIndex;
      }
      if (followIndex < top) {
        top = followIndex;
      }
      let used = 0;
      for (let index = top; index <= followEnd; index += 1) {
        used += heights[index] ?? 1;
      }
      while (used > listRows && top < followIndex) {
        used -= heights[top] ?? 1;
        top += 1;
      }
    }
    let tail = 0;
    for (let index = top; index < heights.length; index += 1) {
      tail += heights[index] ?? 1;
    }
    while (top > 0 && tail + (heights[top - 1] ?? 1) <= listRows) {
      top -= 1;
      tail += heights[top] ?? 1;
    }
    this.listTop = top;
    return top;
  }

  /**
   * One entry's rows. Native-session cards: a title line holding ONLY the
   * sanitized canonical title, a status line (selection marker plus
   * observed/unknown agent and input state), an honest background-count
   * line, and — when expanded — two generic sanitized activity rows. A remote
   * card inserts exactly one indented owner-host line directly under the title.
   */
  private renderEntryLines(
    entry: SidebarEntry,
    selected: boolean,
    cols: number,
    moving = false,
    insertion?: "before" | "after",
  ): string[] {
    const marker = moving ? ">>" : selected ? "> " : "  ";
    // The insertion marker of a previewed move reuses the destination card's own
    // marker column (the same two cells as the selection marker), so it states
    // which side the moved card lands on without adding a row, a column, or any
    // permanent layout, and it can never be clipped or ellipsized away.
    const insertionMarker = insertion === undefined ? undefined
      : insertion === "before" ? INSERTION_MARKER_BEFORE : INSERTION_MARKER_AFTER;
    if (entry.kind === "item" && entry.item !== undefined) {
      const item = entry.item;
      // The sidebar-selected navigation target keeps its own highlight even when
      // the highlighted card is also the conversation that actually owns Main:
      // the left highlight is what the operator is pointing at, so it wins on the
      // overlap. As soon as navigation moves to another card the owner reclaims
      // its brighter owner title, and with Main's focus active the owner is the
      // only mark. Blue belongs ONLY to the left navigation target and the owner
      // colour ONLY to the actual owner, so the two never merge on one card and
      // the existing `>` marker still identifies the target either way. Both
      // roles come from the host's own palette, so a theme change restyles them
      // without ever merging or moving the distinction.
      let titleSgr: string;
      if (selected && this._focus !== "main") {
        titleSgr = this.paint("selected");
      } else if (this.activeMainOwnerID === item.id) {
        titleSgr = this.paint("activeMain");
      } else {
        titleSgr = this.paint("title");
      }
      const lines = [
        wrapRow(cardTitle(item), cols, titleSgr),
        wrapRow(`${insertionMarker ?? marker}${this.cardStatusRuns(item, cols)}`, cols),
      ];
      // #953: the waiting row's fixed explanation is its own row, directly under
      // the status line and drawn collapsed or expanded, so the reason is never
      // hidden by a collapsed card. It is one fixed line of item state: a
      // pending request, a notice, or a focus change never changes it.
      if (offersClaudeRestoreWait(item)) lines.push(wrapRow(CLAUDE_RESTORE_WAITING_DETAIL, cols));
      lines.push(wrapRow(this.cardBackgroundLine(item, cols), cols));
      const callback = this.cardCallbackLine(item.callbackDelivery, cols);
      if (callback !== undefined) lines.push(callback);
      if (!this.collapsedItemIds.has(item.id)) {
        const activity = renderActivityLines(item.activity, cols);
        // #912: the flagged restore's first failure row gets the same width-aware
        // formatting as the collapsed card, in place and without changing height.
        const restoreReason = item.unavailable === true && offersNativeRowRetry(item)
          ? rowFailureReason(item)
          : undefined;
        if (restoreReason !== undefined && activity.length > 0) {
          activity[0] = renderNativeRestoreFailure(restoreReason, cols, "    ");
        }
        while (activity.length < ACTIVITY_LINES_MAX) {
          activity.push(wrapRow("", cols));
        }
        lines.push(...activity);
      }
      // The dedicated affordance is the card's last row (with the failure reason
      // as its own row when the card is collapsed), and it never replaces
      // another row.
      lines.push(...this.cardRetryLines(item, cols));
      return lines;
    }
    if (entry.kind === "remote") {
      // A projected remote card always carries its structured facts; if one
      // somehow does not, draw an honest placeholder instead of falling
      // through to a host action row that could be mistaken for Quit host.
      if (entry.remote === undefined) {
        return [wrapRow(`${marker}Remote session unavailable`, cols)];
      }
      return this.renderRemoteEntryLines(entry, entry.remote, selected, cols, moving, insertion);
    }
    if (entry.kind === "diagnostics" && entry.warning !== undefined) {
      const warning = entry.warning;
      const count = warning.count > 9999 ? "9999+" : String(warning.count);
      const title = warning.count > 0 ? `! Terminal diagnostics (${count})` : "! Terminal diagnostics";
      // Appends are queued asynchronously with no per-record acknowledgement,
      // so a healthy status only points at the log and never claims a save
      // completed. A known persistence failure is shown explicitly.
      const status = warning.logStatus === "ok"
        ? "details: diagnostics log"
        : `NOT saved: ${terminalDiagnosticsFailurePhrase(warning.logFailure)}`;
      return [
        wrapRow(`${marker}${title}`, cols,
          selected && this._focus !== "main" ? this.paint("selected") : this.paint("title")),
        wrapRow(`  ${status}`, cols, this.paint("secondary")),
        wrapRow("  enter clears warning", cols),
      ];
    }
    // ONE grouped Settings row (#613): there is no independent Network or Host
    // shortcuts row any more. Pending-request discoverability stays where it
    // already was — the roster's own bounded alert band — and the Network
    // submenu row inside Settings carries the same request count annotation
    // the old top-level row did.
    const text = entry.kind === "saved"
      ? `${marker}Saved conversations`
      : entry.kind === "new"
        ? `${marker}New session`
        : entry.kind === "settings"
          ? `${marker}Settings`
          : `${marker}Quit host`;
    // Host-owned action rows take the palette's selection target while a
    // sidebar-owned surface has focus; they are never the native active owner.
    return [wrapRow(text, cols, selected && this._focus !== "main" ? this.paint("selected") : undefined)];
  }

  /**
   * One projected remote card at the local card shape plus exactly one line:
   * an ordinary indented owner-host line directly under the canonical title.
   * It reuses the existing bounded title/status/background/activity helpers
   * through the remote display-facts adapter, keeps the honest current-vs-stale
   * mark on the host line ahead of the variable-length friendly label, and
   * never draws the owner workspace path, invents a local status, agent dir,
   * or current file.
   */
  private renderRemoteEntryLines(
    entry: SidebarEntry,
    remote: SidebarRemoteEntry,
    selected: boolean,
    cols: number,
    moving = false,
    insertion?: "before" | "after",
  ): string[] {
    const marker = moving ? ">>" : selected ? "> " : "  ";
    const insertionMarker = insertion === undefined ? undefined
      : insertion === "before" ? INSERTION_MARKER_BEFORE : INSERTION_MARKER_AFTER;
    const facts = remoteSessionStatusFacts(remote.row, remote.backendReported);
    // Same owner/navigation split as local cards, with the same precedence: the
    // navigation highlight wins while it sits on the owner card under sidebar
    // focus, and the actual remote content owner reclaims its brighter owner
    // title as soon as the highlight moves or Main's focus is active. The
    // structured owner identity is never inferred from the left highlight.
    let titleSgr: string;
    if (selected && this._focus !== "main") {
      titleSgr = this.paint("selected");
    } else if (this.remoteIsActiveMainOwner(remote)) {
      titleSgr = this.paint("activeMain");
    } else {
      titleSgr = this.paint("title");
    }
    const hostLabel = sanitizeBounded(remote.hostLabel, PEER_LABEL_MAX_CODEPOINTS);
    // Staleness leads the variable-length owner label so clipping can never
    // hide the honest observation behind a long friendly name. Only the actual
    // sanitized hostname takes the palette's remote-host foreground; the
    // indentation, the `host ` word, and `[stale] ` stay ordinary pane text.
    const stale = remote.rosterState === "stale" ? "[stale] " : "";
    // The marker stays visible at every width. Only the optional hub name
    // yields space to the owner and its stale indicator.
    const relayLabel = remote.relayLabel === undefined
      ? undefined
      : sanitizeBounded(remote.relayLabel, PEER_LABEL_MAX_CODEPOINTS);
    const via = relayLabel === undefined ? "" : ` via ${relayLabel}`;
    // Leave space for the ellipsis after both markers on narrow overlays.
    let prefix = `  host ${stale}`;
    if (relayLabel !== undefined && stale !== "" && visibleWidth(`${prefix}~...`) > cols) {
      prefix = visibleWidth(`  ${stale}~...`) <= cols ? `  ${stale}` : stale;
    }
    const relayFits = relayLabel !== undefined && visibleWidth(`${prefix}~${hostLabel}${via}`) <= cols;
    const relayMarker = relayLabel === undefined ? "" : this.relayMarker();
    // The explicit reset closes the name's own run before the row's padding.
    const paintedHostLabel = `${this.paint("remoteHost")}${hostLabel}\x1b[0m`;
    const lines = [
      wrapRow(remoteCardTitle(remote), cols, titleSgr),
      wrapRow(`${prefix}${relayMarker}${paintedHostLabel}${relayFits ? via : ""}`, cols),
      wrapRow(`${insertionMarker ?? marker}${this.cardStatusRuns(facts, cols)}`, cols),
      wrapRow(this.cardBackgroundLine(facts, cols), cols),
    ];
    const callback = this.cardCallbackLine(remote.row.callbackDelivery, cols);
    if (callback !== undefined) lines.push(callback);
    const recovery = remoteRecoveryOffer(remote);
    if (recovery !== undefined) lines.push(wrapRow(recoveryWords(recovery).affordance, cols));
    if (!this.collapsedRemoteEntryKeys.has(entry.key)) {
      const activity = renderActivityLines(remote.row.activity, cols);
      while (activity.length < ACTIVITY_LINES_MAX) {
        activity.push(wrapRow("", cols));
      }
      lines.push(...activity);
    }
    return lines;
  }

  /** True only when Main reports this exact remote card as the actual content owner. */
  private remoteIsActiveMainOwner(remote: SidebarRemoteEntry): boolean {
    const owner = this.activeMainOwner_;
    return owner !== undefined && owner.kind === "remote"
      && owner.hostId === remote.hostId
      && owner.hostRunId === remote.hostRunId
      && owner.rowId === remote.row.id;
  }

  /** True when at least one left-roster card can be moved with `m`/`M`. */
  private hasMovableSessions(): boolean {
    return this.entries.some((entry) => isSessionRosterEntry(entry)
      && ownerKeyForSessionEntry(entry) !== undefined);
  }

  /** True when at least one left-roster card can be expanded/collapsed with Space. */
  private hasExpandableCards(): boolean {
    return this.entries.some((entry) => entry.kind === "item" || entry.kind === "remote");
  }

  /**
   * Retire all pointer targets and creation receipts when the form cannot fit.
   */
  private renderFormPaneTooSmall(cols: number, rows: number): { lines: string[] } {
    this.invalidateFormPanePresentations();
    this.releaseHiddenNewFormFocus();
    return this.renderTooSmall(cols, rows);
  }

  private renderFormPane(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    const editing = this.formKind === "edit";
    if (this.formHostPicker !== undefined) return this.renderFormHostPicker(this.formHostPicker, cols, rows);
    // Only the New form carries the single Host line; Edit keeps its exact
    // existing layout and row budget at every geometry. A REMOTE Edit names the
    // owner whose session it renames INSIDE that same existing header row
    // (bounded to the pane), so no row is added anywhere and the local Edit
    // header stays byte-identical.
    const newForm = this.formKind === "new";
    const remoteEditTarget = editing && this.editTarget !== undefined
      && (this.editTarget.kind === "remote" || this.editTarget.kind === "remote-codex")
      ? this.editTarget
      : undefined;
    const editHostLabel = this.editTarget?.kind === "claude-read-only"
      ? this.editTarget.hostLabel : remoteEditTarget?.hostLabel;
    const header = editing
      ? editHostLabel === undefined
        ? " Edit native session name "
        : truncateToWidth(` Edit native session name - ${editHostLabel} `, cols, "...", true)
      : " New session ";
    if (editing && this.editTarget?.kind === "claude-read-only") {
      return this.renderReadOnlyClaudeEdit(header, this.editTarget.currentName, cols, rows);
    }
    const cycles = newForm && (this.formHostFocused || this.formProviderFocused || this.formModeFocused);
    const selector = cycles || (newForm && this.formCreateFocused);
    const localPath = newForm && !selector && !this.newFormCloneSlotActive() && !this.newFormHostIsRemote();
    const { submit, cancel, complete: completionKey } = this.formHints;
    const key = (name: string) => name === "escape" ? "Esc" : name.charAt(0).toUpperCase() + name.slice(1);
    const advance = newForm && this.newFormTabAdvances();
    const forward = advance ? ["Tab next"] : localPath && completionKey !== "unbound" ? [`${key(completionKey)} complete`] : [];
    const actions = [`${key(submit)} next`, `${key(cancel)} cancel`];
    const use = [
      ...(this.formCreateFocused ? ["Enter create"] : this.formHostFocused ? ["Enter list"] : []),
      ...(cycles ? ["←/→ change"] : []),
    ];
    const hints = selector
      ? [...use, "Tab next", "Shift+Tab previous", "Esc back"]
      // With submit bound to Tab both say the same thing.
      : [...forward.filter((hint) => !actions.includes(hint)), "Shift+Tab previous", ...actions];
    const compact = selector ? [...use, "Tab next", "Esc back"]
      : [advance ? "Tab/⇧Tab" : forward[0] ?? "Shift+Tab previous", ...actions];
    const footerLines = editing
      ? wrapHintLines([`${submit} save`, `${cancel} cancel`, `${this.formHints.clear} clear`, `${this.formHints.externalEditor} external editor`], cols)
      : wrapHintLines(cols < 60 && rows < 16 ? compact : [" " + hints[0], ...hints.slice(1)], cols, " · ");
    const noticeLines = this.formNotice === undefined
      ? []
      : wrapHintLines([`! ${this.formNotice}`], cols);
    if (footerLines === undefined || noticeLines === undefined || visibleWidth(header) > cols || !this.formField) {
      return this.renderFormPaneTooSmall(cols, rows);
    }
    // Only a COMPLETE render may leave a pointer/activation map behind: a
    // too-small or wrapped-refusal fallback must not keep an earlier New form's
    // Provider row authorizable, nor claim a control the operator cannot see.
    this.formProviderDisplay = undefined;
    this.formModeDisplay = undefined;
    this.formCreateDisplay = undefined;
    this.formTextFieldDisplays = [];
    const codexOutcome = editing && this.editTarget?.kind === "owned-codex" ? this.editTarget.outcome : undefined;
    const error = codexOutcome === "refused" ? OWNED_CODEX_RENAME_REFUSED_NOTICE
      : codexOutcome === "unconfirmed" ? "Name may have changed; Codex rename unconfirmed. Check before retrying"
        : newForm && this.newFormProviderNotice !== undefined
          ? [this.formError, this.newFormProviderNotice].filter((text) => text !== undefined).join("; ") : this.formError;
    const statusText = this.pendingCreate !== undefined
      ? ` Starting (request ${this.pendingCreate.requestId}) `
      : this.pendingRename !== undefined ? " Saving native name... "
        : error !== undefined ? ` ! ${error} ` : undefined;
    // A clone's failure feedback carries the fixed advice to check the
    // destination before retrying — losing it to a one-row truncation could
    // hide the warning about a checkout that may remain on disk (#857 review).
    // Only a clone wraps every error, and its extra rows are charged to
    // the layout BEFORE any control is drawn; ordinary forms wrap only the
    // notice about the provider selection, where they have room.
    const providerNotice = newForm && (this.newFormProviderNotice !== undefined
      || (error !== undefined && error === this.newFormProviderRefusal));
    const wrappedError = newForm && (this.newFormCloneWorkspace || providerNotice)
      && this.pendingCreate === undefined && error !== undefined
      ? wrapHintLines([`! ${error}`], cols) : undefined;
    // The notice may name the Provider line, so it never pushes a selector out.
    const wrapFits = wrappedError !== undefined && (this.newFormCloneWorkspace
      || rows - footerLines.length - noticeLines.length - wrappedError.length
        >= 6 + Number(this.newFormProviderAvailable()) + Number(this.workspaceModeShown()));
    const statusRows = wrapFits ? wrappedError : statusText === undefined ? [] : [statusText];
    const clone = newForm && this.newFormCloneWorkspace;
    // Reserve a visible path, status and footer before offering optional controls.
    // Share adjacent rules between text fields. On short panes drop whitespace
    // first, then omit the two extra rules before dropping an input.
    const available = rows - footerLines.length - noticeLines.length - statusRows.length;
    const room = available - 6; // title, Host, three rows for the path editor, and Create session
    const provider = newForm && this.newFormProviderAvailable() && room >= 1;
    const mode = newForm && this.workspaceModeShown() && room > Number(provider);
    const spare = room - Number(provider) - Number(mode);
    this.formProviderRowSuppressed = newForm && !provider;
    this.formModeRowSuppressed = !mode;
    if (!provider) this.formProviderFocused = false;
    if (!mode) this.formModeFocused = false;
    const left = Math.min(cols - 1, editing ? 12 : cols >= 60 ? 17 : 14);
    const width = cols - left;
    const cloneMinimum = clone && mode && width >= CLONE_FIELD_MIN_VALUE_WIDTH
      ? Math.min(2, spare) : 0;
    const fieldRows = editing ? rows - 5 - footerLines.length - noticeLines.length : 3 + spare - cloneMinimum;
    if (fieldRows < 1) return this.renderFormPaneTooSmall(cols, rows);
    const fieldFrame = this.formField.render(width, fieldRows);
    if (!fieldFrame.cursor.visible || fieldFrame.lines.length === 0) return this.renderFormPaneTooSmall(cols, rows);

    // Measure both drafts before spending any free rows on rules or padding.
    // Pi's editor shows at most 30% of its virtual height as editable rows.
    const freeRows = 3 + spare - fieldFrame.lines.length;
    const gitFields = CLONE_SLOTS.map((slot) => {
      const input = this.cloneInputs[slot];
      const field = input.field;
      if (!cloneMinimum || !field) return undefined;
      const frame = field.render(width, Math.min(PANE_MAX_ROWS, Math.max(8, Math.ceil((freeRows + 1) / 0.3))));
      const body = frame.lines.slice(frame.contentRow, -1);
      if (frame.contentRow < 0 || !body.length) return undefined;
      return { field, frame, body };
    });
    const extraRows = freeRows - gitFields.reduce((sum, item) => sum + (item?.body.length ?? 0), 0);
    const rules = clone && extraRows >= 2;
    const spacing = newForm && rows >= 16 && extraRows >= (clone ? 4 : 2);
    const lines = [wrapRow(header, cols, this.paint("header"))];
    const label = (name: string, focused: boolean) => ((focused ? "> " : "  ") + name).padEnd(left);
    const drawChoice = (name: string, value: string, focused: boolean, optionKey: string) => {
      const size = Math.min(width, Math.max(30, visibleWidth(value) + 4));
      const shown = size >= 5 ? `[ ${truncateToWidth(value, size - 4, "...", true)} ]` : value;
      const row = lines.length;
      lines.push(wrapRow(label(name, focused) + shown, cols, focused ? this.paint("accent") : undefined));
      return { cols, rows, row, valueStart: left, valueEnd: left + size, optionKey, formGeneration: this.formGeneration };
    };
    this.formHostDisplay = undefined;
    if (spacing) lines.push("");
    if (newForm) {
      this.formHostDisplay = { pane: "new", ...drawChoice("Host", this.currentNewFormHostLabel(),
        this.formHostFocused, this.newFormHostOptionsKey()) };
      if (provider) {
        this.formProviderDisplay = drawChoice(NEW_FORM_PROVIDER_LABEL, this.currentNewFormProviderLabel(),
          this.formProviderFocused, this.newFormProviderOptionsKey());
      }
      if (mode) {
        const unsupported = clone ? !this.newFormCloneWorkspaceSupported()
          : this.newFormCreateWorkspace && !this.newFormCreateWorkspaceSupported();
        const value = WORKSPACE_MODES[this.workspaceMode];
        this.formModeDisplay = {
          ...drawChoice("Workspace", unsupported ? `${value} (unsupported here)` : value,
            this.formModeFocused, this.workspaceOptionsKey()),
          hostKey: this.newFormHostKey(),
        };
      }
    }
    if (spacing) lines.push("");
    if (editing) {
      lines.push(wrapRow(" Current name (display only; type a complete replacement): ", cols));
      lines.push(wrapRow(sanitizeBounded(this.editTarget?.currentName ?? "", 256), cols));
    }
    const active = (slot: "workspace" | CloneSlot) => !this.formHostFocused && !this.formProviderFocused
      && !this.formModeFocused && !this.formCreateFocused && this.newFormActiveSlot === slot;
    const rule = (highlight: boolean) => wrapRow(" ".repeat(left) + "─".repeat(width), cols,
      this.paint(highlight ? "accent" : "hint"));
    let budget = freeRows - (spacing ? 2 : 0) - (rules ? 2 : 0);
    let cloneCursor: { column: number; row: number } | undefined;
    const complete = { cloneUrl: false, cloneBranch: false };
    for (const [index, slot] of CLONE_SLOTS.entries()) {
      const input = this.cloneInputs[slot];
      const item = gitFields[index];
      const focused = active(slot);
      input.suppressed = clone && (!item || budget < 1 || (focused && !item.frame.cursor.visible));
      if (!item || input.suppressed) {
        budget = 0;
        continue;
      }
      const { field, frame, body } = item;
      const value = field.getValue();
      // Scrolled text and paste markers must never certify a hidden value.
      const reserve = slot === "cloneUrl" && cloneMinimum === 2 ? 1 : 0;
      complete[slot] = body.length <= budget - reserve && body.map(line => line.trimEnd()).join("") === value;
      const caret = focused ? frame.cursor.row - frame.contentRow : 0;
      const first = complete[slot] ? 0 : Math.max(0, Math.min(caret, body.length - 1));
      const shown = complete[slot] ? body.length : 1;
      if (rules) lines.push(rule(focused || (slot === "cloneBranch" && active("cloneUrl"))));
      const top = lines.length;
      const prefix = label(CLONE_FIELD_SPECS[slot].prefix, focused);
      for (let i = 0; i < shown; i++) {
        const content = slot === "cloneBranch" && !value ? this.paint("hint") + "(default)" : body[first + i];
        lines.push(wrapRow((i === 0 ? prefix : " ".repeat(left)) + content, cols));
      }
      this.captureFormTextFieldDisplay(field, frame, prefix, left, top, shown, cols, rows,
        frame.contentRow + first, `new:${slot}`);
      if (focused) cloneCursor = { column: Math.min(left + frame.cursor.column, cols - 1), row: top + caret - first };
      budget -= shown;
    }
    if (this.newFormCloneSlotActive() && !this.cloneSlotDrawn()) this.releaseCloneSlotFocus();
    const prefix = editing ? "> New name: " : label(clone ? "Destination" : "Path", active("workspace"));
    const fieldTopRow = lines.length;
    const pathRows = labeledFieldRows(fieldFrame, Math.min(fieldRows, fieldFrame.lines.length), prefix, left, cols);
    if (!pathRows) return this.renderFormPaneTooSmall(cols, rows);
    if (newForm && fieldFrame.contentRow === 1) {
      // Preserve the native editor's scroll indicators and completion list.
      const bottom = fieldFrame.lines.indexOf("─".repeat(width), 2);
      if (fieldFrame.lines[0] === "─".repeat(width)) {
        pathRows[0] = rule(active("workspace") || (rules && active("cloneBranch")));
      }
      if (bottom >= 0 && bottom < pathRows.length) pathRows[bottom] = rule(active("workspace"));
    }
    lines.push(...pathRows);
    this.captureFormTextFieldDisplay(this.formField, fieldFrame, prefix, left, fieldTopRow, pathRows.length,
      cols, rows, 0, newForm ? "new" : this.formTextFieldSlot());
    if (newForm) {
      const button = `[ ${NEW_FORM_CREATE_LABEL} ]`;
      const start = Math.min(left, Math.max(2, cols - button.length));
      const row = lines.length;
      lines.push(wrapRow((this.formCreateFocused ? "> " : "  ").padEnd(start) + button, cols,
        this.formCreateFocused ? this.paint("accent") : undefined));
      this.formCreateSuppressed = false;
      this.formCreateDisplay = {
        cols, rows, row, valueStart: start, valueEnd: Math.min(cols, start + button.length),
        formGeneration: this.formGeneration,
      };
    }
    for (const status of statusRows) lines.push(wrapRow(status, cols));
    for (const noticeLine of noticeLines) lines.push(wrapRow(noticeLine, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const footerLine of footerLines) lines.push(wrapRow(footerLine, cols, this.paint("hint")));

    if (newForm && (this.newFormHostIsRemote() || this.newFormCreateWorkspace || this.cloneWasSelected
      || this.newFormProviderReselected)) {
      this.commitCloneDrafts();
      this.captureCreateFormCandidate(
        this.formField.getValue(), cols, rows, provider,
        mode ? this.newFormCreateWorkspace : undefined, this.newFormCreateWorkspaceSupported(),
        mode && clone ? {
          url: this.cloneInputs.cloneUrl.draft, branch: this.cloneInputs.cloneBranch.draft,
          urlDrawn: complete.cloneUrl, branchDrawn: complete.cloneBranch,
        } : undefined, this.newFormCloneWorkspaceSupported(),
      );
    } else {
      this.createFormCandidate = undefined;
    }
    // The written-submit candidate exists only for a REMOTE Edit target: a local
    // rename keeps its exact previous path and adds no writer boundary.
    if (remoteEditTarget !== undefined) {
      this.captureEditFormCandidate(this.formField.getValue(), cols, rows);
    } else {
      this.editFormCandidate = undefined;
    }

    const choice = this.formHostFocused ? this.formHostDisplay
      : newForm && this.formCreateFocused ? this.formCreateDisplay
      : this.formProviderFocused ? this.formProviderDisplay : this.formModeFocused ? this.formModeDisplay : undefined;
    return {
      lines,
      cursor: choice ? { column: Math.min(choice.valueStart + 1, cols - 1), row: choice.row }
        : cloneCursor ?? { column: Math.min(left + fieldFrame.cursor.column, cols - 1), row: fieldTopRow + fieldFrame.cursor.row },
    };
  }

  private renderReadOnlyClaudeEdit(header: string, currentName: string, cols: number, rows: number): { lines: string[] } {
    this.invalidateFormPanePresentations();
    const guidance = wrapHintLines([
      "Direct editing of a Claude session name from the sidebar is unsupported. Use /rename from within the session instead.",
    ], cols);
    if (guidance === undefined || visibleWidth(header) > cols || rows < 4 + guidance.length) {
      return this.renderFormPaneTooSmall(cols, rows);
    }
    const lines = [
      wrapRow(header, cols, this.paint("header")),
      wrapRow(" Current name (display only): ", cols),
      wrapRow(sanitizeBounded(currentName, 256), cols),
      ...guidance.map((line) => wrapRow(line, cols)),
    ];
    return { lines: [...lines, ...blankLines(rows - lines.length - 1), wrapRow("esc close", cols, this.paint("hint"))] };
  }

  /** Host-owned editor for the two reserved sidebar chords. */
  /**
   * The grouped Settings submenu. It owns no capability of its own: each row
   * opens an existing pane, and the drawn text states the current appearance so
   * the state never depends on a color.
   */
  private renderSettingsMenuPane(
    cols: number,
    rows: number,
  ): SettingsPaneFrame {
    // Only a COMPLETE render may leave a pointer/activation map behind: a
    // too-small or wrapped-refusal fallback must not keep an earlier pane's
    // rows authorizable.
    this.settingsDisplay = undefined;
    const header = " Settings ";
    // #653: the read-only reader of a clipped result notice covers the menu.
    const returnNotice = this.settingsReturnNotice;
    const reader = this.activeNoticeReader("settings");
    if (reader !== undefined) {
      if (returnNotice !== undefined) return this.renderNoticeReader(reader, header, { notice: returnNotice, disclosure: false }, cols, rows);
      this.noticeReader = undefined;
    }
    const contextLines = wrapHintLines([
      `theme: ${sidebarThemeLabel(this.themeId)}`,
      ...(this.legacyToggleOverride ? [`Legacy --sidebar-key override active: ${this.toggleLabel}`] : []),
    ], cols);
    const footerLines = wrapHintLines([
      `${this.toggleLabel} toggle`,
      "up/down select",
      "enter open",
      "esc back",
    ], cols);
    const noticeLines = this.formError === undefined ? [] : wrapHintLines([`! ${this.formError}`], cols);
    if (contextLines === undefined || footerLines === undefined || noticeLines === undefined
      || visibleWidth(header) > cols) return this.renderTooSmall(cols, rows);
    const paneRows = this.settingsRows();
    // #653: the result notice of a finished review-settings open, never
    // shortened: whole when the menu leaves room, otherwise its leading rows
    // and the reader cue. Every menu entry is always drawn.
    let returnLines: string[] = [];
    let drawnHeader = header;
    if (returnNotice !== undefined) {
      const budget = rows - 1 - contextLines.length - noticeLines.length - footerLines.length - paneRows.length;
      // Without room for every entry the menu is too small, as before; a
      // result never takes an entry's row (its cue joins the chrome instead).
      if (budget < 0) return this.renderTooSmall(cols, rows);
      const readerKey = this.noticeReaderKey("settings");
      const fit = this.reviewSettingsNoticeFit(returnNotice, cols, budget, readerKey);
      returnLines = fit.lines;
      if (fit.clipped) this.noticeReaderOffer = this.currentNoticeAnchor("settings");
      if (fit.cueInChrome === true) drawnHeader = this.noticeReaderChrome(header, footerLines, readerKey, cols);
    }
    const listRows = rows - 1 - contextLines.length - noticeLines.length - returnLines.length - footerLines.length;
    // The grouped menu has no scrolling: it always draws from the first entry,
    // so a pane that cannot show EVERY entry would let navigation highlight a
    // row that is never drawn and can therefore never be activated. Exactly as
    // the Theme picker requires, an incomplete menu truthfully falls back and
    // keeps no activation map.
    if (listRows < paneRows.length) return this.renderTooSmall(cols, rows);
    const selectedIndex = this.normalizeSettingsSelection(paneRows);
    const lines: string[] = [wrapRow(drawnHeader, cols, this.paint("header"))];
    for (const line of contextLines) lines.push(wrapRow(line, cols, this.paint("secondary")));
    for (const line of noticeLines) lines.push(wrapRow(line, cols, this.paint("notice")));
    for (const line of returnLines) {
      lines.push(wrapRow(line, cols, this.paint(returnNotice?.type === "info" ? "secondary" : "error")));
    }
    const drawn: DisplayedSettingsRow[] = [];
    for (let index = 0; index < paneRows.length && drawn.length < listRows; index += 1) {
      const row = paneRows[index];
      const selected = index === selectedIndex;
      // The written position is the pointer target, exactly like every other
      // host menu here.
      drawn.push({ paneRow: lines.length, row });
      lines.push(wrapRow(
        `${selected ? "> " : "  "}${row.text}`,
        cols,
        selected ? this.paint("selected") : undefined,
      ));
    }
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.paint("hint")));
    this.markNoticeReaderReturnDrawn("settings", cols, rows, lines);
    this.settingsDisplay = {
      cols,
      rows,
      signature: this.settingsRowsSignature(paneRows),
      selectedKey: paneRows[selectedIndex]?.key,
      entries: drawn,
    };
    return { lines };
  }

  /**
   * The deliberate saved-conversation picker: canonical captions only, with
   * truthful loading/empty/unavailable/partial notices and wrapped keyboard
   * hints. It occupies the same form-pane slot (right pane on wide layouts,
   * full-content overlay on narrow ones) as New/Edit.
   */
  private renderSavedPane(cols: number, rows: number): { lines: string[]; cursor?: { column: number; row: number } } {
    // A fresh render starts with no displayed rows; a too-small fallback never
    // establishes a displayable selection, so the saved-open guard stays closed.
    this.displayedSavedRows = undefined;
    this.savedQueryDisplay = undefined;
    // Only a complete remote render below may re-establish a picker frame.
    const previousCandidate = this.savedPickerCandidate;
    this.savedPickerCandidate = undefined;
    // One Host choice for the whole frame: `renderSavedQueryLine` renders the
    // native query field, which can reenter and change the live choice, so this
    // frame's remote state AND its canonical host identity come from this one
    // captured read and are never re-read from the live property afterwards.
    const chosenHost = this.savedHost;
    const remote = chosenHost.kind === "remote" ? this.remoteSaved : undefined;
    const remoteOption = remote === undefined ? undefined : this.currentSavedHostOption();
    // The Host line is part of this picker only when a remote choice exists;
    // otherwise every row below is exactly the existing Local layout.
    const hostLine = this.savedHostLineShown();
    if (!hostLine) this.savedHostFocused = false;
    const header = " Saved conversations ";
    const queryRow = hostLine ? 2 : 1;
    const queryLine = this.renderSavedQueryLine(cols, queryRow);
    // Delete hints follow the Local picker unchanged, and for a remote choice the
    // OWNER's live delete exposure only (never this viewer's own settings).
    const deleteHints = remote === undefined || remoteOption?.deleteExposed === true;
    const footerLines = wrapHintLines(
      [
        `${this.toggleLabel} toggle / ${this.savedKeyHint("tui.select.up", "up")}/${this.savedKeyHint("tui.select.down", "down")} select`,
        `${this.savedKeyHint("tui.select.confirm", "enter")} open / ${this.savedKeyHint("tui.select.cancel", "esc")} back`,
        ...(deleteHints
          ? [`${this.savedKeyHint("app.session.delete", "ctrl+d")} delete / ${this.savedKeyHint("app.session.deleteNoninvasive", "ctrl+backspace")} empty`]
          : []),
        ...(hostLine ? ["shift+tab host"] : []),
      ],
      cols,
    );
    const notices = [this.savedError, ...(remote === undefined ? [] : [this.remoteSavedNotice]), this.savedQueryNotice]
      .filter((message, index, all): message is string => message !== undefined && all.indexOf(message) === index);
    const noticeLines = notices.length === 0 ? [] : wrapHintLines(notices.map((message) => `! ${message}`), cols);
    const issueCount = remote === undefined
      ? (this.pendingSavedList === undefined ? this.savedIssueCount : 0)
      : remote.result?.issueCount ?? 0;
    const issueLines = issueCount > 0
      ? wrapHintLines([`${issueCount} catalog issue(s) not shown`], cols)
      : [];
    if (footerLines === undefined || noticeLines === undefined || issueLines === undefined
      || visibleWidth(header) > cols) {
      return this.renderTooSmall(cols, rows);
    }
    // The fixed details area is reserved between the list and the footer so
    // notices can never displace it or make an impossible action look done.
    const hostRows = hostLine ? 1 : 0;
    const fixedRows = hostRows + 2 + SAVED_DETAILS_ROWS + noticeLines.length + issueLines.length + footerLines.length;
    const listRows = rows - fixedRows;
    if (listRows < 1) {
      return this.renderTooSmall(cols, rows);
    }
    this.savedLastListRows = listRows;

    const lines: string[] = [wrapRow(header, cols, this.paint("header"))];
    let hostRow: number | undefined;
    let hostValueEnd = 0;
    if (hostLine) {
      // The New form's one Host line, reused: same marker/label style, value
      // span, clipping, and drawn-geometry pointer target.
      const hostPrefix = this.savedHostFocused ? `> ${SAVED_HOST_PREFIX}` : `  ${SAVED_HOST_PREFIX}`;
      const hostPrefixWidth = Math.min(visibleWidth(hostPrefix), cols - 1);
      const hostAvailable = Math.max(1, cols - hostPrefixWidth);
      const label = this.savedHost.kind === "local"
        ? NEW_FORM_LOCAL_HOST_LABEL
        : remoteOption?.label ?? this.savedHost.label;
      const hostValue = truncateToWidth(`[ ${label} ]`, hostAvailable, "...", true);
      hostRow = lines.length;
      hostValueEnd = hostPrefixWidth + Math.max(1, visibleWidth(hostValue));
      lines.push(wrapRow(`${hostPrefix}${hostValue}`, cols));
      if (this.savedPickerId !== undefined) {
        this.formHostDisplay = Object.freeze({
          pane: "saved" as const,
          cols,
          rows,
          row: hostRow,
          valueStart: hostPrefixWidth,
          valueEnd: hostValueEnd,
          optionKey: this.savedHostOptionsKey(),
          formGeneration: this.savedPickerId,
        });
      }
    }
    lines.push(queryLine.line);
    const savedInput = this.savedQueryInput;
    this.savedQueryDisplay = savedInput !== undefined && this.savedPickerId !== undefined
      && queryLine.mouseSource !== undefined
      ? Object.freeze({
        pickerId: this.savedPickerId,
        input: savedInput,
        cols,
        rows,
        region: Object.freeze({ left: 0, top: lines.length - 1, width: cols, rows: 1, firstRow: 0, height: 1 }),
        source: queryLine.mouseSource,
      })
      : undefined;
    let y = 0;
    if (remote !== undefined && chosenHost.kind === "remote") {
      // `chosenHost` is the captured choice above, so `remote !== undefined`
      // already implies the `kind` test; it only re-narrows the captured value.
      y = this.renderRemoteSavedRows(remote, chosenHost.hostId, remoteOption, lines, listRows, cols, rows, previousCandidate);
    } else if (this.pendingSavedList !== undefined) {
      lines.push(wrapRow(" Loading saved conversations... ", cols));
      y += 1;
    } else if (this.savedRows.length === 0) {
      // A failed listing never establishes an empty catalog; only a
      // successful issue-free empty one says "No saved conversations".
      if (this.savedError === undefined) {
        lines.push(wrapRow(
          this.savedQuery.trim().length > 0 ? " No matching saved conversations "
            : this.savedIssueCount > 0 ? " No conversations could be listed " : " No saved conversations ",
          cols,
        ));
        y += 1;
      }
    } else {
      const top = this.savedScrollWindow(listRows, this.savedRows.length);
      let index = top;
      const displayed: DisplayedSavedRow[] = [];
      while (index < this.savedRows.length && y < listRows) {
        const row = this.savedRows[index];
        displayed.push({ paneRow: lines.length, index, entry: row });
        lines.push(this.renderSavedRow(row, index === this.savedSelectedIndex, cols));
        y += 1;
        index += 1;
      }
      // Record exact draw-derived row locations and identity so a click/open
      // can target only a row the user actually saw; undrawn/hidden rows stay refused.
      this.displayedSavedRows = { cols, rows, entries: displayed };
    }
    // Pad the list window so the details area sits at a fixed position (just
    // above the footer), not floating up when there are few rows.
    lines.push(...blankLines(Math.max(0, listRows - y)));
    // Fixed details area for the highlighted row, updated in the same frame as
    // the list highlight. Empty (never a fabricated workspace) while loading,
    // empty, or failed; late listings are fenced by the pending request.
    // A remote selection's details stay blank until its actual owner row is
    // cached; a loading placeholder never fabricates a caption or workspace.
    const selectedRow = remote !== undefined
      ? (remote.result !== undefined && remote.resultRead === undefined
        ? this.remoteSavedRowAt(this.savedSelectedIndex)?.row
        : undefined)
      : this.pendingSavedList === undefined && this.savedRows.length > 0
        ? this.savedRows[this.savedSelectedIndex]
        : undefined;
    for (const detailLine of this.renderSavedDetails(selectedRow, cols)) {
      lines.push(wrapRow(detailLine, cols));
    }
    for (const noticeLine of noticeLines) lines.push(wrapRow(noticeLine, cols));
    for (const issueLine of issueLines) lines.push(wrapRow(issueLine, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const footerLine of footerLines) lines.push(wrapRow(footerLine, cols, this.paint("hint")));
    return {
      lines,
      // While the Host line owns focus the hardware cursor belongs to it.
      cursor: hostLine && this.savedHostFocused && hostRow !== undefined
        ? { column: Math.min(hostValueEnd, cols - 1), row: hostRow }
        : queryLine.cursor,
    };
  }

  /**
   * The remote list body: the honest unusable/loading/empty state, or the drawn
   * window of the owner result from the absolute scroll top. Each index is the
   * cached owner row through the SAME row renderer as a local row, or a loading
   * placeholder that is never a drawn (actionable) row. Empty is claimed only
   * when the owner's FULL total is zero. A complete remote list with a result
   * records the frame candidate (kept across identical redraws, so an ordinary
   * repaint never revokes an earned writer receipt). Returns the rows used.
   * `hostId` is the picker's canonical Host identity captured with this frame,
   * never a live re-read of the current choice.
   */
  private renderRemoteSavedRows(
    remote: RemoteSavedState,
    hostId: string,
    option: SavedHostOption | undefined,
    lines: string[],
    listRows: number,
    cols: number,
    rows: number,
    previousCandidate: SavedPickerCandidate | undefined,
  ): number {
    const result = remote.result;
    const catalog = remote.catalog;
    if (result === undefined || catalog === undefined) {
      const unusable = this.remoteSavedUnusableText(option);
      if (remote.resultRead !== undefined) {
        lines.push(wrapRow(" Loading saved conversations... ", cols));
        return 1;
      }
      if (unusable !== undefined) {
        lines.push(wrapRow(` ${unusable} `, cols));
        return 1;
      }
      if (this.savedError === undefined && this.remoteSavedNotice === undefined) {
        lines.push(wrapRow(" Not loaded; edit the query or choose the host again ", cols));
        return 1;
      }
      return 0;
    }
    if (result.total === 0) {
      lines.push(wrapRow(
        this.savedQuery.trim().length > 0 ? " No matching saved conversations "
          : result.issueCount > 0 ? " No conversations could be listed " : " No saved conversations ",
        cols,
      ));
      return 1;
    }
    if (this.savedSelectedIndex >= result.total) {
      this.savedSelectedIndex = result.total - 1;
      this.retireSavedViewAuthority();
    }
    const selected = this.savedSelectedIndex;
    const top = this.savedScrollWindow(listRows, result.total);
    const displayed: DisplayedSavedRow[] = [];
    const drawn: { readonly paneRow: number; readonly index: number; readonly entryId: string }[] = [];
    let y = 0;
    for (let index = top; index < result.total && y < listRows; index += 1) {
      const cached = this.remoteSavedRowAt(index);
      if (cached === undefined) {
        // A placeholder is not a row: no hit target, no details, no authority.
        lines.push(wrapRow(`${index === selected ? "> " : "  "}loading...`, cols,
          index === selected ? this.paint("selected") : undefined));
      } else {
        const identity: RemoteSavedRowIdentity = Object.freeze({
          hostId,
          hostRunId: catalog.hostRunId,
          catalogId: catalog.catalogId,
          resultId: result.resultId,
          entryId: cached.entryId,
        });
        displayed.push({ paneRow: lines.length, index, entry: cached.row, remote: identity });
        drawn.push(Object.freeze({ paneRow: lines.length, index, entryId: cached.entryId }));
        lines.push(this.renderSavedRow(cached.row, index === selected, cols));
      }
      y += 1;
    }
    let candidate: SavedPickerCandidate | undefined;
    if (this.remoteSavedHostUsable(option) && option.hostRunId === catalog.hostRunId
      && remote.resultRead === undefined && this.savedPickerId !== undefined) {
      const deleteExposed = option.deleteExposed === true;
      const selectedEntryId = this.remoteSavedRowAt(selected)?.entryId;
      const identity = JSON.stringify([
        this.savedViewEpoch, this.savedPickerId, this.savedQueryRevision, hostId, catalog.hostRunId,
        catalog.catalogId, result.resultId, result.total, selected, selectedEntryId ?? null,
        deleteExposed, cols, rows, drawn.map((row) => [row.paneRow, row.index, row.entryId]),
      ]);
      if (previousCandidate !== undefined && previousCandidate.identity === identity) {
        candidate = previousCandidate;
      } else {
        const token = this.savedPickerTokenSequence++;
        candidate = {
          token,
          identity,
          presentation: Object.freeze({
            renderToken: token,
            viewEpoch: this.savedViewEpoch,
            pickerId: this.savedPickerId,
            revision: this.savedQueryRevision,
            hostId,
            hostRunId: catalog.hostRunId,
            catalogId: catalog.catalogId,
            resultId: result.resultId,
            total: result.total,
            selectedIndex: selected,
            selectedEntryId,
            deleteExposed,
            cols,
            rows,
            drawn: Object.freeze(drawn),
          }),
          written: false,
        };
      }
    }
    this.savedPickerCandidate = candidate;
    // Exact draw-derived remote rows, bound to the frame token that drew them.
    this.displayedSavedRows = candidate === undefined
      ? { cols, rows, entries: [] }
      : { cols, rows, entries: displayed, renderToken: candidate.token };
    return y;
  }

  private renderSavedQueryLine(
    cols: number,
    row = 1,
    input = this.savedQueryInput,
  ): {
    readonly line: string;
    readonly cursor: { column: number; row: number };
    /** The native Input row exactly as rendered, when its columns survived display sanitizing unchanged. */
    readonly mouseSource?: string;
  } {
    let rendered: string[];
    try { rendered = input?.render(cols) ?? []; } catch { rendered = []; }
    const source = rendered[0] ?? "";
    const markerIndex = source.indexOf(CURSOR_MARKER);
    const beforeMarker = markerIndex >= 0 ? source.slice(0, markerIndex) : source;
    const safeBefore = sanitizeBounded(beforeMarker, MAX_SAVED_QUERY_DISPLAY_CODEPOINTS);
    const withoutMarker = source.split(CURSOR_MARKER).join("");
    const safeLine = sanitizeBounded(withoutMarker, MAX_SAVED_QUERY_DISPLAY_CODEPOINTS);
    // A pointer column means the same cell to the native Input only when
    // display sanitizing removed no visible cell from its single row.
    const columnsPreserved = rendered.length === 1 && visibleWidth(safeLine) === visibleWidth(withoutMarker)
      && visibleWidth(safeLine) <= cols;
    return {
      ...(columnsPreserved ? { mouseSource: source } : {}),
      line: wrapRow(safeLine, cols),
      cursor: {
        column: Math.min(visibleWidth(safeBefore), cols - 1),
        row,
      },
    };
  }

  private savedKeyHint(action: SidebarSavedPickerAction, fallback: string, input = this.savedQueryInput): string {
    try {
      const keys = input?.keys?.(action);
      if (keys !== undefined && keys.length > 0) {
        return keys.map((key) => key === "escape" ? "esc" : key).join("/");
      }
    } catch { /* render a truthful native default if the manager is unavailable */ }
    return fallback;
  }

  /**
   * The fixed details area for one highlighted saved row: the conversation
   * caption and its EXACT recorded workspace, wrapped within the reserved
   * rows. A missing recorded workspace renders as unavailable, never a
   * current-workspace guess. Display only; it never feeds admission.
   */
  private renderSavedDetails(row: SidebarSavedRow | undefined, cols: number): string[] {
    if (row === undefined) {
      return blankLines(SAVED_DETAILS_ROWS);
    }
    const caption = sanitizeBounded(row.caption, SAVED_CAPTION_MAX_CODEPOINTS);
    const workspace = row.cwd !== undefined
      ? sanitizeBounded(row.cwd, SAVED_WORKSPACE_MAX_CODEPOINTS)
      : "workspace unavailable";
    // Reserve independent capacity for each field so a long multiword caption
    // cannot consume every row and hide the workspace (and vice versa). The
    // caption gets one row; the workspace gets the remaining rows with
    // column-safe wrapping that splits long path tokens across rows.
    const captionLines = wrapBoundedField(caption, cols, 1);
    const workspaceLines = wrapBoundedField(workspace, cols, SAVED_DETAILS_ROWS - 1);
    return [...captionLines, ...workspaceLines];
  }

  /**
   * Keeps the keyboard-highlighted saved row visible inside the list window.
   * `count` is the local row count or the remote owner's FULL result total; the
   * top is absolute either way.
   */
  private savedScrollWindow(listRows: number, count: number): number {
    const maxTop = Math.max(0, count - 1);
    let top = Math.min(Math.max(this.savedListTop, 0), maxTop);
    if (this.savedSelectedIndex < top) {
      top = this.savedSelectedIndex;
    } else if (this.savedSelectedIndex >= top + listRows) {
      top = this.savedSelectedIndex - listRows + 1;
    }
    this.savedListTop = top;
    return top;
  }

  private renderSavedRow(row: SidebarSavedRow, selected: boolean, cols: number): string {
    const marker = selected ? "> " : "  ";
    const markerWidth = visibleWidth(marker);
    const caption = sanitizeBounded(row.caption, SAVED_CAPTION_MAX_CODEPOINTS);
    let text: string;
    if (row.cwd !== undefined) {
      // One single line per entry: caption and recorded workspace summaries,
      // each fairly bounded and visibly ellipsized. The caption stays the
      // row's leading identity so picker witnesses keep matching.
      const separator = " | ";
      const available = Math.max(0, cols - markerWidth - visibleWidth(separator));
      const captionWidth = Math.floor(available / 2);
      const cwdWidth = Math.max(0, available - captionWidth);
      const cwd = sanitizeBounded(row.cwd, SAVED_WORKSPACE_MAX_CODEPOINTS);
      const visibleCaption = captionWidth > 0 ? truncateToWidth(caption, captionWidth, "...", true) : "";
      const visibleCwd = cwdWidth > 0 ? truncateToWidth(cwd, cwdWidth, "...", true) : "";
      text = `${marker}${visibleCaption}${separator}${visibleCwd}`;
    } else {
      // No recorded workspace: caption only, never a fabricated default.
      const labelWidth = Math.max(0, cols - markerWidth);
      const visibleLabel = labelWidth > 0 ? truncateToWidth(caption, labelWidth, "...", true) : "";
      text = `${marker}${visibleLabel}`;
    }
    return wrapRow(text, cols, selected ? this.paint("selected") : undefined);
  }

  private renderConfirmPane(cols: number, rows: number): { lines: string[] } {
    this.peerConsentRendered = false;
    this.peerRepairRendered = false;
    if (this.confirmPurpose === "peer-consent") {
      return this.renderPeerConsentPane(cols, rows);
    }
    if (this.confirmPurpose === "peer-repair") {
      return this.renderPeerRepairPane(cols, rows);
    }
    if (this.confirmPurpose === "peer-remove") {
      return this.renderPeerRemoveConfirmPane(cols, rows);
    }
    if (this.confirmPurpose === "peer-revoke") {
      return this.renderPeerRevokeConfirmPane(cols, rows);
    }
    if (this.confirmPurpose === "saved-delete") {
      return this.renderSavedDeleteConfirmPane(cols, rows);
    }
    if (this.confirmPurpose === "stop-remove") {
      return this.renderStopRemoveConfirmPane(cols, rows);
    }
    if (this.confirmPurpose === "remote-close") {
      return this.renderRemoteCloseConfirmPane(cols, rows);
    }
    const header = " Quit host? ";
    const liveCount = this.rowStore.filter(requiresQuitConfirmation).length;
    const countLines = wrapHintLines(
      [`${liveCount} session(s) starting, alive, or host-owned`],
      cols,
    );
    const hintLines = wrapHintLines(["enter/y = quit host", "esc/n = cancel"], cols);
    if (countLines === undefined || hintLines === undefined || visibleWidth(header) > cols) {
      return this.renderTooSmall(cols, rows);
    }
    if (rows < 1 + countLines.length + hintLines.length) {
      return this.renderTooSmall(cols, rows);
    }
    const lines = [wrapRow(header, cols, this.paint("header"))];
    for (const line of countLines) {
      lines.push(wrapRow(line, cols));
    }
    lines.push(...blankLines(Math.max(0, rows - lines.length - hintLines.length)));
    for (const line of hintLines) {
      lines.push(wrapRow(line, cols));
    }
    return { lines };
  }

  /** Confirmation is enabled only after the entire exact target and warning fit. */
  private renderSavedDeleteConfirmPane(cols: number, rows: number): { lines: string[] } {
    this.invalidateSavedDeleteConfirmationDisplay();
    // One dialog for both targets: the local row, or the frozen REMOTE owner row
    // with the same text, warnings, full-file-path fit, and safety guard, plus one
    // annotation naming the owner host. Exactly one target exists at a time.
    const remoteTarget = this.remoteSavedDeleteTarget;
    const context = this.savedDeleteTarget ?? remoteTarget;
    const header = " Delete saved conversation? ";
    const hints = wrapHintLines([
      `${this.savedKeyHint("tui.select.confirm", "enter")} confirm`,
      `${this.savedKeyHint("tui.select.cancel", "esc")} cancel`,
    ], cols);
    const warnings = wrapHintLines([
      "Only this saved file is removed; the host will not stop any child.",
      "If trash fails, this file is permanently unlinked.",
    ], cols);
    if (!context || hints === undefined || warnings === undefined || visibleWidth(header) > cols) {
      return this.renderTooSmall(cols, rows);
    }

    const file = sanitizeBounded(context.row.file, SAVED_WORKSPACE_MAX_CODEPOINTS);
    const caption = sanitizeBounded(context.row.caption, SAVED_CAPTION_MAX_CODEPOINTS);
    // The exact file path is the deletion identity and must remain complete;
    // the caption is only a short visual aid. Private session ids are omitted.
    if (file !== context.row.file) return this.renderTooSmall(cols, rows);
    const captionPrefix = "Conversation: ";
    const captionWidth = cols - visibleWidth(captionPrefix);
    if (captionWidth < 1) return this.renderTooSmall(cols, rows);
    const visibleCaption = truncateToWidth(caption, captionWidth, "...", true);
    const hostPrefix = "Host: ";
    const hostLabelWidth = cols - visibleWidth(hostPrefix);
    if (remoteTarget !== undefined && hostLabelWidth < 1) return this.renderTooSmall(cols, rows);
    const targetText = [
      `${captionPrefix}${visibleCaption}`,
      ...(remoteTarget === undefined
        ? []
        : [`${hostPrefix}${truncateToWidth(sanitizeBounded(remoteTarget.hostLabel, PEER_LABEL_MAX_CODEPOINTS), hostLabelWidth, "...", true)}`]),
      `Saved file: ${file}`,
    ];
    const targetLines: string[] = [];
    const availableTargetRows = rows - 1 - warnings.length - hints.length;
    if (availableTargetRows < targetText.length) return this.renderTooSmall(cols, rows);
    for (const text of targetText) {
      const wrapped = wrapExactField(text, cols, availableTargetRows - targetLines.length);
      if (wrapped === undefined) return this.renderTooSmall(cols, rows);
      targetLines.push(...wrapped);
    }
    if (1 + targetLines.length + warnings.length + hints.length > rows) return this.renderTooSmall(cols, rows);

    const lines = [wrapRow(header, cols, this.paint("header"))];
    for (const line of targetLines) lines.push(wrapRow(line, cols));
    for (const line of warnings) lines.push(wrapRow(line, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - hints.length)));
    for (const line of hints) lines.push(wrapRow(line, cols));
    this.savedDeleteConfirmationRenderToken = this.nextSavedDeleteConfirmationRenderToken++;
    return { lines };
  }

  /**
   * The explicit stop confirmation: the frozen target's title (or a truthful
   * gone notice), the warning that its active turn, questions, background
   * tasks, and shells will be stopped, and the confirm/cancel hints.
   */
  private renderStopRemoveConfirmPane(cols: number, rows: number): { lines: string[] } {
    const header = " Stop session? ";
    const target = this.stopRemoveTargetId !== undefined
      ? this.findItemEntry(this.stopRemoveTargetId)
      : undefined;
    // The title truncates to the pane so it can never push the warning or
    // hints out of the dialog.
    const targetLines = wrapHintLines(
      [target?.item !== undefined
        ? truncateToWidth(cardTitle(target.item), cols, "...", true)
        : "The session no longer exists"],
      cols,
    );
    const warningLines = wrapHintLines(
      ["Stopping will stop its active turn, questions, background tasks, and shells"],
      cols,
    );
    const hintLines = wrapHintLines(["enter/y = stop", "esc/n = cancel"], cols);
    if (targetLines === undefined || warningLines === undefined || hintLines === undefined
      || visibleWidth(header) > cols) {
      this.stopConfirmDisplayed = false;
      return this.renderTooSmall(cols, rows);
    }
    if (rows < 1 + targetLines.length + warningLines.length + hintLines.length) {
      this.stopConfirmDisplayed = false;
      return this.renderTooSmall(cols, rows);
    }
    const lines = [wrapRow(header, cols, this.paint("header"))];
    for (const line of targetLines) {
      lines.push(wrapRow(line, cols));
    }
    for (const line of warningLines) {
      lines.push(wrapRow(line, cols));
    }
    lines.push(...blankLines(Math.max(0, rows - lines.length - hintLines.length)));
    for (const line of hintLines) {
      lines.push(wrapRow(line, cols));
    }
    this.stopConfirmDisplayed = true;
    return { lines };
  }

  /**
   * The remote Close confirmation: the frozen target's display title and owner
   * host, the two bounded warnings that describe exactly what the owner may do,
   * and the confirm/cancel hints. The dialog is the WHOLE frozen target: nothing
   * here is re-read from a newer projection, so a snapshot, reorder, or
   * navigation can only refuse it.
   *
   * A frame that cannot show every line mints no candidate token at all. An
   * identical target/generation/geometry keeps the token it already had, while
   * a new generation is a new decision even when the drawn bytes match.
   */
  private renderRemoteCloseConfirmPane(cols: number, rows: number): { lines: string[] } {
    const tooSmall = (): { lines: string[] } => {
      this.invalidateRemoteCloseConfirmationDisplay();
      return this.renderTooSmall(cols, rows);
    };
    const target = this.remoteCloseTarget;
    if (target === undefined) return tooSmall();
    const header = " Close remote session? ";
    const hints = wrapHintLines(["enter/y = close", "esc/n = cancel"], cols);
    const warnings = wrapHintLines([
      "Only this session on its owner host is asked to stop; saved conversations are kept.",
      "The owner removes the row only after it observes an actual exit.",
    ], cols);
    if (hints === undefined || warnings === undefined || visibleWidth(header) > cols) return tooSmall();
    const titleLines = wrapHintLines([truncateToWidth(target.title, cols, "...", true)], cols);
    const hostLines = wrapHintLines([`host: ${target.hostLabel}`], cols);
    if (titleLines === undefined || hostLines === undefined) return tooSmall();
    const noticeLines = this.remoteCloseNotice === undefined
      ? []
      : wrapHintLines([`! ${this.remoteCloseNotice}`], cols) ?? [];
    const bodyRows = 1 + titleLines.length + hostLines.length + warnings.length
      + noticeLines.length + hints.length;
    if (bodyRows > rows) return tooSmall();

    const lines: string[] = [wrapRow(header, cols, this.paint("header"))];
    for (const line of titleLines) lines.push(wrapRow(line, cols));
    for (const line of hostLines) lines.push(wrapRow(line, cols));
    for (const line of warnings) lines.push(wrapRow(line, cols));
    for (const line of noticeLines) lines.push(wrapRow(line, cols, this.paint("notice")));
    lines.push(...blankLines(Math.max(0, rows - lines.length - hints.length)));
    const controlRow = lines.length;
    for (const line of hints) lines.push(wrapRow(line, cols, this.paint("hint")));

    const generation = this.remoteCloseGeneration;
    // Identity is the frozen target, the monotonic generation, this pane's
    // geometry, and where the confirm/cancel controls were actually written.
    // The bounded notice is presentation text, not identity.
    const identity = JSON.stringify([
      target.hostId, target.hostRunId, target.rowId, generation,
      cols, rows, controlRow, hints.length,
    ]);
    if (this.remoteCloseDisplay !== undefined && this.remoteCloseDisplay.identity === identity) {
      this.remoteCloseRendered = true;
      return { lines };
    }
    const token = this.remoteCloseTokenSequence++;
    this.remoteCloseDisplay = Object.freeze({
      identity,
      generation,
      token,
      cols,
      rows,
      target,
    });
    this.remoteCloseWrittenToken = undefined;
    this.remoteCloseRendered = true;
    return { lines };
  }
}

/**
 * Word-wraps text with hard line breaks into at most `maxLines` rows of
 * visible width `cols`. A single word wider than the pane is ellipsized.
 * When the content overflows the reserved rows, the last row carries an
 * explicit truncation marker instead of silently dropping text.
 */
/**
 * Column-safe wrapping of one bounded field into at most `maxLines` rows of
 * visible width `cols`. Grapheme clusters (including spaces and wide Unicode)
 * are preserved in order; a token longer than a row is split across rows
 * rather than immediately ellipsized. When the content overflows the reserved
 * rows, the last row carries an explicit truncation marker instead of silently
 * dropping text.
 */
const detailGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Word-wraps each sentence onto its own lines; undefined when a word cannot fit. */
function wrapSentenceLines(sentences: readonly string[], cols: number): string[] | undefined {
  const lines: string[] = [];
  for (const sentence of sentences) {
    const wrapped = wrapHintLines([sentence], cols);
    if (wrapped === undefined) return undefined;
    lines.push(...wrapped);
  }
  return lines;
}

function wrapBoundedField(text: string, cols: number, maxLines: number): string[] {
  const lines: string[] = [];
  let current = "";
  let truncated = false;
  for (const { segment: char } of detailGraphemes.segment(text)) {
    if (lines.length >= maxLines) {
      truncated = true;
      break;
    }
    const candidate = current + char;
    if (visibleWidth(candidate) <= cols) {
      current = candidate;
    } else {
      lines.push(current);
      current = char; // preserve the character (including spaces) on the new row
      if (lines.length >= maxLines) {
        truncated = true;
        break;
      }
    }
  }
  if (current !== "") {
    if (lines.length < maxLines) lines.push(current);
    else truncated = true;
  }
  if (truncated && lines.length > 0) {
    const last = lines[lines.length - 1];
    const base = truncateToWidth(last, Math.max(1, cols - 3), "", true);
    lines[lines.length - 1] = `${base}...`;
  }
  while (lines.length < maxLines) lines.push("");
  return lines.slice(0, maxLines);
}

/** Wrap without clipping: undefined means the complete value cannot be shown. */
function wrapExactField(text: string, cols: number, maxLines: number): string[] | undefined {
  if (cols < 1 || maxLines < 1) return undefined;
  const lines: string[] = [];
  let line = "";
  let width = 0;
  for (const grapheme of detailGraphemes.segment(text)) {
    const graphemeWidth = visibleWidth(grapheme.segment);
    if (graphemeWidth > cols) return undefined;
    if (width + graphemeWidth > cols) {
      lines.push(line);
      if (lines.length >= maxLines) return undefined;
      line = "";
      width = 0;
    }
    line += grapheme.segment;
    width += graphemeWidth;
  }
  lines.push(line);
  return lines.length <= maxLines ? lines : undefined;
}

function renderActivityLines(activity: readonly string[], cols: number): string[] {
  return activity
    .map((line) => sanitizeCellText(line))
    .filter((line) => line.length > 0)
    .slice(0, ACTIVITY_LINES_MAX)
    .map((line) =>
      wrapRow(`    ${sanitizeBounded(line, ACTIVITY_INPUT_MAX_CODEPOINTS)}`, cols),
    );
}

/**
 * The review-settings screens' theme colors onto closed sidebar palette roles
 * (#653). Unknown colors stay unstyled; nothing outside this map is emitted.
 */
const REVIEW_SETTINGS_THEME_ROLES: ReadonlyMap<string, SidebarThemeRole> = new Map<string, SidebarThemeRole>([
  ["accent", "selected"],
  ["muted", "secondary"],
  ["dim", "secondary"],
  ["border", "hint"],
  ["warning", "error"],
  ["error", "error"],
  ["success", "accent"],
]);

/** The pinned default keybindings when Main supplies no native reader. */
const REVIEW_SETTINGS_NOTICE_RANK: Readonly<Record<ReviewSettingsNotice["type"], number>> = { info: 0, warning: 1, error: 2 };

/** The review-settings pane's one notice and how it is drawn. */
interface ReviewSettingsSlot {
  readonly notice: ReviewSettingsNotice;
  /** Never shortened: the rows it needs, or the pane is too small. */
  readonly whole: boolean;
  /** The screen's mandatory disclosure. */
  readonly disclosure: boolean;
}

/**
 * Where a clipped settings notice was drawn (#653): the Settings submenu, or
 * one review-settings open and its exact screen, edit, or between-screens
 * state. A reader opened for one anchor never shows another's notice.
 */
interface SettingsNoticeAnchor {
  readonly owner: "review-settings" | "settings";
  readonly key: string;
}

/** One settings pane frame; `tooSmall` marks the truthful too-small fallback. */
interface SettingsPaneFrame {
  lines: string[];
  cursor?: { column: number; row: number };
  tooSmall?: true;
}

/** The read-only reader's position in the anchor's ONE current notice. */
interface SettingsNoticeReader extends SettingsNoticeAnchor {
  /** The notice the reader last showed; a different current notice starts at its top. */
  notice: ReviewSettingsNotice | undefined;
  offset: number;
}

/**
 * The reader key, in preference order, with the packet a terminal sends for
 * it: the first that no host chord (toggle, return to Main), configured
 * `tui.*` binding of the open, or other action listed at
 * `SidebarController.noticeReaderKey` (including an open field's own clear
 * and external-editor bindings) claims is advertised, so it never shadows a
 * configured action. None is bound by default in the settings
 * screens or the shared field, and the two host chords can never claim all
 * of them; the key is taken only while a clipped notice is advertised.
 */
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

/** Every native `tui.*` action a settings screen or the shared field may bind. */
const SETTINGS_NOTICE_READER_ACTIONS: readonly string[] = Object.keys(TUI_KEYBINDINGS);

/** True when any configured native `tui.*` action of the open matches this packet (a failing matcher claims it). */
function reviewSettingsBindingClaims(manager: SidebarMenuKeybindings["manager"], packet: string): boolean {
  for (const action of SETTINGS_NOTICE_READER_ACTIONS) {
    try {
      if (manager.matches(packet, action)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Columns of notice text a clipped row keeps before its reader cue shares the row. */
const SETTINGS_NOTICE_CUE_MIN_TEXT = 8;

/** Error over warning over info; the newest (last) of the highest type. */
function pickReviewSettingsNotice(notices: readonly ReviewSettingsNotice[]): ReviewSettingsNotice | undefined {
  let picked: ReviewSettingsNotice | undefined;
  for (const notice of notices) {
    if (picked === undefined || REVIEW_SETTINGS_NOTICE_RANK[notice.type] >= REVIEW_SETTINGS_NOTICE_RANK[picked.type]) picked = notice;
  }
  return picked;
}

/** Append within the per-scope bound, dropping the oldest. */
function pushBoundedNotice(notices: ReviewSettingsNotice[], notice: ReviewSettingsNotice): void {
  notices.push(notice);
  if (notices.length > REVIEW_SETTINGS_MAX_NOTICES) notices.splice(0, notices.length - REVIEW_SETTINGS_MAX_NOTICES);
}

function defaultReviewSettingsKeybindings(notice?: string): SidebarMenuKeybindings {
  const manager = getKeybindings() as unknown as SidebarMenuKeybindings["manager"];
  return { manager, run: (operation) => operation(), ...(notice === undefined ? {} : { notice }) };
}

function isReviewSettingsComponent(value: unknown): value is ReviewSettingsComponent {
  return typeof value === "object" && value !== null
    && typeof (value as { render?: unknown }).render === "function"
    && typeof (value as { handleInput?: unknown }).handleInput === "function";
}

/**
 * One rendered settings-screen line with ONLY this renderer's own generated
 * SGR kept (#653): every other terminal sequence and control — including any
 * escape carried inside configuration text — is removed before the line can
 * reach a frame.
 */
function sanitizeReviewSettingsLine(line: string): string {
  let out = "";
  let last = 0;
  for (const match of line.matchAll(REVIEW_SETTINGS_SGR)) {
    const index = match.index ?? 0;
    out += sanitizeCellText(line.slice(last, index));
    if (SIDEBAR_GENERATED_SGR_ALLOWLIST.has(match[1] ?? "")) out += match[0];
    last = index + match[0].length;
  }
  return out + sanitizeCellText(line.slice(last));
}

/**
 * Wraps bounded notice text to the pane width: words first, then a hard break
 * for a single word (an absolute path) wider than the pane. Never truncates.
 */
function wrapNoticeLines(text: string, cols: number): string[] {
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

function fieldRejectionNotice(reason: SessionHostFieldRejection): string {
  switch (reason) {
    case "unsafe-text": return "Unsafe terminal text was rejected";
    case "text-limit": return "Field value exceeds its limit";
    case "paste-limit": return "Pasted text exceeds the field limit";
    case "input-chunk-limit": return "Input chunk exceeds the field limit";
    case "completion-limit": return "Native completion exceeds the field limit";
    case "external-editor-failed": return "External editor did not complete; the field was not changed";
  }
}

function renameFailureNotice(status: string): string {
  switch (status) {
    case "stale-session": return "Native conversation changed; reopen Edit before renaming";
    case "unavailable": return "Native session rename is unavailable";
    case "invalid-name": return "New name is invalid or exceeds 1024 UTF-8 bytes";
    case "setter-failed": return "Pi could not set the new session name";
    case "verification-failed": return "Pi could not verify the native session name";
    case "busy": return "Session name was not changed while Pi is busy";
    case "timeout": return "Session rename timed out; verify the session name before retrying";
    case "disconnected": return "Status connection closed; session name was not confirmed";
    case "invalid-request": return "Session rename request was rejected";
    default: return "Session name could not be changed";
  }
}

/**
 * The listen address/port text the Network pane drafts for one snapshot. A
 * KNOWN settings document with no saved address/port is prefilled with the
 * editable initial suggestion (`*:8088`); an explicit stored value — including
 * a stored port of `0` — is shown exactly as stored and is never defaulted.
 * Unknown, unavailable, or unsafe settings suggest nothing: the drafts stay
 * empty so the pane keeps refusing to enable hosting. This is local display
 * text only; it persists nothing and emits nothing.
 */
function peerListenDraftFromSettings(settings: PeerUiSettings | null): { host: string; port: string } {
  if (settings === null) return { host: "", port: "" };
  // Only a genuinely empty stored value is filled by the suggestion. A stored
  // value that sanitizes away stays empty so nothing is ever substituted for it.
  const host = sanitizeBounded(settings.bindHost, PEER_ADDRESS_MAX_CODEPOINTS);
  return {
    host: settings.bindHost.length === 0 ? PEER_DEFAULT_LISTEN_HOST : host,
    port: settings.bindPort === null || settings.bindPort === undefined
      ? PEER_DEFAULT_LISTEN_PORT
      : String(settings.bindPort),
  };
}

/**
 * Bracketed display form of one endpoint host, so a bound IPv6 address reads
 * `[::]:8088` instead of the ambiguous `:::8088`. Purely presentational: it
 * sanitizes for the terminal and changes no stored, requested, or advertised
 * address, and it adds no new address or discovery data.
 */
function peerBracketHost(host: string): string {
  const safe = sanitizeBounded(host, PEER_ADDRESS_MAX_CODEPOINTS);
  if (safe.length === 0 || !safe.includes(":") || safe.startsWith("[")) return safe;
  return `[${safe}]`;
}

/**
 * Fixed, local data-shape errors for network fields. They never claim network
 * admission: the coordinator revalidates every command; these only refuse
 * obviously unusable text before it is sent.
 */
function peerHostFieldError(value: string, label: string): string | undefined {
  if (value.length === 0) return `${label} is required (no default is chosen for you)`;
  if (/\s/.test(value)) return `${label} cannot contain whitespace`;
  if (sanitizeCellText(value) !== value) return `${label} contains unsafe text`;
  if (countCodePoints(value) > PEER_ADDRESS_MAX_CODEPOINTS) return `${label} is too long`;
  return undefined;
}

function peerPortFieldError(value: string, label: string): string | undefined {
  if (value.length === 0) return `${label} is required (no default port is chosen for you)`;
  if (!/^[0-9]+$/.test(value)) return `${label} must be a whole number`;
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < PEER_PORT_MIN || port > PEER_PORT_MAX) {
    return `${label} must be between ${PEER_PORT_MIN} and ${PEER_PORT_MAX}`;
  }
  return undefined;
}

function peerLabelFieldError(value: string): string | undefined {
  if (value.trim().length === 0) return "A destination name is required";
  if (sanitizeCellText(value) !== value) return "The destination name contains unsafe text";
  if (countCodePoints(value) > PEER_LABEL_MAX_CODEPOINTS) return "The destination name is too long";
  return undefined;
}