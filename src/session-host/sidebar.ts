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
 * `sidebar-saved-picker` owns all of this; the controller only lends it the pane,
 * keyboard fences, and request ids, and keeps its public contract for Main.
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
 * `sidebar-peer-interaction` owns the whole Network interaction: the pane and
 * its menus, drafts, text fields, and confirmations, and the written frames that
 * authorize them. This controller keeps the one canonical snapshot, focus and
 * pane placement, the native text field, and the keyboard fences, and its public
 * contract for Main.
 *
 * `sidebar-roster-interaction` owns the whole left roster: its validated rows,
 * the highlight, collapsed cards, an unfinished move, the scroll window and what
 * was drawn in it, its notice, and the recovery requests its rows started. This
 * controller keeps visibility and focus, the one request counter, every other
 * pane, and the confirmations, and performs the transitions the roster asks for.
 *
 * Stable DTO/API surface for future root-host phases: `SidebarItem`,
 * `SidebarAction`, `SidebarControllerOptions`, `SidebarMainOwnerKey`, and
 * `SidebarController` with the getters/setters documented below. Internal
 * shapes may evolve.
 */

import {
  getKeybindings,
  isKeyRelease,
  isKeyRepeat,
  type AutocompleteProvider,
  type KeyId,
  matchesKey,
  parseKey,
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
  isNativeDisplayName,
  MAX_NATIVE_DISPLAY_NAME_CHARS,
  projectNativeCliNewSessionTargets,
  sessionBackendDisplayLabel,
  type NativeCliBackend,
  type SessionBackend,
} from "./session-backend";
import { filterBySavedSearch } from "./saved-search";
import {
  asHostKeyId,
  assertHostShortcutsDistinct,
  DEFAULT_HOST_SHORTCUTS,
  normalizeHostShortcutBindings,
  normalizeHostShortcutKey,
  type HostShortcutBindings,
} from "./host-shortcuts";
import type { LoggingSettings } from "./application-settings";
import type { TerminalDiagnosticsWarningView } from "./terminal-diagnostics";
import {
  type PeerConsentPresentation,
  type PeerStorageRepairPresentation,
  type PeerUiAction,
  type PeerUiHost,
  type PeerUiSnapshot,
} from "./peer-ui-protocol";
import { isNativeNameSelection } from "./network/peer-rename";
import { LoggingPane, type DisplayedLoggingPane } from "./sidebar-logging-pane";
import { normalizeNativeCliTargets, type SidebarNativeCliTarget } from "./sidebar-dto-fields";
import { peerConsentAlertLines } from "./sidebar-peer-consent-review";
import { PEER_LABEL_MAX_CODEPOINTS } from "./sidebar-peer-form-rules";
import {
  PeerInteraction,
  type PeerPointerMap,
  type PeerScene,
  type PeerTransition,
} from "./sidebar-peer-interaction";
import { copyPeerSnapshot } from "./sidebar-peer-snapshot";
import { ThemePane, type DisplayedThemePane } from "./sidebar-theme-pane";
import {
  blankLines,
  labeledFieldRows,
  matchesShiftTab,
  printableOf,
  sameSettingsPaneRow,
  validHitGeometry,
  wrapHintLines,
  wrapRow,
  type DisplayedSettingsRow,
  type SettingsPaneRow,
} from "./sidebar-pane-support";
import { cardBackgroundText, cardStatusText, cardTitle, remoteSessionStatusFacts } from "./sidebar-roster-card";
import {
  RosterInteraction,
  drawnRosterIdentity,
  type PaneHit,
  type RosterScene,
  type RosterTarget,
  type RosterTransition,
} from "./sidebar-roster-interaction";
import { isRemoteNativeNameTargetCurrent, isRemotePiNameTargetCurrent } from "./sidebar-roster-names";
import { peerHostRosterRunId, requiresQuitConfirmation } from "./sidebar-roster-rows";
import type {
  SidebarFocus,
  SidebarItem,
  SidebarMainOwnerKey,
  SidebarRemoteCloseRow,
  SidebarRemoteEditRow,
  SidebarRemoteNativeEditRow,
  SidebarRosterAction,
  SidebarScrollDirection,
} from "./sidebar-roster-types";
import { ROSTER_MIN_COLS, ROSTER_MIN_ROWS } from "./sidebar-roster-view";
import type { DrawnRoster } from "./sidebar-roster-viewport";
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
import { formatHostResourceRows, wrapHostResourceRow } from "./host-resources-view";
import {
  openQueryInput,
  placeQueryInputCaret,
  queryInputKeyHint,
  renderQueryInputLine,
} from "./sidebar-query-input";
import type { RemoteSavedEntryIntent } from "./sidebar-remote-saved-authority";
import type { SavedDestination } from "./sidebar-saved-host";
import {
  SavedPicker,
  type DisplayedSavedHost,
  type DisplayedSavedQuery,
  type DisplayedSavedRows,
  type SavedPickerTransition,
} from "./sidebar-saved-picker";
import type {
  SidebarRemoteSavedContext,
  SidebarRemoteSavedWindowFacts,
  SidebarSavedAction,
  SidebarSavedPickerAction,
  SidebarSavedPickerHost,
  SidebarSavedPickerPresentation,
  SidebarSavedQueryInput,
  SidebarSavedRow,
} from "./sidebar-saved-types";
import { countCodePoints, sanitizeBounded, sanitizeCellText } from "./sidebar-text";

export type { SidebarNativeCliTarget } from "./sidebar-dto-fields";
export { applicationStatus } from "./sidebar-roster-card";
export {
  REMOTE_EDIT_NOT_DRAWN_NOTICE,
  REMOTE_EDIT_NO_NATIVE_NOTICE,
  REMOTE_EDIT_NO_RUN_NOTICE,
  REMOTE_EDIT_STALE_NOTICE,
  REMOTE_EDIT_TARGET_CHANGED_NOTICE,
  REMOTE_EDIT_UNSUPPORTED_NOTICE,
  REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE,
} from "./sidebar-roster-names";
export { remoteRosterEntryKey } from "./sidebar-roster-rows";
export type {
  SidebarFocus,
  SidebarItem,
  SidebarMainOwnerKey,
  SidebarRemoteCloseRow,
  SidebarRemoteEditRow,
  SidebarRemoteEntry,
  SidebarRemoteNativeEditRow,
  SidebarRemoteRosterRow,
  SidebarScrollDirection,
} from "./sidebar-roster-types";
export {
  REMOTE_SAVED_DELETE_OFF_NOTICE,
  REMOTE_SAVED_DISCONNECTED_NOTICE,
  REMOTE_SAVED_HOST_CHANGED_NOTICE,
  REMOTE_SAVED_NO_RUN_NOTICE,
  REMOTE_SAVED_OTHER_RUN_NOTICE,
  REMOTE_SAVED_UNCERTAIN_NOTICE,
  REMOTE_SAVED_UNSUPPORTED_NOTICE,
  REMOTE_SAVED_UNWRITTEN_NOTICE,
  type SidebarRemoteSavedContext,
  type SidebarRemoteSavedWindowFacts,
  type SidebarSavedPickerAction,
  type SidebarSavedPickerHost,
  type SidebarSavedPickerPresentation,
  type SidebarSavedQueryInput,
  type SidebarSavedRow,
} from "./sidebar-saved-types";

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

/** Actions the sidebar asks the backend to perform. */
export type SidebarAction =
  | SidebarRosterAction
  | { readonly type: "forward"; readonly data: string }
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
   * Saved picker intents. Local and remote are closed, separate families: no
   * remote row or action ever becomes a local one, even when its id, file, or
   * caption equals a local one.
   */
  | SidebarSavedAction;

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
  readonly cols: number;
  readonly rows: number;
  readonly row: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly optionKey: string;
  /** New-form generation that drew the line. */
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

/**
 * One drawn Network opt-in highlight (#788): the token the sidebar minted for
 * the exact selected opt-in row, its complete text, intent, and geometry. Main
 * settles it only after its actual writer reported this frame written; Enter on
 * an opt-in row acts only on that settled token. Capturing authorizes nothing.
 */
export interface SidebarPeerOptInPresentation {
  readonly renderToken: number;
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
  /** The drawn roster row the click hit, as the roster froze it; re-proved on Yes. */
  readonly clicked: RosterTarget;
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

function mouseAuthorizationKey(
  roster: DrawnRoster | undefined,
  saved: DisplayedSavedRows | undefined,
  network: PeerPointerMap,
  formHost: DisplayedFormHostRow | undefined,
  savedHost: DisplayedSavedHost | undefined,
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
    roster: drawnRosterIdentity(roster),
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
    peer: network.rowTargets,
    consent: network.consentTarget,
    // The Host line of the New form or the Saved picker is a written pointer
    // target like every other host-owned row: its drawn row, value span, and
    // option list are part of the authorization identity, so a moved or
    // re-labeled control needs its own written boundary. One render draws at most one.
    formHost: formHost !== undefined
      ? ["new", formHost.cols, formHost.rows, formHost.row, formHost.valueStart, formHost.valueEnd,
        formHost.optionKey, formHost.formGeneration]
      : savedHost !== undefined
        ? ["saved", savedHost.cols, savedHost.rows, savedHost.row, savedHost.valueStart, savedHost.valueEnd,
          savedHost.optionKey, savedHost.pickerId]
        : null,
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
export const REMOTE_EDIT_UNWRITTEN_NOTICE =
  "That rename form is not the displayed form; nothing was sent";
export const REMOTE_EDIT_CHANGED_NOTICE =
  "That remote session changed; reopen Edit before renaming";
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
/** The one Host line of the New form names Local until the operator changes it. */
const NEW_FORM_LOCAL_HOST_LABEL = "Local";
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

const ERROR_TEXT_MAX_CODEPOINTS = 300;
const OWNED_CODEX_RENAME_REFUSED_NOTICE = "Codex rename not sent; reopen Edit from the current row";
const FORM_MIN_COLS = 24;
const FORM_MIN_ROWS = 6;
const PANE_MAX_COLS = 1000;
const PANE_MAX_ROWS = 1000;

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
  /** The left roster: its rows, highlight, window, gestures, notice, and recovery requests. */
  private readonly roster: RosterInteraction;
  /** The Network pane, its forms and confirmations, and what each written frame authorizes (#482). */
  private readonly peer: PeerInteraction;
  private formField?: SessionHostTextField;
  /** The form field's drawn region from the last complete form render (#714). */
  private formTextFieldDisplays: readonly DisplayedFormTextField[] = [];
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
  /** The Saved-conversation picker and its delete confirmation, local and remote (#323). */
  private readonly savedPicker: SavedPicker;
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
  /** Held native action packets remain consumed across cancel, dismiss, or focus changes. */
  private heldActionClaims: Array<(data: string) => boolean> = [];
  private editTarget?: EditFormTarget;
  private workspaceDraft: string;
  private editDraft = "";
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
    | "network"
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
  private nextRequestId = 1;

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
    this.peer = this.createPeerInteraction();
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
    this.savedPicker = this.createSavedPicker();
    this.reviewSettingsHost = options.reviewSettings;
    this.now = options.now ?? (() => Date.now());
    this.roster = this.createRoster(typeof options.getSessionOrder === "function" ? options.getSessionOrder : undefined);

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
    this.roster.refresh();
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
    this.roster.leaveForMain({ drawnOnly: false });
    this._focus = "main";
    this.onInvalidate?.();
    return true;
  }

  /** Currently highlighted roster item id (undefined for non-item rows). */
  get selectedId(): string | undefined {
    return this.roster.highlightedItem?.id;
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
    return this.networkDialogShown() && this.peer.openDialog === "consent";
  }

  /**
   * True while the frozen storage-repair confirmation owns confirm focus. Like
   * the consent getter it is only a placement signal for the wide right-hand
   * confirmation slot; it never authorizes a repair.
   */
  get peerRepairConfirmationActive(): boolean {
    return this.networkDialogShown() && this.peer.openDialog === "repair";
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

  // --- Saved-conversation picker: pure API for Main. ---
  //
  // None of these performs IO, sends anything, or grants authority. Main feeds
  // facts in and receives intents out, and every owner re-checks its own guards
  // on each request.

  /** The Saved picker's current Host choice, as the fresh option list describes it. */
  get savedPickerHost(): SidebarSavedPickerHost {
    return this.savedPicker.chosenHost;
  }

  /** Opaque identity of the currently open Saved picker, when one owns the pane. */
  get savedPickerRequestId(): number | undefined {
    return this.savedPicker.openPickerId;
  }

  /** Current native Input query; never copied into display rows or persisted state. */
  get savedQuery(): string {
    return this.savedPicker.queryText;
  }

  get savedQueryRevisionNumber(): number {
    return this.savedPicker.queryRevision;
  }

  /** Release the picker Input and its bounded UI rows during host shutdown. */
  disposeSavedPicker(): void {
    const confirming = this.confirmPurpose === "saved-delete";
    this.savedPicker.dispose();
    this.confirmPurpose = "quit";
    if (this.formKind === "saved") this.formKind = undefined;
    if (confirming && this._focus === "confirm") this._focus = "sidebar";
  }

  /** Accept one listing only while that exact request still owns the open local picker. */
  completeSavedList(
    requestId: number,
    rows: readonly SidebarSavedRow[],
    issueCount: number,
    pickerId = requestId,
  ): boolean {
    return this.savedPicker.completeListing(requestId, rows, issueCount, pickerId);
  }

  /** Show a bounded listing failure; a stale one is ignored. */
  failSavedList(requestId: number, message: string): void {
    this.savedPicker.failListing(requestId, message);
  }

  /** Replace picker rows only for the exact current private-catalog query revision. */
  completeSavedSearch(pickerId: number, revision: number, rows: readonly SidebarSavedRow[]): boolean {
    return this.savedPicker.completeSearch(pickerId, revision, rows);
  }

  /** Show the opened conversation in Main while its request still owns the picker. */
  completeSavedOpen(requestId: number, id: string): void {
    this.savedPicker.completeOpen(requestId, id);
  }

  /** Show a bounded open refusal while its request still owns the picker. */
  failSavedOpen(requestId: number, message: string): void {
    this.savedPicker.failOpen(requestId, message);
  }

  /** Verify that a deletion preflight came from the exact selected row. */
  isSavedDeletePreparationCurrent(
    requestId: number,
    pickerId: number,
    id: string,
    file: string,
    revision: number,
  ): boolean {
    return this.savedPicker.isDeletePreparationCurrent({ requestId, pickerId, id, file, revision });
  }

  /** Main has rechecked the exact row and live-child guard synchronously. */
  completeSavedDeleteCheck(requestId: number, allowed: boolean, message?: string): boolean {
    return this.savedPicker.completeDeleteCheck(requestId, allowed, message);
  }

  /** Confirmation-phase authority checked again by Main immediately before mutation. */
  isSavedDeleteConfirmationCurrent(
    requestId: number,
    pickerId: number,
    id: string,
    file: string,
    revision: number,
  ): boolean {
    return this.savedPicker.isDeleteConfirmationCurrent({ requestId, pickerId, id, file, revision });
  }

  /** Complete or refuse the one confirmed deletion while preserving the picker draft. */
  completeSavedDelete(requestId: number, message: string, refresh: boolean): boolean {
    return this.savedPicker.completeDelete(requestId, message, refresh);
  }

  /** Opaque token of the last fully rendered Saved-delete warning, local or remote. */
  get savedDeleteConfirmationRenderTokenNumber(): number | undefined {
    return this.savedPicker.deleteRenderToken;
  }

  /** Revoke Saved-delete display authority before any focus, target, or geometry invalidation. */
  invalidateSavedDeleteConfirmationDisplay(): void {
    this.savedPicker.invalidateDeleteDisplay();
  }

  /** Whether a still-current complete warning render is awaiting/has reached writer settlement. */
  isSavedDeleteConfirmationRenderCurrent(token: number): boolean {
    return this.savedPicker.isDeleteRenderCurrent(token);
  }

  /** Grant input authority only after Main's writer settles this exact render token. */
  settleSavedDeleteConfirmationRender(token: number): boolean {
    return this.savedPicker.settleDeleteRender(token);
  }

  /** Facts of the open REMOTE picker, or undefined for a local or closed one. */
  savedRemoteContext(): SidebarRemoteSavedContext | undefined {
    return this.savedPicker.remoteContext();
  }

  /** Accept one owner window for the exact awaited read; a refused reply changes no row. */
  completeRemoteSavedWindow(requestId: number, facts: SidebarRemoteSavedWindowFacts): boolean {
    return this.savedPicker.completeRemoteWindow(requestId, facts);
  }

  /** Show a bounded read failure and stop awaiting that read; nothing is retried. */
  failRemoteSavedRead(requestId: number, message: string): boolean {
    return this.savedPicker.failRemoteRead(requestId, message);
  }

  /** Forget a read Main never sent, so the same range can be requested again. */
  retireUnsentRemoteSavedRead(requestId: number): boolean {
    return this.savedPicker.retireUnsentRead(requestId);
  }

  /** The current complete remote picker frame for Main's writer, if one exists. */
  captureSavedPickerPresentation(): SidebarSavedPickerPresentation | undefined {
    return this.savedPicker.capturePresentation();
  }

  /** Whether this token is still the current complete remote picker frame. */
  isSavedPickerRenderCurrent(renderToken: number): boolean {
    return this.savedPicker.isRenderCurrent(renderToken);
  }

  /** Main's ACTUAL-writer receipt for this exact remote picker frame. */
  settleSavedPickerRender(renderToken: number): boolean {
    return this.savedPicker.settleRender(renderToken);
  }

  /** Forget the drawn remote picker frame (covered, resized, hidden, or replaced). */
  invalidateSavedPickerPresentation(): void {
    this.savedPicker.invalidatePresentation();
  }

  /** Last-instant re-proof of one UNSUBMITTED remote entry intent, including its written receipt. */
  remoteSavedIntentStillCurrent(intent: RemoteSavedEntryIntent): boolean {
    return this.savedPicker.intentStillCurrent(intent);
  }

  /** Re-proof of a QUEUED write Main already admitted; it admits nothing by itself. */
  remoteSavedAdmittedIntentStillOwned(intent: RemoteSavedEntryIntent): boolean {
    return this.savedPicker.admittedIntentStillOwned(intent);
  }

  /** Select the owner's resumed row only while the exact request still owns the picker. */
  completeRemoteSavedResume(requestId: number, facts: { readonly hostRunId: string; readonly rowId: string }): boolean {
    return this.savedPicker.completeRemoteResume(requestId, facts);
  }

  /** Show a bounded Resume refusal/uncertainty only while the request still owns the picker. */
  failRemoteSavedResume(requestId: number, message: string): boolean {
    return this.savedPicker.failRemoteResume(requestId, message);
  }

  /** An allowed prepare only opens the written confirmation; it confirms nothing. */
  completeRemoteSavedDeletePrepare(requestId: number, allowed: boolean, message?: string): boolean {
    return this.savedPicker.completeRemoteDeletePrepare(requestId, allowed, message);
  }

  /** Complete the confirmed remote Delete while its dialog still owns the pane. */
  completeRemoteSavedDelete(requestId: number, message: string, deleted: boolean): boolean {
    return this.savedPicker.completeRemoteDelete(requestId, message, deleted);
  }

  /** Newest live OWNER delete exposure for the chosen destination and exact run. */
  updateRemoteSavedDeleteExposure(hostId: string, hostRunId: string, deleteExposed: boolean | null): boolean {
    return this.savedPicker.reportDeleteExposure(hostId, hostRunId, deleteExposed);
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
    return [...this.roster.items];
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
    this.roster.replaceItems(items);
  }

  /** Main's automatic in-slot replacement: move a vacated highlight, touching no request or focus. */
  followRowReplacement(id: string): void {
    this.roster.followReplacement(id);
  }

  /** Backend-driven selection (e.g. for a spawn the host initiated). */
  select(id: string): void {
    if (typeof id !== "string" || id.length === 0) {
      throw new Error("SidebarController.select expects a nonempty string id");
    }
    this.roster.cancelRecovery();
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
    // An unlisted row (typical for an initial spawn) is highlighted once it arrives.
    this.roster.choose(id);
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
      this.roster.choose(id);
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
    const item = this.roster.highlightedItem;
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
    const remote = this.roster.remote(target.hostId, target.rowId);
    if (remote === undefined || remote.rosterState !== "current") return false;
    if (remote.hostRunId !== target.hostRunId) return false;
    if (!isRemotePiNameTargetCurrent(this.peerHosts, target)) return false;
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
    const remote = this.roster.highlightedRemote;
    if (remote?.hostId !== target.hostId || remote.row.id !== target.rowId
      || !isRemoteNativeNameTargetCurrent(this.peerHosts, target)) return false;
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
    this.roster.forgetDrawn(); // narrow layouts overlay the roster
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.formKind = "edit";
    if (target.kind === "remote" || target.kind === "remote-codex") this.formGeneration += 1;
    this.editTarget = target;
    this.editDraft = "";
    this.formError = undefined;
    this.roster.clearNotice();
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
      this.roster.clearNotice();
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

  /**
   * Complete only the still-current deliberate exited-row intent: the pending
   * request must still match, the old row must still be a confirmed exit with
   * no owned process, and the replacement must be an actual live child
   * (lifecycle alive with a confirmed owned process). Anything else refuses
   * without selecting or changing focus.
   */
  completeRowResume(requestId: number, oldId: string, newId: string): boolean {
    if (!this.roster.completeRowResume(requestId, oldId, newId, this.rosterScene())) return false;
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
    this.roster.noteRowReplacement(id);
  }

  /**
   * Releases a replacement fence when the backend removal did not actually occur.
   * #912: for the one Retry this fence belongs to, withdrawing it returns that
   * request to the ordinary rule (auto-cancel once its row is really gone), so a
   * fence never outlives the replacement Main said it was cancelling.
   */
  clearRowReplacement(id: string): void {
    this.roster.clearRowReplacement(id);
  }

  /**
   * Settle a failed recovery for its own request id only: the bounded notice
   * states the failure, the row keeps its place in the roster, and its Retry
   * affordance (#912) stays offered so the operator can deliberately try again.
   * Nothing is removed and no focus or selection moves.
   */
  failRowResume(requestId: number, message: string): void {
    this.roster.failRowResume(requestId, message, this.rosterScene());
  }

  /**
   * #922: settle one paired host's recovery by its own request id. A reopened row
   * is opened here only while the operator still stands on that request; any later
   * choice, or leaving the roster, retired it, and the row is then just listed.
   */
  settleRemoteRecovery(requestId: number, reopenedRowId: string | undefined, notice?: string): void {
    this.roster.settleRemoteRecovery(requestId, reopenedRowId, notice, this.rosterScene());
  }

  /**
   * Main-owned terminal diagnostics warning (#428). A defined view shows one
   * host-owned roster entry whose explicit activation clears exactly what was
   * displayed; undefined removes it. Never changes focus, the active Main
   * owner, visibility, or a sibling; a highlighted warning that disappears
   * leaves no selection rather than retargeting Enter.
   */
  setTerminalDiagnosticsWarning(view: TerminalDiagnosticsWarningView | undefined): void {
    this.roster.setDiagnostics(view);
  }

  /** Read-only view of the current terminal diagnostics warning (tests/Main). */
  get terminalDiagnosticsWarning(): TerminalDiagnosticsWarningView | undefined {
    return this.roster.diagnostics;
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
      && (!isRemoteNativeNameTargetCurrent(this.peerHosts, edit)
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
    this.savedPicker.destinationsChanged();
    this.peer.observeSettings(next.settings);
    this.peer.observeRequests(this.peerUiSnapshot);
    this.roster.refresh();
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
    this.roster.forgetDrawn();
    this.disposeFormField();
    // A direct open is its own origin: it returns to the roster, never to a
    // Settings menu that some earlier grouped visit left behind. The grouped
    // caller marks its newly opened pane as Settings-origin afterwards.
    this.settingsDisplay = undefined;
    this.settingsPaneReturn = false;
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.savedPicker.releaseOpen();
    this.editTarget = undefined;
    this.formKind = "peer";
    this.formError = undefined;
    this.roster.clearNotice();
    this.peer.open();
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
    return this.peer.captureConsent(this.networkScene());
  }

  /**
   * Whether this token still names the CURRENT complete consent frame: same
   * latched identity, same semantic decision, same geometry, still open and
   * pending. Superseded, dropped, too-small, expired, and retargeted frames
   * are never current.
   */
  isPeerConsentRenderCurrent(token: number): boolean {
    return this.peer.isFrameCurrent("consent", token, this.networkScene());
  }

  /**
   * Trusted Main-only settlement: the actual writer reported this exact frame
   * as written. Until then Approve/Deny stay refused. A repeated settlement of
   * an unchanged, already-written frame is idempotent rather than a revoke.
   */
  settlePeerConsentRender(token: number): boolean {
    return this.peer.settleFrame("consent", token, this.networkScene());
  }

  /**
   * Revokes the candidate frame and any written proof without touching the
   * latched request identity (the coordinator owns its lifecycle). Main calls
   * this when the writer cannot prove the bytes, when a semantically different
   * dialog target rendered identical bytes, and on any layout/target invalidation.
   */
  invalidatePeerConsentDisplay(): void {
    this.peer.revokeFrame("consent");
  }

  /**
   * Captures the exact current complete storage-repair candidate for Main's
   * frame writer, only while Repair (not Cancel) is the drawn choice and the
   * frozen assessment is still the one the coordinator offers. Capturing
   * authorizes nothing by itself.
   */
  capturePeerRepairPresentation(): PeerStorageRepairPresentation | undefined {
    return this.peer.captureRepair(this.networkScene());
  }

  /**
   * Whether this token still names the CURRENT complete repair frame: same
   * frozen assessment, same choice, same geometry and control rows, still open
   * and still offered by the latest snapshot.
   */
  isPeerRepairRenderCurrent(token: number): boolean {
    return this.peer.isFrameCurrent("repair", token, this.networkScene());
  }

  /** Trusted Main-only settlement of an actually written repair frame. */
  settlePeerRepairRender(token: number): boolean {
    return this.peer.settleFrame("repair", token, this.networkScene());
  }

  /**
   * Captures the drawn Network opt-in highlight (#788) for Main's frame writer:
   * only while the highlighted row is one of the three opt-ins, it was drawn
   * complete, and it still carries the same intent the current state would
   * draw. Capturing authorizes nothing by itself.
   */
  capturePeerOptInPresentation(): SidebarPeerOptInPresentation | undefined {
    return this.peer.captureOptIn(this.networkScene());
  }

  /**
   * Whether this token still names the CURRENT drawn opt-in highlight: the pane
   * is open and focused, the drawn highlight is still the selection, and the
   * selected row's drawn intent and complete text match what the current state
   * would draw at the same geometry.
   */
  isPeerOptInRenderCurrent(token: number): boolean {
    return this.peer.isFrameCurrent("opt-in", token, this.networkScene());
  }

  /**
   * Trusted Main-only settlement: the actual writer reported this exact opt-in
   * highlight frame as written (or an unchanged repaint of an already-settled
   * one). Until then Enter on an opt-in row sends nothing.
   */
  settlePeerOptInRender(token: number): boolean {
    return this.peer.settleFrame("opt-in", token, this.networkScene());
  }

  /** Revokes the opt-in candidate and any written keyboard or pointer proof. */
  invalidatePeerOptInDisplay(): void {
    this.peer.revokeFrame("opt-in");
  }

  /** Revokes the repair candidate frame and any written proof. */
  invalidatePeerRepairDisplay(): void {
    this.peer.revokeFrame("repair");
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
    return peerConsentAlertLines(this.peerUiSnapshot?.consents ?? [], cols, rows,
      () => this.now(), (role) => this.paint(role));
  }

  /** Shows a bounded, sanitized error near the pane's footer. */
  showError(message: string): void {
    this.roster.showNotice(message);
  }

  /** Replaces or clears one {@link showError} notice, only while it is still the one shown. */
  updateError(shown: string, next: string | undefined): void {
    this.roster.updateNotice(shown, next);
  }

  /**
   * Capture the immutable draw-derived hit maps for one render. Main retains
   * this token beside the composed frame until the frame writer settles it;
   * later renders replace the controller's current maps without mutating this
   * presentation.
   */
  captureMousePresentation(): SidebarMousePresentation {
    const displayedRoster = this.roster.drawn;
    const saved = this.savedPicker.pointerMap;
    const network = this.peer.pointerMap;
    const displayedFormHost = this.formHostDisplay;
    const displayedFormProvider = this.formProviderDisplay;
    const displayedMode = this.formModeDisplay;
    const displayedSettingsRows = this.settingsDisplay;
    const displayedThemeRows = this.themePane.displayed;
    const displayedFormTextFields = this.formTextFieldDisplays;
    const displayedReviewSettingsScreen = this.reviewSettingsScreenDisplay;
    const displayedFormCreate = this.formCreateDisplay;
    const displayedFormHostPicker = this.formHostPickerDisplay;
    const displayedLogging = this.loggingPane.displayed;
    return Object.freeze({
      authorizationKey: mouseAuthorizationKey(
        displayedRoster,
        saved.rows,
        network,
        displayedFormHost,
        saved.host,
        displayedFormProvider,
        displayedSettingsRows,
        displayedThemeRows,
        displayedMode,
        displayedFormTextFields,
        saved.query,
        displayedReviewSettingsScreen,
        displayedFormCreate,
        displayedFormHostPicker,
        displayedLogging,
      ),
      remoteClose: this.roster.remoteCloseRow(displayedRoster),
      remoteEdit: this.roster.remoteEditRow(displayedRoster),
      remoteNativeEdit: this.roster.remoteNativeEditRow(displayedRoster),
      activateRosterAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.pressRoster(displayedRoster, { column, row, cols, rows }, false),
      scrollRosterAt: (column: number, row: number, cols: number, rows: number, direction: SidebarScrollDirection): boolean =>
        this.roster.scrollAt(displayedRoster, { column, row, cols, rows }, direction, this.rosterScene()),
      // The drawn scrollbar lane (#613). Every callback is bound to the roster
      // THIS render painted, so Main drives them with the presentation whose
      // frame it actually wrote, and a packet can never press a lane that was
      // never on screen. The lane moves only the one viewport the
      // wheel already moves; nothing else in this module changes.
      beginScrollbarAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.roster.grabThumb(displayedRoster, { column, row, cols, rows }, this.rosterScene()),
      jumpScrollbarAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.roster.jumpLane(displayedRoster, { column, row, cols, rows }, this.rosterScene()),
      moveScrollbarAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.roster.dragThumb(displayedRoster, { column, row, cols, rows }, this.rosterScene()),
      endScrollbarAt: (): boolean => this.roster.releaseThumb(),
      activateSavedAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.savedPicker.activateRowAt(saved.rows, column, row, cols, rows),
      activatePeerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.peer.pressRowAt(network.rows, column, row, cols, rows, this.networkScene()),
      activateFormHostAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateFormHostAtFrom(displayedFormHost, column, row, cols, rows)
          || this.savedPicker.activateHostAt(saved.host, column, row, cols, rows),
      activateFormProviderAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateFormProviderAtFrom(displayedFormProvider, column, row, cols, rows),
      activateFormWorkspaceAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateFormWorkspaceAtFrom(displayedMode, column, row, cols, rows),
      // Session-card pointer reorder. Each callback stays bound to the roster
      // maps THIS render drew, so Main drives them with the presentation whose
      // frame it actually wrote and no packet can resolve against a newer order.
      beginSessionPointerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.roster.beginPress(displayedRoster, { column, row, cols, rows }, this.rosterScene()),
      updateSessionPointerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.roster.dragPress(displayedRoster, { column, row, cols, rows }, this.rosterScene()),
      finishSessionPointerAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.finishRosterPress(displayedRoster, { column, row, cols, rows }),
      tickSessionPointerEdge: (): boolean =>
        this.roster.tickPressEdge(displayedRoster, this.rosterScene()),
      // Only one form-slot pane is ever drawn by one render, so the captured
      // maps dispatch to exactly the surface the operator saw (or to neither).
      activateFormRowAt: (column: number, row: number, cols: number, rows: number): boolean =>
        this.activateFormHostPickerAtFrom(displayedFormHostPicker, column, row, cols, rows)
          || this.activateFormCreateAtFrom(displayedFormCreate, column, row, cols, rows)
          || this.activateFormHostAtFrom(displayedFormHost, column, row, cols, rows)
          || this.savedPicker.activateHostAt(saved.host, column, row, cols, rows)
          || this.activateFormProviderAtFrom(displayedFormProvider, column, row, cols, rows)
          || this.activateFormWorkspaceAtFrom(displayedMode, column, row, cols, rows)
          || (saved.rows !== undefined
            ? this.savedPicker.activateRowAt(saved.rows, column, row, cols, rows)
            : this.peer.pressRowAt(network.rows, column, row, cols, rows, this.networkScene()))
          || this.activateSettingsAtFrom(displayedSettingsRows, column, row, cols, rows)
          || this.themePane.activateAt(displayedThemeRows, column, row, cols, rows)
          || this.loggingPane.activateAt(displayedLogging, column, row, cols, rows)
          // A press on the drawn editable text places the native caret (#714)
          // through the same written-frame press route; it activates nothing.
          || displayedFormTextFields.some((field) => this.placeFormFieldCaretFrom(field, column, row, cols, rows))
          || this.savedPicker.placeCaretAt(saved.query, column, row, cols, rows)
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
    if (this.formKind === "peer-field") return this.peer.fieldSlot;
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
   * The remote-close target this sidebar's last complete roster render drew as
   * its highlight. Undefined when that card is not a fully drawn remote row, or
   * when the projection carried no owner run (a Close is never guessed).
   */
  private drawnRemoteCloseTarget(): FrozenRemoteCloseTarget | undefined {
    const drawn = this.roster.remoteCloseRow(this.roster.drawnWithHighlight());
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
    return this.pressRoster(this.roster.drawn, { column, row, cols, rows }, true);
  }

  /**
   * One press on a drawn roster row. The roster proves which row that is; this
   * only decides what an open right-hand pane makes of it.
   */
  private pressRoster(shown: DrawnRoster | undefined, at: PaneHit, latest: boolean): boolean {
    const scene = this.rosterScene();
    const press = this.roster.pressAt(shown, at, scene, latest);
    if (press === undefined) return false;
    if (scene.besidePane) {
      // Same-row semantics belong to the drawn highlight, not a newer backend
      // selection. A stale captured presentation cannot cancel or swallow a click.
      if (press.highlight === "moved") return false;
      // Review settings (#723) decide by the Settings row this pane belongs to,
      // not by the drawn highlight, and confirm before discarding a dirty draft.
      if (this._focus === "form" && this.formKind === "review-settings") {
        return this.leaveReviewSettingsForRosterClick(press.target);
      }
      // Clicking the row that already holds the LEFT highlight while a
      // right-hand UI is open changes nothing at all: the pane, its draft,
      // focus, selection, notices, and any pending operation stay exactly as
      // they were, and no cancellation or activation action is emitted.
      if (press.highlight === "here") return true;
      // A different row first closes that UI through its own existing
      // cancellation route, then performs the clicked row's ordinary action
      // once. Nothing is confirmed, approved, denied, submitted, or deleted by
      // the cancellation itself.
      if (!this.cancelRightHandPaneForRosterClick()) return false;
    }
    return this.roster.activate(press.target);
  }

  /** The release of a held card press: a plain click acts through the ordinary press route. */
  private finishRosterPress(shown: DrawnRoster | undefined, at: PaneHit): boolean {
    const outcome = this.roster.finishPress(shown, at, this.rosterScene());
    return outcome === "click" ? this.pressRoster(shown, at, true) : outcome === "reordered";
  }

  // --- The roster: what its interaction owner borrows, and where it may move focus. ---

  private createRoster(sessionOrder: (() => unknown) | undefined): RosterInteraction {
    return new RosterInteraction({
      emit: (action) => this.emit(action),
      invalidate: () => this.onInvalidate?.(),
      transition: (next) => this.followRoster(next),
      nextRequestId: () => this.nextRequestId++,
      hosts: () => this.peerHosts,
      settingsOffered: () => this.settingsEntryAvailable(),
      rowsAccepted: (rows) => this.refuseVanishedCodexEdit(rows),
      sessionOrder,
      paint: (role) => this.paint(role),
      renderTooSmall: (cols, rows) => this.renderTooSmall(cols, rows),
    });
  }

  /** Visibility, focus, and the pane beside the roster, as one value for one question. */
  private rosterScene(): RosterScene {
    return { visible: this._visible, focus: this._focus, besidePane: this.rightHandPaneIsOpen() };
  }

  private drawRoster(cols: number, rows: number): { lines: string[] } {
    return this.roster.render({
      cols,
      rows,
      focus: this._focus,
      mainOwner: this.activeMainOwner_,
      toggleLabel: this.toggleLabel,
      returnLabel: this.returnToMainLabel,
      alert: (maxRows) => this.peerAlertLines(cols, maxRows),
    });
  }

  /** Move focus or open a pane for the roster, which has already settled its own state. */
  private followRoster(next: RosterTransition): void {
    switch (next.to) {
      case "main":
        this._focus = "main";
        return;
      case "roster":
        if (this._focus === "main") this._focus = "sidebar";
        return;
      case "vacated":
        if (this._focus !== "main") return;
        this._focus = "sidebar";
        if (this._visible) return;
        // A vanished selection must not eat input in an invisible picker:
        // show the pane and emit the visibility action for the reflow.
        this._visible = true;
        this.emit({ type: "visibility", visible: true });
        return;
      case "hidden":
        this.hide();
        return;
      case "quit":
        this.activateQuit();
        return;
      case "saved":
        this.roster.forgetDrawn(); // narrow layouts overlay the roster
        this.savedPicker.open();
        return;
      case "new":
        this.openNewForm();
        return;
      case "settings":
        this.openSettingsMenu();
        return;
      case "stop-confirmation":
        this.openStopRemoveConfirmation(next.id);
        return;
      case "claude-name":
        this.openEditForm({ kind: "claude-read-only", currentName: next.currentName });
        return;
    }
  }

  /** An open Codex name form whose row left the host keeps its text but can no longer submit. */
  private refuseVanishedCodexEdit(rows: readonly SidebarItem[]): void {
    const edit = this.editTarget;
    if (edit?.kind === "owned-codex" && edit.admission !== undefined
      && !rows.some((item) => item.id === edit.id && item.backend === "codex" && item.unavailable !== true)) {
      delete edit.admission;
      edit.outcome = "refused";
    }
  }

  // --- Session-card pointer interaction (press, drag, drop). ---

  /** True while a session-card press/drag is in flight. */
  get sessionPointerActive(): boolean {
    return this.roster.pressed;
  }

  /** True while the keyboard move mode or any unfinished move preview is live. */
  get sessionMoveActive(): boolean {
    return this.roster.moving;
  }

  /**
   * Abandons the in-flight session-card pointer interaction (pane resize, TTY
   * handoff, hide, shutdown). Nothing is committed, activated, or emitted; an
   * unfinished pointer preview is dropped, and the list window returns to the
   * ordinary selection-driven scrolling.
   */
  cancelSessionPointer(): void {
    this.roster.cancelPress();
  }

  // --- #613: the drawn scrollbar lane, driven through the SAME viewport. ---

  /** True while the operator holds one scrollbar thumb this controller began. */
  get scrollbarDragActive(): boolean {
    return this.roster.thumbHeld;
  }

  /**
   * Ends a held scrollbar drag without moving anything: the roster left the
   * screen, was replaced by an overlay or a confirmation, stopped overflowing,
   * or Main abandoned its geometry-bound gesture. No action is emitted, no entry
   * is activated, and the viewport stays where it is. Main keeps fencing the
   * pressed button; that fence is Main's, not this module's.
   */
  cancelScrollbarDrag(): void {
    this.roster.releaseThumb();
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
        this.savedPicker.cancelDelete();
        this.savedPicker.dismiss();
        return true;
      }
      // A cancellation only, never a decision or request.
      if (this.confirmPurpose === "network") return this.peer.dismissSideDialog();
      return false;
    }
    if (this._focus !== "form") return false;
    switch (this.formKind) {
      case "saved":
        this.savedPicker.dismiss();
        return true;
      case "peer":
        this.peer.dismissPane();
        return true;
      case "peer-field":
        // The field editor returns to its Add menu/network pane; the whole
        // containing pane closes after it, so nothing stays open underneath.
        this.closePeerFieldForm();
        this.peer.dismissPane();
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
    return this.savedPicker.activateRowAt(this.savedPicker.pointerMap.rows, column, row, cols, rows);
  }

  /**
   * Activates a fully drawn network-menu row in the currently owned Network
   * pane: the click selects that exact row and performs its ordinary Enter
   * action once, exactly like a Saved-picker click and like the Enter key.
   */
  activatePeerAt(column: number, row: number, cols: number, rows: number): boolean {
    return this.peer.pressRowAt(this.peer.pointerMap.rows, column, row, cols, rows, this.networkScene());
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
    this.peer.beginFrame();
    // The remote-close dialog's written proof is re-established the same way:
    // only a complete render of the exact frozen target can mint/keep its token.
    this.remoteCloseRendered = false;
    if (!this._visible) {
      // A hidden pane draws no form, so nothing of the drawn New form survives it.
      this.invalidateFormPanePresentations();
      this.savedPicker.invalidatePresentation();
      this.savedPicker.invalidateDeleteDisplay();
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
    this.peer.beginFrame();
    this.remoteCloseRendered = false;
    this.savedPicker.invalidateDeleteDisplay();
    // A standalone roster render draws no form pane. The wide layout renders the
    // roster and then the form in one pass, so only a render that is NOT part of
    // a form pass may retire the drawn New form.
    if (this._focus !== "form") {
      this.invalidateFormPanePresentations();
      this.savedPicker.invalidatePresentation();
    }
    return { lines: this.withPaneCanvas(this.drawRoster(cols, rows).lines, cols) };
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
    const wrapped = formatHostResourceRows(view, cols);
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
    this.peer.beginFrame();
    this.remoteCloseRendered = false;
    this.savedPicker.invalidateDeleteDisplay();
    this.savedPicker.beginPaneFrame();
    // Only the network pane owns the displayed peer-row mapping; every other
    // form-slot pane forgets it so a stale map can never authorize an action.
    if (this.formKind !== "peer") this.peer.forgetRows();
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
      this.savedPicker.invalidatePresentation();
    }
    if (cols < FORM_MIN_COLS || rows < FORM_MIN_ROWS) {
      this.savedPicker.invalidatePresentation();
      // An unshowable form-slot frame forgets the drawn network rows and
      // revokes any consent candidate/proof: nothing off-screen may act, and no
      // earlier receipt may be restored by a later render at the old geometry.
      // The Network opt-in candidate and its written receipt (#788) go too, so a
      // pane restored to its old size needs a fresh written highlight.
      this.peer.formSlotUnshowable();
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
    if (this.peerConsentConfirmationActive || this.peerRepairConfirmationActive) {
      // Wide hostConfirmation slot: the security-sensitive consent and
      // storage-repair dialogs are placed in the right-hand pane while confirm
      // focus is unchanged. The roster render stays independent for the
      // left-hand notice/rows. A covering dialog means the New form is not the
      // displayed pane.
      this.invalidateFormPanePresentations();
      return this.renderNetworkDialog(cols, rows);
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
      return this.peer.renderPane(cols, rows, this.peerUiSnapshot) ?? this.renderTooSmall(cols, rows);
    }
    if (this.formKind === "peer-field") {
      this.invalidateFormPanePresentations();
      return this.renderPeerFieldPane(cols, rows);
    }
    if (this.formKind === "saved") {
      this.invalidateFormPanePresentations();
      return this.savedPicker.render(cols, rows);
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
    this.peer.beginFrame();
    this.remoteCloseRendered = false;
    this.savedPicker.invalidateDeleteDisplay();
    this.invalidateFormPanePresentations();
    // The confirmation covers the picker: its drawn frame is not on screen.
    this.savedPicker.invalidatePresentation();
    if (!this.savedDeleteConfirmationActive) return { lines: [] };
    if (cols < ROSTER_MIN_COLS || rows < ROSTER_MIN_ROWS) {
      return { lines: this.withPaneCanvas(this.renderTooSmall(cols, rows).lines, cols) };
    }
    return { lines: this.withPaneCanvas(this.savedPicker.renderDelete(cols, rows).lines, cols) };
  }

  private renderForFocus(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    // In this focused-pane (narrow) path the form/picker/confirmation
    // replaces the roster on screen, even if a wide-layout renderRoster()
    // drew it earlier; standalone renderForm() keeps the wide roster record.
    if (this._focus === "form") {
      this.roster.forgetDrawn();
      return this.renderFormSlot(cols, rows);
    }
    if (this._focus === "confirm") {
      this.roster.forgetDrawn();
      // A confirmation replaces the content pane: the New form is not drawn.
      this.invalidateFormPanePresentations();
      this.savedPicker.invalidatePresentation();
      if (cols < ROSTER_MIN_COLS || rows < ROSTER_MIN_ROWS) {
        this.stopConfirmDisplayed = false;
        this.peer.dialogUnshowable();
        this.savedPicker.invalidateDeleteDisplay();
        // An unshowable confirmation proves nothing: no pending remote close
        // keeps a written receipt or a confirmable token at this geometry.
        this.invalidateRemoteCloseConfirmationDisplay();
        return this.renderTooSmall(cols, rows);
      }
      return this.renderConfirmPane(cols, rows);
    }
    this.savedPicker.invalidateDeleteDisplay();
    // Roster-only focus draws no content pane, so nothing of a drawn New form
    // (or Saved picker frame) can be submitted from it.
    this.invalidateFormPanePresentations();
    this.savedPicker.invalidatePresentation();
    return this.drawRoster(cols, rows);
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
    if (this.consumeHeldActionClaim(data)) return;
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
      // A roster-only return never activates a row and is fenced by the exact
      // complete draw just like the existing Alt+Right action.
      if (!this.roster.leaveForMain({ drawnOnly: true })) return;
      this._focus = "main";
      this.onInvalidate?.();
      return;
    }
    if (this.consumeHeldActionClaim(data)) return;
    this.roster.handleKey(data);
  }

  private openStopRemoveConfirmation(id: string): void {
    this.roster.forgetDrawn(); // the confirmation replaces the roster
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
    const item = this.roster.item(id);
    if (item === undefined) {
      this.roster.showNotice("Session no longer exists");
      return;
    }
    if (item.hasLiveProcess !== true) {
      this.roster.showNotice("Session is no longer live");
      return;
    }
    this.emit({ type: "stop-remove", id, confirmed: true });
  }

  // --- Remote Close: the owner's row, asked over the existing roster lane. ---

  /**
   * Opens the deliberate remote-close confirmation for the frozen target. The
   * generation advances on every open, so a re-opened dialog is a new decision
   * even when every drawn byte matches the previous one.
   */
  private openRemoteCloseConfirmation(target: FrozenRemoteCloseTarget): void {
    this.roster.forgetDrawn(); // the confirmation replaces the roster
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
    this.claimHeldAction(this.heldKeyMatcher(data));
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
    this.roster.cancelRecovery();
    const hasLive = this.roster.items.some(requiresQuitConfirmation);
    if (hasLive) {
      this.roster.forgetDrawn(); // the confirmation replaces the roster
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
    if (this.consumeHeldActionClaim(data)) return;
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
      this.savedPicker.handleInput(data);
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

  // --- Saved-conversation picker (#323): what the picker borrows from the sidebar. ---

  private createSavedPicker(): SavedPicker {
    return new SavedPicker({
      surface: () => this._visible && this._focus === "form" && this.formKind === "saved" ? "picker"
        : this.savedDeleteConfirmationActive ? "delete" : "other",
      ownsPane: () => this.formKind === "saved",
      isOpen: () => this.formKind === "saved" || this.confirmPurpose === "saved-delete",
      destinations: () => this.savedDestinations(),
      nextRequestId: () => this.nextRequestId++,
      pasteInProgress: () => this.formPasteActive || this.formPasteCarry.length > 0,
      routeBracketedPaste: (data) => this.routeBracketedPaste(data),
      dropPasteCarry: () => {
        this.formPasteCarry = "";
      },
      consumeReservedInput: (data, beforeToggle) => this.consumeReservedMenuInput(data, beforeToggle),
      claimHeldAction: (matches) => this.claimHeldAction(matches),
      claimSubmit: (matches) => {
        this.formSubmitClaim = matches;
      },
      claimEscape: () => {
        this.formEscapeClaimed = true;
      },
      transition: (next) => this.followSavedPicker(next),
      emit: (action) => this.emit(action),
      invalidate: () => this.onInvalidate?.(),
      toggleLabel: () => this.toggleLabel,
      paint: (role) => this.paint(role),
      confirmFrame: (header, body, hints, cols, rows) => this.confirmFrameLines(header, body, hints, cols, rows),
      renderTooSmall: (cols, rows) => this.renderTooSmall(cols, rows),
    }, this.createSavedQueryInput);
  }

  /** The hosts of the canonical snapshot; none before any network snapshot. */
  private get peerHosts(): readonly PeerUiHost[] {
    return this.peerUiSnapshot?.hosts ?? [];
  }

  /** The destinations a Saved Host choice may name; undefined before any network snapshot. */
  private savedDestinations(): readonly SavedDestination[] | undefined {
    const snapshot = this.peerUiSnapshot;
    return snapshot === undefined ? undefined : (snapshot.hosts ?? []).map((host) => ({
      id: host.id,
      label: host.label,
      hostRunId: peerHostRosterRunId(host),
      connected: host.state === "connected",
      saved: host.saved,
    }));
  }

  /** Move pane ownership and focus for the picker, which has already settled its own state. */
  private followSavedPicker(next: SavedPickerTransition): void {
    switch (next.to) {
      case "picker":
        this.disposeFormField();
        this.formKind = "saved";
        this.editTarget = undefined;
        this.pendingCreate = undefined;
        this.pendingRename = undefined;
        this.pendingShortcutSave = undefined;
        this.formError = undefined;
        this.roster.clearNotice();
        this._focus = "form";
        return;
      case "delete":
        this.confirmPurpose = "saved-delete";
        this._focus = "confirm";
        return;
      case "list":
        this.confirmPurpose = "quit";
        this._focus = "form";
        return;
      case "roster":
        this.confirmPurpose = "quit";
        this.abandonForm();
        this._focus = "sidebar";
        return;
      case "opened-local":
        this.leaveSavedPickerForMain(() => this.roster.choose(next.id));
        this.emit({ type: "select", id: next.id });
        return;
      case "opened-remote":
        this.leaveSavedPickerForMain();
        this.emit({ type: "select-remote", hostId: next.hostId, hostRunId: next.hostRunId, rowId: next.rowId });
        return;
    }
  }

  private leaveSavedPickerForMain(select?: () => void): void {
    this.confirmPurpose = "quit";
    this.disposeFormField();
    this.formKind = undefined;
    select?.();
    this._focus = "main";
  }

  /** Bounded held-key fence shared by picker and network-consent actions. */
  private claimHeldAction(matches: (data: string) => boolean): void {
    this.heldActionClaims.push(matches);
    if (this.heldActionClaims.length > 8) this.heldActionClaims.splice(0, this.heldActionClaims.length - 8);
  }

  /** Matches every event of the one key that sent `data`, whatever its encoding. */
  private heldKeyMatcher(data: string): (candidate: string) => boolean {
    const key = parseKey(data) as KeyId | undefined;
    if (key !== undefined) return (candidate) => matchesKey(candidate, key);
    const printable = printableOf(data);
    return (candidate) => printable !== undefined && printableOf(candidate) === printable;
  }

  private consumeHeldActionClaim(data: string): boolean {
    let consumed = false;
    for (const matches of [...this.heldActionClaims]) {
      let matched = false;
      try { matched = matches(data); } catch { /* malformed event is not a match */ }
      if (!matched) continue;
      if (isKeyRelease(data)) {
        this.heldActionClaims.splice(this.heldActionClaims.indexOf(matches), 1);
        consumed = true;
      } else if (isKeyRepeat(data)) {
        consumed = true;
      } else {
        this.heldActionClaims.splice(this.heldActionClaims.indexOf(matches), 1);
      }
    }
    return consumed;
  }

  private openNewForm(): void {
    this.roster.forgetDrawn(); // narrow layouts overlay the roster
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
      ...openQueryInput(this.createSavedQueryInput),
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
      || !placeQueryInputCaret(picker.input, shown.source, shown.region, column, row, cols, rows)) return false;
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
    const query = renderQueryInputLine(picker.input, cols, 1);
    const options = this.formHostPickerOptions(picker);
    const index = options.findIndex((option) => newFormHostOptionKey(option) === picker.highlighted);
    const notices = [
      ...(options.length > 0 && index < 0 && picker.highlighted !== "" ? ["The highlighted host is no longer available"] : []),
      ...(picker.notice === undefined ? [] : [sanitizeBounded(picker.notice, ERROR_TEXT_MAX_CODEPOINTS)]),
    ];
    const hint = (action: SidebarSavedPickerAction, fallback: string): string =>
      queryInputKeyHint(picker.input, action, fallback);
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
    this.savedPicker.forgetHostRow();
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
    const selected = this.roster.highlightedRemote;
    return selected?.hostId === target.hostId && selected.hostRunId === target.hostRunId
      && selected.row.id === target.rowId && isRemotePiNameTargetCurrent(this.peerHosts, target);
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
    const selected = this.roster.highlightedRemote;
    return selected?.hostId === target.hostId && selected.hostRunId === target.hostRunId
      && selected.row.id === target.rowId && isRemoteNativeNameTargetCurrent(this.peerHosts, target);
  }

  // --- Settings: ONE grouped entry whose submenus reuse the existing panes. ---

  /** One palette role's complete SGR sequence for the current appearance. */
  private paint(role: SidebarThemeRole): string {
    return `\x1b[${this.palette[role]}m`;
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
    this.roster.clearNotice();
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
          const wrapped = formatHostResourceRows(view, width);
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
    this.roster.forgetDrawn();
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.savedPicker.releaseOpen();
    this.themePane.forgetDisplay();
    this.themePane.clearPending();
    this.editTarget = undefined;
    this.settingsDisplay = undefined;
    this.peer.forgetRows();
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
    this.roster.clearNotice();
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
      const pending = this.peerUiSnapshot.consents.length;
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
    this.roster.forgetDrawn();
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.savedPicker.releaseOpen();
    this.themePane.forgetDisplay();
    this.themePane.clearPending();
    this.editTarget = undefined;
    this.settingsDisplay = undefined;
    this.settingsPaneReturn = false;
    this.formKind = "settings";
    this.formError = undefined;
    this.settingsReturnNotice = undefined;
    this.roster.clearNotice();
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
    if (this.consumeHeldActionClaim(data)) return;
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
  private leaveReviewSettingsForRosterClick(clicked: RosterTarget): boolean {
    if (clicked.entry.kind === "settings") return true;
    const session = this.reviewSettingsSession;
    if (session === undefined || session.closed) return false;
    if (session.leave !== undefined) return true;
    if (session.screen === undefined && session.text === undefined) return false;
    // A paste still streaming into the open screen or field is never split
    // between it and a confirmation. (A carried lone Escape is no paste.)
    if (this.formPasteActive) return false;
    if (!this.reviewSettingsHasUnsavedChanges(session)) {
      this.closeReviewSettingsForRosterLeave();
      return this.roster.activate(clicked);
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
  private openReviewSettingsLeave(session: ReviewSettingsSession, ui: UiContext, clicked: RosterTarget): void {
    const leave: ReviewSettingsLeave = {
      clicked,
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
    if (!current || !this.roster.stillNames(leave.clicked)) {
      this.restoreReviewSettingsLeave(session, leave, "view");
      return;
    }
    this.restoreReviewSettingsLeave(session, leave, "close");
    this.closeReviewSettingsForRosterLeave();
    this.roster.activate(leave.clicked);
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
    this.savedPicker.releaseOpen();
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
    this.roster.forgetDrawn();
    this.disposeFormField();
    this.pendingCreate = undefined;
    this.pendingRename = undefined;
    this.pendingShortcutSave = undefined;
    this.formKind = "shortcuts";
    this.editTarget = undefined;
    this.shortcutPane.load(this.configuredShortcuts);
    this.formError = undefined;
    this.roster.clearNotice();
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
    this.roster.forgetDrawn();
    this.disposeFormField();
    this.formKind = "logging";
    this.formError = undefined;
    this.roster.clearNotice();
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
    return this.consumeHeldActionClaim(data);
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
        else if (this.formKind === "peer-field") this.peer.submitField(submission.value);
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
    const selected = this.roster.highlightedRemote;
    if (selected?.hostId !== target.hostId || selected.hostRunId !== target.hostRunId
      || selected.row.id !== target.rowId || !isRemotePiNameTargetCurrent(this.peerHosts, target)) {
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
    const selected = this.roster.highlightedRemote;
    if (target.retired || selected?.hostId !== target.hostId || selected.hostRunId !== target.hostRunId
      || selected.row.id !== target.rowId || !isRemoteNativeNameTargetCurrent(this.peerHosts, target)) {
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
    this.peer.abandonField();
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
    if ((this.confirmPurpose === "network"
      || this.confirmPurpose === "remote-close"
      // A REMOTE Saved delete confirmation is equally opaque to pasted bodies:
      // a pasted Enter/y/Escape can never confirm or cancel it. The local
      // Saved-delete dialog keeps its existing input semantics unchanged.
      || (this.confirmPurpose === "saved-delete" && this.savedPicker.remoteDeleteOpen))
      && this.routeBracketedPaste(data)) return;
    // Fence the held Escape that canceled only a host-owned form across focus
    // domains until its release or a fresh Escape press.
    if (this.consumeFormEscapeClaim(data)) return;
    if (this.consumeClaimedReturnChord(data)) return;
    // The reserved toggle takes precedence over the separate return chord.
    if (this.handleReservedToggle(data, () => {
      if (this.confirmPurpose === "saved-delete") this.savedPicker.dismiss();
    })) {
      return;
    }
    const returnEvent = hostKeyEventType(data, this.returnToMainKey);
    if (returnEvent !== undefined) {
      if (returnEvent === "press") this.claimReturnToMainChord();
      return;
    }
    if (this.consumeHeldActionClaim(data)) return;
    if (isKeyRelease(data)) {
      return;
    }
    if (this.confirmPurpose === "saved-delete") {
      this.savedPicker.handleDeleteInput(data);
      return;
    }
    if (this.confirmPurpose === "network") {
      this.peer.handleDialogInput(data, this.networkScene());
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
    if (this.consumeHeldActionClaim(data)) return;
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

  // --- Network (#482): what its interaction owner borrows, and where it may move focus. ---

  private createPeerInteraction(): PeerInteraction {
    return new PeerInteraction({
      now: () => this.now(),
      emit: (action) => this.emit(action),
      invalidate: () => this.onInvalidate?.(),
      transition: (next) => this.followNetwork(next),
      claimHeldAction: (data) => this.claimHeldAction(this.heldKeyMatcher(data)),
      claimEscape: () => {
        this.formEscapeClaimed = true;
      },
      toggleLabel: () => this.toggleLabel,
      paint: (role) => this.paint(role),
      remoteStatus: (row, backendReported) => {
        const facts = remoteSessionStatusFacts(row, backendReported);
        return `${cardStatusText(facts)} | ${cardBackgroundText(facts)}`;
      },
    });
  }

  /** A Network confirmation is visible and holds confirm focus. */
  private networkDialogShown(): boolean {
    return this._visible && this._focus === "confirm" && this.confirmPurpose === "network";
  }

  /** The canonical snapshot and the Network surface on screen, as one value for one question. */
  private networkScene(): PeerScene {
    return {
      snapshot: this.peerUiSnapshot,
      surface: this.networkDialogShown() ? "dialog"
        : this._visible && this._focus === "form" && this.formKind === "peer" ? "pane" : "none",
    };
  }

  /** Move pane ownership and focus for Network, which has already settled its own state. */
  private followNetwork(next: PeerTransition): void {
    switch (next.to) {
      case "field":
        this.disposeFormField();
        this.pendingCreate = undefined;
        this.pendingRename = undefined;
        this.pendingShortcutSave = undefined;
        this.formKind = "peer-field";
        this.formError = undefined;
        this._focus = "form";
        this.createFormField(next.text);
        return;
      case "field-again":
        // The field keeps its own text under the fixed local data-shape message.
        this.formError = next.error;
        this.createFormField(next.text);
        return;
      case "field-done":
        this.closePeerFieldForm();
        return;
      case "dialog":
        this.roster.forgetDrawn(); // the confirmation replaces the pane
        this.disposeFormField();
        this.pendingCreate = undefined;
        this.pendingRename = undefined;
        this.pendingShortcutSave = undefined;
        this.savedPicker.releaseOpen();
        this.formKind = undefined;
        this.confirmPurpose = "network";
        this._focus = "confirm";
        break;
      case "pane":
        this.confirmPurpose = "quit";
        this.formKind = "peer";
        this._focus = "form";
        break;
      case "roster":
        this.confirmPurpose = "quit";
        this._focus = "sidebar";
        break;
      case "origin":
        this.disposeFormField();
        this.formKind = undefined;
        if (this.settingsPaneReturn) {
          // Entered from the grouped Settings menu, so Back returns THROUGH that
          // menu. A directly opened Network pane (a programmatic seam) keeps its
          // existing straight-to-roster behavior.
          this.returnToSettingsMenu();
          return;
        }
        this._focus = "sidebar";
        break;
      case "closed":
        if (this.confirmPurpose === "network") this.confirmPurpose = "quit";
        this.disposeFormField();
        this.formKind = undefined;
        this._focus = "sidebar";
        break;
    }
    this.onInvalidate?.();
  }

  private handlePeerPaneInput(data: string): void {
    // There is no text target in this pane: pasted bodies are opaque.
    if (this.routeBracketedPaste(data)) return;
    if (this.consumeReservedMenuInput(data, () => {
      this.disposeFormField();
      this.formKind = undefined;
      this.peer.close();
    })) return;
    this.peer.handlePaneInput(data, this.networkScene());
  }

  /** A field editor only ever opens from the pane, so it always closes back to it. */
  private closePeerFieldForm(): void {
    this.abandonForm();
    this.formKind = "peer";
    this._focus = "form";
    this.onInvalidate?.();
  }

  private renderNetworkDialog(cols: number, rows: number): { lines: string[] } {
    return this.peer.renderDialog(cols, rows, this.peerUiSnapshot) ?? this.renderTooSmall(cols, rows);
  }

  private renderPeerFieldPane(
    cols: number,
    rows: number,
  ): { lines: string[]; cursor?: { column: number; row: number } } {
    const field = this.formField;
    const pane = field === undefined ? undefined : this.peer.renderField({
      field,
      error: this.formError,
      submitHint: this.formHints.submit,
      cancelHint: this.formHints.cancel,
    }, cols, rows);
    if (field === undefined || pane === undefined) return this.renderTooSmall(cols, rows);
    const { drawn } = pane;
    this.captureFormTextFieldDisplay(
      field, drawn.frame, drawn.prefix, drawn.prefixWidth, drawn.top, drawn.rows, cols, rows,
    );
    return { lines: pane.lines, cursor: pane.cursor };
  }

  /**
   * A confirmation frame: painted header, plain body, blank padding, and hints
   * on the bottom rows. Callers check beforehand that every line fits.
   */
  private confirmFrameLines(
    header: string,
    body: readonly string[],
    hints: readonly string[],
    cols: number,
    rows: number,
  ): string[] {
    const lines = [wrapRow(header, cols, this.paint("header"))];
    for (const line of body) lines.push(wrapRow(line, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - hints.length)));
    for (const line of hints) lines.push(wrapRow(line, cols));
    return lines;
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
    this.roster.forgetDrawn();
    // A hidden pane cannot hold an open stop confirmation or remote close.
    this.confirmPurpose = "quit";
    this.stopRemoveTargetId = undefined;
    this.stopConfirmDisplayed = false;
    this.remoteCloseTarget = undefined;
    this.remoteCloseNotice = undefined;
    this.invalidateRemoteCloseConfirmationDisplay();
    // A hidden pane also holds no consent dialog, network confirmation, field
    // menu, address edit, or drawn peer-row map: none of them may authorize
    // anything off-screen, and reopening Network shows the network rows.
    this.peer.release();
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
   *   cancellation fence (abandonForm, or the Saved picker's dismissal) before this.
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

  // --- Rendering. ---

  private renderTooSmall(cols: number, rows: number): { lines: string[]; tooSmall: true } {
    const message = cols >= 26 ? ` pane ${cols}x${rows} too small ` : "too small";
    const lines = [wrapRow(message, cols, "\x1b[1;7m")];
    for (let row = 1; row < rows; row += 1) {
      lines.push("");
    }
    return { lines, tooSmall: true };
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
    this.savedPicker.forgetHostRow();
    if (spacing) lines.push("");
    if (newForm) {
      this.formHostDisplay = drawChoice("Host", this.currentNewFormHostLabel(),
        this.formHostFocused, this.newFormHostOptionsKey());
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

  private renderConfirmPane(cols: number, rows: number): { lines: string[] } {
    if (this.confirmPurpose === "network") {
      return this.renderNetworkDialog(cols, rows);
    }
    if (this.confirmPurpose === "saved-delete") {
      return this.savedPicker.renderDelete(cols, rows);
    }
    if (this.confirmPurpose === "stop-remove") {
      return this.renderStopRemoveConfirmPane(cols, rows);
    }
    if (this.confirmPurpose === "remote-close") {
      return this.renderRemoteCloseConfirmPane(cols, rows);
    }
    const header = " Quit host? ";
    const liveCount = this.roster.items.filter(requiresQuitConfirmation).length;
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
    return { lines: this.confirmFrameLines(header, countLines, hintLines, cols, rows) };
  }

  /**
   * The explicit stop confirmation: the frozen target's title (or a truthful
   * gone notice), the warning that its active turn, questions, background
   * tasks, and shells will be stopped, and the confirm/cancel hints.
   */
  private renderStopRemoveConfirmPane(cols: number, rows: number): { lines: string[] } {
    const header = " Stop session? ";
    const target = this.stopRemoveTargetId !== undefined
      ? this.roster.item(this.stopRemoveTargetId)
      : undefined;
    // The title truncates to the pane so it can never push the warning or
    // hints out of the dialog.
    const targetLines = wrapHintLines(
      [target !== undefined
        ? truncateToWidth(cardTitle(target), cols, "...", true)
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
    const lines = this.confirmFrameLines(header, [...targetLines, ...warningLines], hintLines, cols, rows);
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
