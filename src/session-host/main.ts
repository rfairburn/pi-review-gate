import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { HostApplicationLog } from "./application-log";
import { logApplicationEvent, type ApplicationEvent } from "./application-events";
import { DEFAULT_LOGGING, loggingOverrides, readLoggingSettings, type LoggingSettings } from "./application-settings";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Writable } from "node:stream";
import { ProcessTerminal } from "pi-session-host-tui";
import { CLONE_BRANCH_MAX_BYTES, CLONE_URL_MAX_BYTES, cloneFailureNotice, isWorkspaceClone, parseWorkspaceCreation, type WorkspaceClone } from "./workspace-creation";

import {
  assertStatusRegistrationOptions,
  createStatusBroker,
  type NativeHookStatusBroker,
  type NativeReviewStatusBroker,
  type SessionHostsRequestContext,
  type StatusBroker,
  type StatusRegistrationOptions,
} from "./broker";
import { composeHostFrame, computeHostLayout, type HostFocus, type HostLayout, type HostPaneRect, type RenderedSidebar } from "./compositor";
import { chooseExitedRestart } from "./exited-restart";
import {
  createFeatureFrameOwner,
  type FormGeometry,
  type RemoteCloseTarget,
  type RemoteDeleteTarget,
} from "./feature-frame-owner";
import {
  createSessionHostFrameWriter,
  type SessionHostFrameDisposition,
  type SessionHostFrameWriter,
} from "./frame-writer";
import { createSessionHostTextField, resolveSessionHostFieldBindings } from "./field-editor";
import { createNativeSavedQueryInput, loadNativeFieldKeybindings, runNativeExternalEditor, withNativeFieldKeybindings } from "./form-support";
import { openLocalReviewSettings, openLocalReviewSettingsForTarget, type LocalReviewSettingsDependencies, type LocalReviewSettingsInput } from "./review-settings";
import { createOwnerReviewSettingsHandler } from "./remote-review-settings-owner";
import { openRemoteReviewSettings } from "./remote-review-settings-viewer";
import { runTargetedReviewSettings, type ReviewSettingsRemoteTarget, type SidebarReviewSettingsHost } from "./review-settings-ui";
import { normalizeNativeSourceInput, parseMouseInput, translateInput, KeyboardCapabilityObserver, type ParsedMouseInput } from "./input";
import {
  samePaneGeometry,
  sameRemoteCloseRow,
  sameRemoteEditRow,
  sameRemoteNativeEditRow,
  type MouseFramePresentation,
  type RemoteDrawnContent,
} from "./mouse-presentation";
import { createOuterPointer } from "./outer-pointer";
import {
  InstanceManager,
  type CreateInstanceOptions,
  type InstanceManagerOptions,
  type InstanceStatusRegistration,
  type InstanceStatusUpdate,
  type NativeCliLaunch,
  type NativeInstanceView,
  type ShutdownResult,
  type StatusRegistrar,
} from "./instances";
import type { NativeCodexNameEdit, NativeCodexNameEditResult, SessionGeometry } from "./instances";
import { resolveNativePi, RUNTIME_ROLE_ENV, EXECUTOR_TOOL_CATALOG_ENV, snapshotNativeEnvironment, supportsSessionHostKittyGraphics } from "./launch";
import { createInterface } from "node:readline";
import { configResolutionForEnv, NativeAgentRegistry, nativePiAgentDir, type ProfilePreparer } from "./profiles";
import { preflightHostStorage } from "./network/peer-storage-remediation";
import { SessionPeerDirectory, type SessionPeerNetwork } from "./session-peer-directory";
import { parseHostObservation, type HostObservation } from "./host-observation";
import { createHostObservationSource } from "./host-observation-source";
import { createPeerCoordinator, machineLabel, PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS, type PeerCoordinatorOptions, type PeerCoordinatorWithRemoteReviewSettingsExchange } from "./network/peer-coordinator";
import type {
  PeerContentController,
  PeerContentObservation,
  PeerCoordinatorWithContent,
  PeerNativeCopyReceipt,
  PeerNativeInputRequest,
  PeerNativeInputTarget,
  PeerSelectedContent,
  PeerViewerNativeInputPolicy,
} from "./network/peer-content";
import type { NativeInputSendResult } from "./network/session-content-client";
import {
  NATIVE_COPY_MAX_ENCODED_CHARS,
  NATIVE_TEXT_PASTE_MAX_BYTES,
  isNativeIoNativeCliCopyEvent,
  isNativeIoNativeCliSource,
  nativeIoSourceEquals,
  type NativeIoInputKind,
  type NativeIoInputSource,
} from "./network/session-content-protocol";
import type {
  OwnerCloseFacts,
  OwnerCloseRequest,
  PeerCloseController,
  PeerCloseResult,
  PeerCoordinatorWithClose,
} from "./network/peer-close";
import type {
  OwnerRecoverFacts, OwnerRecoverRequest, PeerRecoverController, PeerRecoverResult,
} from "./network/peer-recover";
import {
  findRemoteNativeCliTarget,
  isOwnerCreateFacts,
  type OwnerCreateFacts,
  type OwnerCreateRequest,
  type OwnerNativeCreateRequest,
  type OwnerSessionSpawnRequest,
  type PeerCoordinatorWithCreate,
  type PeerCreateController,
  type PeerCreateResult,
  type RemoteNativeCliTarget,
} from "./network/peer-create";
import {
  isOwnerCodexRenameFacts,
  isOwnerCodexRenameRequest,
  isOwnerCodexRenameRowStillCurrent,
  isOwnerRenameFacts,
  type OwnerCodexRenameFacts,
  type OwnerCodexRenameRequest,
  type OwnerRenameFacts,
  type OwnerRenameRequest,
  type PeerCoordinatorWithRename,
  type PeerCodexRenameResult,
  type PeerRenameResult,
} from "./network/peer-rename";
import { createNativeSavedCatalogView, type NativeSavedCatalogReadOptions } from "./network/native-saved-provider";
import type {
  PeerCoordinatorWithSaved,
  PeerSavedController,
} from "./network/peer-saved";
import type {
  PeerCoordinator,
  PeerSavedUiDeleteIntent,
  PeerSavedUiDeletePrepareIntent,
  PeerSavedUiResumeIntent,
  PeerUiCommand,
  PeerUiHost,
  PeerUiSnapshot,
} from "./peer-ui-protocol";
import {
  isValidNativeSessionId,
  type SessionHostsEntry,
  type SessionHostsSnapshot,
  type SessionSpawnInput,
  type SessionSpawnOutcome,
} from "./protocol";
import {
  readRemoteInputModes,
  readRemoteNativeIoSource,
  sameTerminalInputModes,
  type CanonicalSessionGeometry,
  type WrittenRemoteNativeInput,
} from "./remote-native-input";
import {
  createLocalOwningHostService,
  isDuplicateOwnedLaunchFailure,
  savedDeletionOwnedSessions,
  validateOwnedSavedSessionDeletion,
  type OwningHostInventoryRow,
  type OwningHostInventorySnapshot,
  type OwningHostManager,
  type OwningHostService,
  type OwningHostServiceDependencies,
  type RosterRowRecovery,
  type StartedNewSessionOutcome,
} from "./owning-host-service";
import {
  assertHostShortcutsDistinct,
  DEFAULT_HOST_SHORTCUTS,
  normalizeHostShortcutBindings,
  normalizeHostShortcutKey,
  type HostShortcutBindings,
} from "./host-shortcuts";
import {
  readHostShortcutConfig,
  writeHostLoggingConfig,
  writeHostShortcutConfig,
  type HostShortcutConfigReadResult,
} from "./host-shortcuts-store";
import {
  readAppearanceConfig,
  writeAppearanceConfig,
  type AppearanceConfigReadResult,
} from "./appearance-store";
import {
  DEFAULT_SIDEBAR_APPEARANCE,
  type SidebarAppearance,
} from "./sidebar-theme";
import {
  ROSTER_STORE_VERSION,
  fitRosterToLimits,
  isLocalRosterEntry,
  isValidRosterName,
  isValidRosterRemoteHostId,
  isValidRosterRemoteOwnerId,
  isValidRosterWorkspace,
  openHostState as openProductionHostState,
  sessionHostStateDir,
  type HostStateHandle,
  type HostStateOpenResult,
  type RosterOmissions,
  type StoredRoster,
  type StoredRosterEntry,
} from "./roster-store";
import { pruneNativeManagedAssociations } from "./native-managed-association-store";
import { isRoutedPeerHostId } from "./peer-destination-id";
import {
  PresentationRoster,
  type PresentationIdentity,
  type RemotePresentationIdentity,
} from "./presentation-roster";
import {
  isSavedSessionCatalog,
  listSavedSessions,
  searchSavedSessions,
  type ListSavedSessionsOptions,
  createSavedCatalogFreshnessScope,
  type SavedCatalogFreshnessScope,
  type SavedSessionCatalog,
  type SavedSessionRow,
  type SavedSessionDeletionRefusalReason,
  type SavedSessionRefusalReason,
} from "./saved-sessions";
import { deleteSavedSessionFile, type SavedSessionDeletionResult } from "./saved-deletion";
import {
  applicationStatus,
  SidebarController,
  createPlainOwnerWorkspaceField,
  CREATE_ON_PEER_OTHER_RUN_NOTICE,
  CREATE_ON_PEER_UNCERTAIN_NOTICE,
  CREATE_ON_PEER_UNWRITTEN_NOTICE,
  CREATE_MISSING_WORKSPACE_NOTICE,
  REMOTE_EDIT_NOT_DRAWN_NOTICE,
  REMOTE_EDIT_TARGET_CHANGED_NOTICE,
  REMOTE_EDIT_UNSUPPORTED_NOTICE,
  REMOTE_EDIT_UNWRITTEN_NOTICE,
  REMOTE_NATIVE_NAME_NOT_DRAWN_NOTICE,
  REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE,
  type SidebarAction,
  type SidebarHostResourcesTarget,
  type SidebarFieldFactoryOptions,
  type SidebarItem,
  type SidebarMainOwnerKey,
  type SidebarNativeCliTarget,
  type SidebarNativeRefreshResult,
  type SidebarRemoteCloseRow,
  type SidebarSavedRow,
} from "./sidebar";
import {
  createRemoteSavedOperations,
  type RemoteSavedAdmission,
  type RemoteSavedEntryIntent,
  type RemoteSavedOperationsSidebar,
} from "./remote-saved-operations";
import {
  REMOTE_CLOSE_BUSY_MESSAGE,
  REMOTE_CLOSE_UNSUPPORTED_MESSAGE,
  RemoteCloseTracker,
  type RemoteCloseAttempt,
} from "./remote-close-tracker";
import type { TerminalFrame, TerminalInputModes, TerminalMouseReportingRequest } from "./terminal-surface";
import type { NativeClipboardEvent } from "./native-clipboard";
import type { NativeCliClipboardEvent } from "./instances";
import {
  CLAUDE_RESTORE_WAIT_DEADLINE_MS, CLAUDE_RESTORE_WAIT_INTERVAL_MS, createNativeCliLauncher, listNativeCliNewSessionTargets,
} from "./native-cli-launch";
import { createNativeStatusObserverFactory } from "./native-observer-factory";
import { createNativeReviewLaneOwner, type HostNativeReviewLaneOwner } from "./native-review-lane-owner";
import {
  createNativeManagedHostLane,
  NATIVE_MANAGED_HOST_LANE_SUPPORTED_PLATFORMS,
  type NativeManagedHostLane,
} from "./native-managed-host-lane";
import { nativeCallbackDeliveryStateOf } from "./native-callback-delivery-health";
import { loadReviewSettingsChoices, loadValidatedPiSdkModule } from "./review-settings-catalog";
import { CLAUDE_INBOX_PROVABLE_PLATFORMS } from "./native-claude-inbox-delivery";
import { WINDOWS_CLAUDE_CALLBACK_PLATFORM } from "./native-windows-claude-host-composition";
import { CODEX_CALLBACK_SUPPORTED_PLATFORMS } from "./native-codex-version-probe";
import {
  isNativeManagedHandoffFailureReason,
  isNativeManagedHandoffStage,
  type NativeManagedOwnerCustodyDrainResult,
} from "./native-managed-owner-custody";
import { createRelayedOwnedCodexBackendFactory } from "./native-codex-owned-composite";
import { createOwnedCodexBackendLauncher } from "./native-codex-owned-launch";
import { isNativeConversationId } from "./native-conversation";
import {
  NATIVE_CLI_DEFAULT_TARGET_IDS,
  SESSION_BACKENDS,
  isNativeCliBackend,
  isNativeCliNewSessionTarget,
  isNativeCliTargetId,
  nativeCliRestoreTargetId,
  projectNativeCliNewSessionTargets,
  sessionBackendDisplayLabel,
  type NativeCliBackend,
  type SessionBackend,
} from "./session-backend";
import { loadConfig, type ReviewGateConfig } from "../config";
import { createDestinationHostKeyOccupancy } from "../host-keybindings";
import { REPLACE_ATTEMPTS, REPLACE_RETRY_MS, isRefusedReplace } from "../replace-file";
import { managedConfigOverrideWarning, resolveManagedConfigOverride, type ManagedConfigOverrideRelativeResolution } from "./startup-config-override";
import {
  HostClipboardDiagnosticCollector,
  nativeCallbackDiagnosticRecord,
  nativeCountWithdrawalRecord,
  TerminalDiagnosticsWarning,
  terminalDiagnosticsHeaderNotice,
  type TerminalDiagnosticEvent,
} from "./terminal-diagnostics";
import {
  TerminalDiagnosticsLog,
  collectTerminalDiagnosticsIdentity,
  type TerminalDiagnosticsLogLike,
  type TerminalDiagnosticsLogOptions,
} from "./terminal-diagnostics-log";

const STARTUP_OPTIONS_HELPER = join("scripts", "session-host-startup-options.cjs");
/**
 * This host's internal owned-Codex route (issue #277 owned status slice).
 *
 * It is a build-time property of THIS host process, never a setting, a CLI flag, a
 * per-request field, or anything a peer, a wire frame, or a provider can claim. The
 * three places that read it are the same host's own: the interactive launcher is
 * constructed in owned mode, the manager is given the composite backend factory that
 * fronts each owned backend with the private TUI relay, and the observer factory may
 * upgrade a run to the read-only RPC lane only when that run's own owned-backend
 * capability actually arrives. Every other launch — Pi, Claude, a named provider
 * profile this host refuses to route, and any descriptor without an owned plan —
 * keeps exactly the behavior it had before this constant existed.
 */
const OWNED_NATIVE_CODEX_BACKEND = true;
/**
 * #682: platforms whose managed owned Codex runs may prove their callback version
 * only through the owned backend's verified handshake (no bounded `--version`
 * runner exists there): macOS and Windows. Separate from, and never merged into,
 * the Linux probe allowlist {@linkcode CODEX_CALLBACK_SUPPORTED_PLATFORMS}.
 */
const CODEX_CALLBACK_HANDSHAKE_PLATFORMS: readonly NodeJS.Platform[] = Object.freeze(["darwin", "win32"]);
const GENERIC_FAILURE_MESSAGE = "Session host could not complete startup or cleanup.";
const GENERIC_CREATE_FAILURE = "Session could not be started. Check the workspace, then try again.";
const ROW_RESUME_FAILURE = "This session could not be restarted; the previous row was kept.";
const ROW_RESUME_DUPLICATE = "This conversation is already restarting";
const SAVED_UNAVAILABLE = "Saved conversations are unavailable in this host";
const REMOVE_REFUSED_MESSAGE = "Session not removed; it may be live, unconfirmed, or no longer available.";
const REMOVE_FAILURE_MESSAGE = "Session was not removed; its state could not be confirmed.";
/** The existing notice for a stop this host will not perform without a deliberate confirmation. */
const ROW_STOP_CONFIRMATION_MESSAGE = "Activity changed or is unknown. Press d again to confirm stopping this session.";
const ROSTER_UNAVAILABLE_MESSAGE = "That remembered conversation is unavailable; remove it or open a saved conversation";
const LOCAL_VIEW_DETACHED_MESSAGE = "No session is displayed. Every session keeps running; press enter on a row to display it.";
const NO_LOCAL_VIEW_MESSAGE = "No session is displayed already; press enter on a row to display it";
const ROSTER_SAVE_FAILURE_MESSAGE = "The session roster could not be saved; these rows will not be restored after a restart";
/** #1292: what the full roster left out, for the sidebar notice. */
function rosterLimitMessage(omissions: RosterOmissions): string {
  const entries = (count: number, kind: string): string => `${count} ${kind} ${count === 1 ? "entry" : "entries"}`;
  const omitted = [
    ...(omissions.active === 0 ? [] : [entries(omissions.active, "active")]),
    ...(omissions.inactive === 0 ? [] : [entries(omissions.inactive, "inactive")]),
  ].join(" and ");
  return `The saved session roster is full: ${omitted} will not be restored after a restart. Remove sessions you no longer need`;
}
/**
 * How long a paired host must keep one roster current before a remembered card it
 * does not list counts as gone (#1292). A host that just started lists its sessions
 * one by one as it restores them, so an early roster is no proof.
 */
const REMOTE_ROSTER_SETTLE_MS = 15 * 60_000;
/** Days an absent remote card keeps its position after its owner last listed it (#1292). */
const REMOTE_PLACEMENT_EXPIRY_DAYS = 30;
/** Today, in whole days since the Unix epoch. */
function currentDay(): number {
  return Math.floor(Date.now() / 86_400_000);
}
/**
 * Fixed notice for one reorder this host could not revalidate. A refused move
 * changes nothing: the roster keeps the order it had, every card stays live, and
 * nothing is saved, selected, stopped, removed, or retargeted.
 */
const ROSTER_REORDER_REFUSED_MESSAGE = "Session order change refused; the roster order is unchanged";
const ROSTER_OWNERSHIP_MESSAGE = "Session host ownership was not confirmed released; a later host will refuse to start until it is resolved.";
const ROSTER_RETAINED_MESSAGE = "Session host ownership is retained because shutdown did not settle.";
/** How many native managed handoff failures one shutdown report may name. */
const NATIVE_MANAGED_DIAGNOSTIC_ROWS = 3;
/**
 * The generated roster slot id shape. A row is printed only in this exact form,
 * so an unexpected value can never echo a path or prompt.
 */
const ROSTER_SLOT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** What a shutdown report prints for a value outside a closed set. */
const DIAGNOSTIC_UNRECOGNIZED = "unrecognized";
/** Fixed, bounded display status while a deliberately selected remote viewport is awaited. */
const REMOTE_CONTENT_WAITING_MESSAGE = "Waiting for the selected remote session's display";
const REMOTE_CONTENT_UNAVAILABLE_MESSAGE = "The selected remote session's display is unavailable; its session keeps running on its host";
const REMOTE_CONTENT_UNOBSERVED_MESSAGE = "That remote session's owner run was not observed; nothing is displayed";
/**
 * Truthful status while an owner-reported `started` row has not yet appeared in
 * the requester's own roster observation. The coordinator's existing selection
 * intent is retained and served by the next roster event, so this is pending —
 * never an "unavailable" claim about a row the owner just created.
 */
const REMOTE_CONTENT_CREATED_WAITING_MESSAGE =
  "Waiting for the new remote session in its host's roster";
const REMOTE_CONTENT_UNSUPPORTED_MESSAGE = "Remote display is unavailable in this host; local sessions are unchanged";
const REMOTE_CONTENT_INVALID_MESSAGE = "That remote row is no longer displayed; select it again from the roster";
/**
 * Fixed, bounded, non-modal notices for refused remote native input. They say only
 * what this side actually knows: a refusal before any submission sent nothing; a
 * refusal the owner may already have received is labelled UNCERTAIN. The
 * uncertainty label leads the message because the composed notice surface keeps
 * one bounded row and clips its tail, so the essential classification survives on
 * a narrow terminal. No dialog, retry, truncation of input, focus change, payload,
 * or exception text is involved.
 */
const REMOTE_INPUT_NOT_SENT_MESSAGE = "Remote input was refused; nothing was sent to the remote session";
const REMOTE_INPUT_PASTE_TOO_LARGE_MESSAGE = "That paste is larger than a remote session accepts; nothing was sent";
const REMOTE_INPUT_UNCERTAIN_MESSAGE =
  "UNCERTAIN: remote input may have been handed off; outcome unknown";
/**
 * This viewer's saved Network-menu preference is Off (or its settings are
 * unavailable). Nothing was sent, and nothing about the connection, the owner, or
 * any other viewer changed.
 */
const REMOTE_INPUT_VIEWER_OFF_MESSAGE =
  "Remote input/copy is off for this viewer; nothing was sent to the remote session";
/** Exact outer brackets of one complete host-delivered bracketed paste packet. */
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
/**
 * How long a just-forwarded local key, paste, or pointer packet may shorten the
 * outer writer's remaining minimum redraw interval, so the row's own echo is drawn
 * at the next frame instead of the next pacing slot. It changes only *when* a
 * retained frame is taken: in-flight, drain, startup, and shutdown safeguards, the
 * newest-frame coalescing, and the interval itself are unchanged, and outside the
 * window the cadence is exactly as before.
 */
const LOCAL_INPUT_EXPEDITE_MS = 50;
/**
 * The same shortening for input submitted to a deliberately selected remote owner.
 * Its echo reaches this viewer only after a network round trip, so the window is
 * wider. This is local presentation pacing only: the remote protocol, authority
 * guards, and every refusal path are untouched.
 */
const REMOTE_INPUT_EXPEDITE_MS = 250;
/**
 * Fixed, bounded notices for one remote Close attempt. They describe only what
 * this side knows: a close that was never drawn, never addressable, never sent,
 * or whose owner outcome is a fixed fact. Nothing here claims a local removal,
 * a saved-conversation change, or a retry, and no path or raw error is shown.
 */
const REMOTE_CLOSE_NOT_DRAWN_MESSAGE =
  "That remote session is not the displayed highlight; nothing was requested";
const REMOTE_CLOSE_NO_RUN_MESSAGE =
  "That remote session's owner run was not observed; no close was requested";
const REMOTE_CLOSE_NO_PROCESS_MESSAGE =
  "That remote session has no owned process to stop; no close was requested";
const REMOTE_CLOSE_DIALOG_CHANGED_MESSAGE =
  "The remote close confirmation changed or is not displayed; review it again";
const REMOTE_CLOSE_TARGET_GONE_MESSAGE =
  "That remote session is no longer in its owner's roster; no close was requested";
/** The content protocol's own viewport bound; a larger owner frame is never claimed. */
const MAX_CONTENT_DIMENSION = 1000;
/**
 * Fixed, bounded notices for one requester-side remote New submission. Each says
 * only what this side positively knows: a form that was never drawn, a target
 * that is no longer addressable, a reply-before-observation selection, an owner
 * fact, or an outcome this side can no longer observe. Nothing here claims a
 * local creation, a retry, a reconnect, a regrant, or a cancellation, and no
 * path, error payload, or exception text is ever shown.
 */
const CREATE_ON_PEER_UNSUPPORTED_MESSAGE =
  "This host cannot ask another host to create a session";
/**
 * A creating New request (#493) whose destination does not (or no longer)
 * reports workspace-creation support: nothing was sent, and the request is never
 * quietly re-sent without its creation intent.
 */
const CREATE_ON_PEER_CREATE_WORKSPACE_UNSUPPORTED_MESSAGE =
  "That destination cannot create a missing workspace directory; nothing was sent";
const CLONE_UNSUPPORTED_MESSAGE = "That destination cannot clone repositories. Nothing was sent.";
const CLONE_LAUNCH_UNCONFIRMED = "Session start unconfirmed. Check the host roster and destination before retrying. Any completed clone was kept.";
const CREATE_ON_PEER_BUSY_MESSAGE =
  "Another remote create is already in progress; nothing was sent";
const CREATE_ON_PEER_GONE_MESSAGE =
  "That destination or its owner run is no longer observed; nothing was sent";
const CREATE_ON_PEER_FORM_CHANGED_MESSAGE =
  "The New session form changed before it was sent; nothing was sent";
const CREATE_ON_PEER_UNCONFIRMED_MESSAGE =
  "The remote host could not confirm that the session started; nothing was selected";
const CREATE_ON_PEER_REFUSED_MESSAGE =
  "The remote host did not accept that create; nothing was started";
/** One wording source for uncertainty: the sidebar's own fixed notice. */
const CREATE_ON_PEER_UNKNOWN_MESSAGE = CREATE_ON_PEER_UNCERTAIN_NOTICE;
const INPUT_DRAIN_MAX_MS = 250;
const INPUT_DRAIN_IDLE_MS = 50;
// One bounded readiness deadline for a just-spawned exited-row replacement:
// PTY spawn is not native readiness, and startup/disconnect uncertainty must
// fail closed rather than hang the restart forever.
const ROW_RESUME_READY_DEADLINE_MS = 60_000;

/** Public options for the optional standalone native session host. */
export interface SessionHostOptions {
  packageRoot: string;
  piExecutable?: string;
  /** Existing private directory for transient broker transport; never a Pi agent/profile root. */
  stateRoot?: string;
  toggleKey?: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

type MainTerminal = Pick<ProcessTerminal,
  "start" | "stop" | "drainInput" | "write" | "columns" | "rows" | "kittyProtocolActive" | "modifyOtherKeysActive"
>;
type MainObserver = Pick<KeyboardCapabilityObserver, "flags" | "wait" | "dispose" | "feed">;
type MainWriter = Pick<SessionHostFrameWriter, "start" | "submit" | "close">
  & Partial<Pick<SessionHostFrameWriter, "invalidate" | "hasPendingFrame" | "requestFrameRefresh" | "expedite">>;

/**
 * The ONE content source Main displays: one local manager row, or one exact
 * remote owner run/row observed in a connected destination's roster. A remote
 * opaque id is never a local row id: every local mutator goes through
 * `localActiveId()`, so a remote selection can never reach a local manager
 * method even when the ids collide.
 */
type MainContentTarget = SidebarMainOwnerKey;

/**
 * One remote native viewport Main accepted for display. Every fact came from the
 * coordinator's own complete current view: the tuple it was published on, the
 * native conversation tuple the owner reported with it, the canonical geometry it
 * was drawn at, and the frame itself, carried unchanged.
 */
interface AcceptedRemoteContent {
  readonly hostId: string;
  readonly hostRunId: string;
  readonly rowId: string;
  readonly selectionGeneration: number;
  readonly subscriptionId: string;
  readonly sequence: number;
  readonly nativeSession: { readonly sessionId: string; readonly epoch: number } | null;
  readonly geometry: CanonicalSessionGeometry;
  readonly frame: TerminalFrame;
  /** Stable across frames of one stream; distinct per host/run/row/selection/epoch. */
  readonly contentKey: string;
  /** Per-publish receipt descriptor (content key, subscription, sequence, geometry, rect). */
  readonly sourceKey: string;
  /** Bounded graphics owner key: never another host's image-id cache. */
  readonly graphicsOwnerId: string;
  /**
   * Immutable host-written native IO source carried by this exact complete
   * publish, or `undefined` when the owner offered none (or it was not coherent
   * with this view). Descriptive only: it is never authority, and it is never
   * re-read from a newer publish on an older viewport's behalf. A startup source
   * is accepted only for a publish whose native conversation is null.
   */
  readonly inputSource: NativeIoInputSource | undefined;
  /**
   * Exact observed input modes of that same publish, or `undefined` when absent or
   * malformed. Both this and {@link inputSource} must be present before any input
   * may be attempted, so a missing or invalid fact removes the capability rather
   * than being guessed.
   */
  readonly inputModes: TerminalInputModes | undefined;
}

/** A graphics owner key the writer accepts (nonempty, control-free, <= 256 chars). */
function boundedOwnerKey(prefix: string, raw: string): string {
  const key = `${prefix}|${raw}`;
  if (!/[\x00-\x1f\x7f-\x9f]/.test(key) && key.length <= 200) return key;
  return `${prefix}|${createHash("sha256").update(raw).digest("hex")}`;
}

interface MainHostResourcesRequest {
  readonly requestId: number;
  readonly controller: AbortController;
  readonly sidebar: SidebarController;
}

/**
 * Main's view of the ONE coordinator: everything {@link PeerCoordinator} already
 * promised, plus the content controller the production factory actually returns
 * and the rowless create controller the production factory now exposes. These are
 * typed as optional so a metadata-only or older coordinator keeps satisfying this
 * view without inventing frames, controllers, or capabilities it does not have.
 */
type MainPeerCoordinator = PeerCoordinator
  & { readSessionMessaging?(): SessionPeerNetwork | undefined }
  & Partial<Pick<PeerCoordinatorWithContent, "content">>
  & Partial<Pick<PeerCoordinatorWithCreate, "ownerCreate">>
  & Partial<Pick<PeerCoordinatorWithSaved, "ownerSaved">>
  & Partial<PeerCoordinatorWithRemoteReviewSettingsExchange>;

/**
 * One bounded remote New attempt: the exact submitted destination, owner run,
 * workspace, form generation, and written receipt, plus the exact geometry that
 * receipt was written at. Every fact was captured at submission and is never
 * re-derived from a later roster index, label, selection, or layout; the owner
 * host revalidates its own run.
 */
interface CreateOnPeerAttempt {
  readonly requestId: number;
  readonly hostId: string;
  readonly hostRunId: string;
  readonly workspace: string;
  readonly formGeneration: number;
  readonly renderToken: number;
  readonly geometry: FormGeometry;
  /** Present only for an explicit native remote create; never defaulted or inferred. */
  readonly backend?: NativeCliBackend;
  /** The exact owner-advertised target id this attempt was built for. */
  readonly targetId?: string;
  /**
   * Present (only ever `true`) when the written form drew a CHECKED "Create
   * missing workspace directory" box (#493). Forwarded to whichever lane this
   * attempt uses, re-proved by every `stillCurrent`, and never dropped.
   */
  readonly createWorkspace?: true | WorkspaceClone;
}

type MainStdin = EventEmitter & { isTTY?: boolean; readableEnded?: boolean };
type MainStdout = Writable & EventEmitter & { isTTY?: boolean; columns?: number; rows?: number };
type MainSignals = EventEmitter;

interface HostSnapshot {
  readonly packageRoot: string;
  readonly piExecutable?: string;
  readonly stateRoot?: string;
  readonly toggleKey?: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly startupCwd: string;
}

interface MainDependencies {
  readonly hostObservation: (force?: boolean) => Promise<HostObservation>;
  readonly checkHostStorage: (env: NodeJS.ProcessEnv) => "ready" | ReturnType<typeof preflightHostStorage>;
  readonly platform: NodeJS.Platform;
  readonly nodeVersion: string;
  readonly stdin: MainStdin;
  readonly stdout: MainStdout;
  readonly signals: MainSignals;
  readonly resolvePi: (options: { executable?: string; env: NodeJS.ProcessEnv }) => { file: string; version: string };
  /** The host's ONE status broker. Production's `createStatusBroker` always
   * returns the facade that also carries the separate native hook family, which
   * is what {@link nativeHookRegistrarOf} reads; a Pi-only facade stays valid and
   * simply observes no provider status. */
  readonly createBroker: (options?: { socketRoot?: string }) => Promise<StatusBroker>;
  readonly createSessionSetup: (options: { env: NodeJS.ProcessEnv }) => {
    nativeSetup: boolean;
    profileRegistry: ProfilePreparer;
    nativeAgentDir?: string;
  };
  readonly createManager: (options: InstanceManagerOptions) => OwningHostManager;
  /**
   * Native interactive CLI hosting (issue #277): this host's configured native
   * target identities and the launcher this host's manager calls for a native
   * row. Production derives BOTH from the ONE already-normalized review-gate
   * configuration through the existing config load/resolution path — no second
   * parser, no new setting, and no config, command, argument, or environment
   * value is ever logged. A host with no usable hosting offers no target and
   * injects no launcher: the New form then draws no Provider line, every
   * creation stays the ordinary Pi launch, and a native request cannot exist.
   *
   * Production supplies only the Claude and Codex default targets (#493), and
   * every native session surface — the local New form, the owner's advertised
   * catalog, owner native create admission, and remembered-row restoration —
   * reads them through `projectNativeCliNewSessionTargets`, so a named external
   * worker profile is never a native session target here.
   */
  readonly nativeCliHosting: (env: NodeJS.ProcessEnv) => {
    readonly targets: readonly SidebarNativeCliTarget[];
    readonly launch?: NativeCliLaunch;
  };
  /**
   * The presentation-independent owning-session operation boundary (#473): it
   * opens the host's one authoritative manager and owns the UI-independent row
   * operations. Focused tests may wrap the production factory to observe the
   * exact wiring without changing any behavior.
   */
  readonly createOwningHostService: (
    dependencies: OwningHostServiceDependencies,
  ) => OwningHostService;
  readonly createSidebar: (options: ConstructorParameters<typeof SidebarController>[0]) => SidebarController;
  /**
   * Main-owned networking; pure sidebar actions never construct transport or mutate trust.
   * The production factory returns the composed {@link PeerCoordinatorWithContent};
   * a metadata-only coordinator (an older fake, or a coordinator built without a
   * content source) stays valid here and simply has no content controller.
   */
  readonly createPeerCoordinator: (options: PeerCoordinatorOptions) => MainPeerCoordinator;
  /**
   * Read-only listing of the shared native agent root's saved conversations.
   * `freshnessScope` is passed ONLY by the owner-side remote Saved view, so its
   * catalogs never supersede (or are superseded by) the Local picker's; every
   * Local listing omits it and keeps the default revision domain exactly.
   */
  readonly listSavedCatalog: (options: {
    agentDir: string;
    piExecutable: string;
    expectedPiVersion: string;
    signal: AbortSignal;
    freshnessScope?: SavedCatalogFreshnessScope;
  }) => Promise<SavedSessionCatalog>;
  readonly deleteSavedFile: typeof deleteSavedSessionFile;
  /**
   * Acquire exclusive ownership of the canonical Pi agent directory and read
   * its globally persisted roster. Production resolves the real store; focused
   * tests inject a hermetic implementation so no real user agent data or lock
   * is ever touched.
   */
  readonly openHostState: (options: { agentDir: string; hostId: string }) => HostStateOpenResult;
  readonly readHostShortcutConfig: (agentDir: string) => HostShortcutConfigReadResult;
  readonly writeHostLoggingConfig: typeof writeHostLoggingConfig;
  readonly writeHostShortcutConfig: (
    agentDir: string,
    bindings: HostShortcutBindings,
    legacyToggleOverride?: string,
  ) => HostShortcutBindings;
  /**
   * The host's OWN appearance settings (#613): the same per-native-agent
   * session-host scope as the host shortcuts. Pi's own theme and configuration
   * are never read or written.
   */
  readonly readAppearanceConfig: (agentDir: string) => AppearanceConfigReadResult;
  readonly writeAppearanceConfig: (
    agentDir: string,
    appearance: SidebarAppearance,
  ) => SidebarAppearance;
  readonly createTerminal: () => MainTerminal;
  readonly createObserver: (options: ConstructorParameters<typeof KeyboardCapabilityObserver>[0]) => MainObserver;
  readonly createWriter: (output: Writable, options: Parameters<typeof createSessionHostFrameWriter>[1]) => MainWriter;
  /**
   * Dependency-only test seam for the native IO bridge of the ONE selected remote
   * viewport. Absent (production) means ON: the always-present coordinator gets its
   * dynamic native IO callbacks and the viewer forwarding path exists. Only an
   * explicit `false` keeps the legacy display-only call shape. It gates NOTHING on
   * the owned children: a hosted row's input is raw and its copy capture is
   * host-side regardless of this value. It is not a CLI flag, setting, public
   * option, permission, grant, lease, or activation, and it is independent of the
   * saved viewer-side remote input/copy preference, which never changes the owner
   * capability.
   */
  readonly nativeIoBridge?: boolean;
  readonly runExternalEditor: typeof runNativeExternalEditor;
  /**
   * The LOCAL review-settings service (#653) the sidebar's Settings -> Review
   * settings row runs. Production is `openLocalReviewSettings` itself; focused
   * tests may wrap it (for example to inject its metadata catalog seam) without
   * changing what Main passes: this host's startup snapshot env/args/cwd, its
   * canonical native agent directory, and the resolved Pi executable.
   */
  readonly openLocalReviewSettings?: (input: LocalReviewSettingsInput) => Promise<void>;
  /** Hermetic catalog seam shared by Local and the authenticated owner provider. */
  readonly loadReviewSettingsChoices?: LocalReviewSettingsDependencies["loadChoices"];
  /**
   * Private bounded terminal diagnostics log under the canonical native agent
   * directory (#428). Focused tests may inject small rotation limits.
   */
  readonly createTerminalDiagnosticsLog: (options: TerminalDiagnosticsLogOptions) => TerminalDiagnosticsLogLike;
  /**
   * The native managed Start/Inspect lane composition (#682). Production is
   * `createNativeManagedHostLane` itself; focused tests may wrap it (for example
   * to inject its ceiling seam) without changing the host facts Main passes.
   */
  readonly createNativeManagedHostLane?: typeof createNativeManagedHostLane;
  readonly reportError: (message: string) => void;
}

/**
 * One remembered sidebar roster slot tracked by Main. `slotId` is stable for
 * the slot across native /new and /resume identity changes; `rowId` is the
 * current manager row id when this slot owns a live manager row, and is absent
 * for a remembered conversation that could not be restored (visible as a
 * bounded error row instead of a silently started fresh session). Identity
 * fields stay optional: a row that never reported native metadata, or a
 * conversation that could not be restarted, is still a remembered slot.
 */
/**
 * One remote card's CURRENT runtime placement binding (#477): the presentation
 * identity this host remembers for it, plus the exact owner run and row id of
 * the card that carries it right now. It is derived from the current peer UI
 * snapshot on every read, never stored, and never a second roster: the runtime
 * pair stays the selection, input, and action target, and the identity is only
 * a position.
 */
type RemotePlacementBinding = {
  readonly identity: RemotePresentationIdentity;
  readonly hostRunId: string | null;
  readonly rowId: string;
};

/** One projected remote roster row, typed through the peer UI DTO boundary. */
type RemoteRosterRow = NonNullable<PeerUiHost["roster"]["rows"]>[number];

/** Collision-free key of one presentation identity (never persisted). */
function presentationIdentityKeyOf(identity: PresentationIdentity): string {
  return identity.kind === "local"
    ? JSON.stringify(["local", identity.slotId])
    : JSON.stringify(["remote", identity.hostId, identity.owner.kind, identity.owner.id]);
}

/** Collision-free key of one remote runtime card identity (never persisted). */
function remoteRuntimeKeyOf(hostId: string, hostRunId: string | null, rowId: string): string {
  return JSON.stringify(["remote", hostId, hostRunId, rowId]);
}

interface RosterRecord {
  readonly slotId: string;
  rowId?: string;
  sessionId?: string;
  workspace?: string;
  name?: string;
  persistence?: "saved" | "unsaved" | "unknown";
  /**
   * The provider backend this slot's row was created with, present only for an
   * explicit native row. Absence is Pi. Identity only: a native slot carries no
   * executable, no environment, and no credential.
   */
  backend?: SessionBackend;
  /**
   * Native slots only (issue #277): the exact configured launch-target id the row
   * was launched with. Owner-private restart identity, revalidated against this
   * host's CURRENT configured targets before any restoration; never a Pi field.
   */
  nativeTargetId?: string;
  /**
   * Native slots only (issue #277): the last exact provider conversation UUID the
   * manager may durably remember for this slot's row. Owner-private restart
   * identity; never a Pi `sessionId`, name, or persistence fact, never a caption,
   * and never part of a public, peer, or network view.
   */
  nativeConversationId?: string;
  claudeAttachLaunchId?: string;
  /**
   * Claude slots only: the bounded projection of the last title the manager
   * accepted from this slot's own verified current-title path for exactly
   * `nativeConversationId`. Kept only while that slot's backend, conversation
   * UUID, launch target, and workspace stay the ones it was recorded with; any
   * change or withdrawal of those forgets it. The field stays owner-private;
   * only the proof-gated display label can appear in the roster projection.
   */
  claudeTitle?: string;
  /**
   * Memory only, never persisted: this run created this slot's current row to
   * reopen its remembered conversation, so a settled exit before that
   * conversation was proved is presented as unavailable.
   */
  restoreAttempted?: boolean;
  /**
   * Memory only, never persisted (#953): this run's automatic restoration is
   * waiting for Claude to close the exact conversation its fresh, trusted
   * inventory still reports open in the remembered workspace. It is an explicit
   * PRESENTATION reason for the row's own card — never an error, never
   * `unavailableReason`, and never a claim about the old process — and it is
   * cleared when that row's launch settles.
   */
  restoreWaiting?: true;
  /** Bounded truthful reason this remembered conversation is not restorable. */
  unavailableReason?: string;
  /**
   * Memory only (#922): why the last Resume or Retry of this slot did not
   * complete, kept while its stopped row is still the current one.
   */
  recoveryProblem?: string;
}

/** One Resume or Retry in flight for one row. */
interface RowResumeAttempt {
  readonly controller: AbortController;
  /** A startup recheck, which any deliberate request may take over before it starts a child. */
  readonly automatic: boolean;
  spawned: boolean;
}

class MainFailure extends Error {
  constructor(readonly phase: "startup-options" | "preflight" | "runtime") {
    super(phase);
  }
}

class HostShortcutStartupFailure extends Error {}

type RowResumeReadiness = "ready" | "pending" | "failed";

/**
 * The rectangle a native frame actually filled inside the native pane (#474).
 *
 * A session smaller than the pane is drawn at the pane's top-left corner and
 * padded, so its content rectangle is smaller than the pane. `undefined` means
 * nothing defensible was drawn: a missing or malformed frame, or a frame larger
 * than the pane, which the compositor clips rather than displays whole.
 */
function nativeContentRect(pane: HostPaneRect, frame: { cols: number, rows: number } | undefined): HostPaneRect | undefined {
  if (frame === undefined) return undefined;
  if (!Number.isSafeInteger(frame.cols) || !Number.isSafeInteger(frame.rows)
    || frame.cols < 1 || frame.rows < 1
    || frame.cols > pane.cols || frame.rows > pane.rows) return undefined;
  if (frame.cols === pane.cols && frame.rows === pane.rows) return pane;
  return { column: pane.column, row: pane.row, cols: frame.cols, rows: frame.rows };
}

function sameCanonicalGeometry(a: CanonicalSessionGeometry | undefined, b: CanonicalSessionGeometry | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.cols === b.cols && a.rows === b.rows && a.revision === b.revision;
}

/**
 * Readiness of an exited-row replacement child: an owned live process AND a
 * genuine authenticated CURRENT conversation observed on the manager's live
 * field. PTY spawn, the retained `lastNativeSession`, an original reservation,
 * or a launch/name guess are never readiness. `expectedSessionId` is the exact
 * branded saved admission for a saved restart; a fresh restart leaves it
 * undefined and accepts any safe new current id. A row with no live process or
 * a confirmed error/exit can never become ready.
 */
function rowResumeReadiness(
  view: NativeInstanceView | undefined,
  expectedSessionId: string | undefined,
): RowResumeReadiness {
  if (!view) return "failed";
  if (view.lifecycle === "error") return "failed";
  // Only a positively dead replacement child is an actual exit; missing or
  // unknown liveness is never accepted as one.
  if (view.lifecycle === "exited" && view.hasLiveProcess === false) return "failed";
  if (view.lifecycle !== "alive" || view.hasLiveProcess !== true) return "pending";
  const current = view.nativeSession;
  if (!current || !isValidNativeSessionId(current.sessionId)
    || !Number.isSafeInteger(current.epoch) || current.epoch < 1) {
    return "pending";
  }
  if (expectedSessionId !== undefined && current.sessionId !== expectedSessionId) return "failed";
  return "ready";
}

function snapshotOptions(options: SessionHostOptions): HostSnapshot {
  // Snapshot both mutable inputs before validation, startup admission, probing,
  // or any await. All per-row launches use these detached copies.
  const args = Object.freeze([...(options?.args ?? [])]);
  const env = { ...(options?.env ?? {}) };
  return {
    packageRoot: options?.packageRoot,
    piExecutable: options?.piExecutable,
    stateRoot: options?.stateRoot,
    toggleKey: options?.toggleKey,
    args,
    env,
    startupCwd: process.cwd(),
  };
}

function assertStartupOptions(snapshot: HostSnapshot): string {
  if (typeof snapshot.packageRoot !== "string" || !isAbsolute(snapshot.packageRoot)) {
    throw new MainFailure("startup-options");
  }
  let packageRoot: string;
  let helper: unknown;
  try {
    packageRoot = realpathSync(snapshot.packageRoot);
    // Do not search ancestor directories: the helper is part of this exact,
    // canonical package root and is shared with the parent launcher.
    helper = require(join(packageRoot, STARTUP_OPTIONS_HELPER));
  } catch {
    throw new MainFailure("startup-options");
  }
  const assertOptions = (helper as { assertSessionHostStartupOptions?: unknown } | null)?.assertSessionHostStartupOptions;
  if (typeof assertOptions !== "function") {
    throw new MainFailure("startup-options");
  }
  try {
    (assertOptions as (args: readonly string[], env: NodeJS.ProcessEnv) => void)(snapshot.args, snapshot.env);
    if (snapshot.toggleKey !== undefined) normalizeHostShortcutKey(snapshot.toggleKey, "toggle");
  } catch {
    // The shared helper's message is already bounded, but keep Main's
    // diagnostics fixed as a defense against unexpected helper failures.
    throw new MainFailure("startup-options");
  }
  return packageRoot;
}

function assertPreflight(snapshot: HostSnapshot, dependencies: MainDependencies): void {
  if (dependencies.platform !== "darwin" && dependencies.platform !== "linux" && dependencies.platform !== "win32") {
    throw new MainFailure("preflight");
  }
  if (!stableNodeVersion(dependencies.nodeVersion)) {
    throw new MainFailure("preflight");
  }
  if (!dependencies.stdin.isTTY || !dependencies.stdout.isTTY) {
    throw new MainFailure("preflight");
  }
  if (snapshot.env[RUNTIME_ROLE_ENV] || snapshot.env[EXECUTOR_TOOL_CATALOG_ENV]) {
    throw new MainFailure("preflight");
  }
  if (!Array.isArray(snapshot.args) || snapshot.args.some((arg) => typeof arg !== "string")) {
    throw new MainFailure("preflight");
  }
}

function safeReport(dependencies: MainDependencies, message: string): void {
  try {
    dependencies.reportError(message);
  } catch {
    // Diagnostics never override ownership cleanup or caller streams.
  }
}

/**
 * The host's shutdown report for a native managed drain, or undefined when it
 * settled clean: the failing lifecycle stage and closed reason of each failed
 * tuple, up to a bounded number, plus what it means for ownership. Each field
 * is validated by the ONE closed list its owner exports (the custody's stages
 * and reasons, the session backend's own predicate), so nothing a lane hands
 * back can put a path, message, prompt, or provider text into this report: an
 * unexpected value is named unrecognized, never repeated.
 *
 * The whole verdict is inspected inside one containment: a lane is an injected
 * boundary and its verdict's shape cannot be trusted. A malformed verdict is
 * reported with fixed text and cleanup continues; it can never throw out to the
 * outer shutdown guard and skip the diagnostics log close, the broker disposal,
 * or this report itself.
 *
 * Nothing the verdict supplies drives the formatting: the status is read once,
 * at most three entries are taken by index into Main's own array (no
 * verdict-supplied array method), each printed field is captured once and
 * validated once, and a roster row must be a primitive string before it is
 * inspected, so no getter can answer the closed set with a valid token and then
 * hand something else to the output.
 */
function nativeManagedDrainReport(result: NativeManagedOwnerCustodyDrainResult | undefined): string | undefined {
  const retained = "agent-directory ownership is retained.";
  try {
    if (result === undefined) return `Native managed shutdown handoff could not be observed; ${retained}`;
    const status = result.status;
    if (status === "clean") return undefined;
    if (status === "unsettled") {
      return `Native managed shutdown handoff had not settled when the host stopped waiting; nothing was forced; ${retained}`;
    }
    const failures = result.failures;
    if (!Array.isArray(failures)) return `Native managed work did not hand off cleanly; ${retained}`;
    const count = failures.length;
    if (!Number.isSafeInteger(count) || count < 0) throw new TypeError("Invalid handoff failure count");
    // A failed result that names nothing is still a failure: only its cause is
    // unknown, never whether ownership may be released.
    if (count === 0) return `Native managed work did not hand off cleanly; ${retained}`;
    const shown: string[] = [];
    for (let index = 0; index < Math.min(count, NATIVE_MANAGED_DIAGNOSTIC_ROWS); index += 1) {
      const { stage, reason, backend, rowId } = failures[index]!;
      shown.push(`${isNativeManagedHandoffStage(stage) ? stage : DIAGNOSTIC_UNRECOGNIZED}`
        + `/${isNativeManagedHandoffFailureReason(reason) ? reason : DIAGNOSTIC_UNRECOGNIZED}`
        + ` backend=${isNativeCliBackend(backend) ? backend : DIAGNOSTIC_UNRECOGNIZED}`
        + ` row=${printableRosterRow(rowId)}`);
    }
    const more = count - shown.length;
    return `Native managed shutdown handoff failed (${shown.join("; ")}${more > 0 ? `; +${more} more` : ""}); ${retained}`;
  } catch {
    return `Native managed shutdown handoff failed; its details could not be reported; ${retained}`;
  }
}

/**
 * A roster slot row for a shutdown report. Printed as given only in the exact
 * generated shape; anything else becomes a fixed-length one-way digest, which
 * still lets two reports about the same row be compared without echoing a path,
 * prompt, or any other content the value happens to carry.
 */
function printableRosterRow(rowId: unknown): string {
  // Never coerced: a non-string could satisfy the pattern as one value and
  // interpolate as another. It is rejected, and the caller reports fixed text.
  if (typeof rowId !== "string") throw new TypeError("Invalid handoff roster row");
  return ROSTER_SLOT_ID_PATTERN.test(rowId)
    ? rowId
    : `#${createHash("sha256").update(rowId).digest("hex").slice(0, 12)}`;
}

/**
 * Whether this host's routed SessionSpawn handler declares `createWorkspace`
 * (it honors it on every route it serves). One value, so the manager declaration
 * and the native lane's early session-tool metadata (#682) cannot diverge.
 */
const ROUTED_SPAWN_CREATE_WORKSPACE = true;

function clampDimension(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(1000, Math.floor(value)));
}

/**
 * Canonical real path of an existing workspace directory, or undefined. Used to
 * require that an automatically restored conversation is restarted in exactly
 * the workspace that was remembered, never in a newly recorded one.
 */
function canonicalExistingDirectory(path: string | undefined): string | undefined {
  if (typeof path !== "string" || path === "") return undefined;
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Per-release-line Node security minimums (issue 489), mirroring meetsNodeFloor
 * in scripts/pi-review-sessions.cjs. Any other major inherits the floor of the
 * nearest listed lower line, so newer unlisted majors keep the existing policy
 * and releases below Node 22 are refused. Main admits stable versions only.
 */
const NODE_LINE_FLOORS: readonly (readonly [number, number, number])[] = [[22, 23, 5], [24, 22, 3], [26, 13, 1]];

function stableNodeVersion(version: string): boolean {
  const parsed = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!parsed) return false;
  const actual = parsed.slice(1).map(Number);
  const major = actual[0]!;
  const floor = [...NODE_LINE_FLOORS].reverse().find(([floorMajor]) => floorMajor <= major) ?? NODE_LINE_FLOORS[0]!;
  for (let index = 0; index < floor.length; index += 1) {
    if (actual[index]! > floor[index]!) return true;
    if (actual[index]! < floor[index]!) return false;
  }
  return true;
}

function sidebarFocus(focus: SidebarController["focus"]): HostFocus {
  return focus;
}

/** Copy catalog rows into the Saved picker's closed display DTO, preserving order. */
function savedPickerRows(rows: readonly SavedSessionRow[]): SidebarSavedRow[] {
  return rows.map((row) => ({ id: row.id, file: row.file, caption: row.caption, cwd: row.cwd }));
}

/** Truthful, bounded picker notices for each admission refusal reason. */
function savedRefusalNotice(reason: SavedSessionRefusalReason): string {
  switch (reason) {
    case "stale-catalog":
      return "The saved list is stale; reopen Saved conversations";
    case "unknown-row":
      return "That saved conversation is no longer available; reopen the list";
    case "missing-file":
    case "not-a-regular-file":
    case "symlink-file":
    case "outside-sessions-root":
      return "That saved conversation file is unavailable; reopen the list";
    case "replaced-file":
    case "malformed-header":
      return "That saved conversation changed since it was listed; reopen the list";
    case "workspace-unavailable":
      return "The saved conversation's workspace is no longer available";
    case "known-owned-duplicate":
      return "That saved conversation is already open in this host";
  }
}

function savedDeletionRefusalNotice(reason: SavedSessionDeletionRefusalReason): string {
  if (reason === "known-owned-duplicate" || reason === "unknown-live-binding") {
    return "Close the Pi session using this conversation before deleting its saved file";
  }
  if (reason === "stale-catalog" || reason === "unknown-row") {
    return "The saved list changed; reopen Saved conversations before deleting";
  }
  if (reason === "replaced-file" || reason === "malformed-header") {
    return "The saved file changed since it was listed; no file was deleted";
  }
  return "The saved file is unavailable or unsafe; no file was deleted";
}

function savedDeletionFailureMessage(result: SavedSessionDeletionResult): string {
  if (result.refusal !== undefined) {
    const reason = result.refusal as SavedSessionDeletionRefusalReason;
    const notice = savedDeletionRefusalNotice(reason);
    return result.error === undefined ? notice : `${notice} (${result.error})`;
  }
  return result.error === undefined
    ? "The saved conversation was not deleted"
    : `The saved conversation was not deleted: ${result.error}`;
}

/**
 * The one capability read that decides whether this host arms native status
 * observation (issue #277 native status activation).
 *
 * The production broker from {@link createStatusBroker} always implements the
 * separate native hook family, so a production host that offers native provider
 * sessions always arms the observation path with that SAME broker object. The
 * narrower Pi-only {@link StatusBroker} facade stays a supported injected shape
 * for existing internal consumers, and a broker that does not carry the native
 * family simply observes nothing: no half-registrar, no substitute observer, and
 * no provider field ever claimed on a row's behalf.
 */
function nativeHookRegistrarOf(broker: StatusBroker): NativeHookStatusBroker | undefined {
  const capable: Partial<NativeHookStatusBroker> = broker;
  return typeof capable.registerNativeHookSource === "function"
    ? broker as NativeHookStatusBroker
    : undefined;
}

type StatusFieldSource = Pick<
  InstanceStatusUpdate,
  "busy" | "pendingInput" | "inputSurface" | "backgroundTasks" |
    "backgroundShells" | "activeTasks" | "activeShells"
>;

function statusFields(status: StatusFieldSource) {
  return {
    busy: status.busy,
    pendingInput: status.pendingInput,
    inputSurface: status.inputSurface,
    backgroundTasks: status.backgroundTasks ?? null,
    backgroundShells: status.backgroundShells ?? null,
    activeTasks: status.activeTasks ?? null,
    activeShells: status.activeShells ?? null,
  };
}

function statusRegistrar(broker: StatusBroker): StatusRegistrar {
  return {
    register(instanceId, handlers, ...stale: unknown[]) {
      // The manager passes no per-registration options, and this adapter stays a
      // two-argument registrar. It is still the boundary a stale caller meets
      // first, so the broker's own closed options rule runs HERE: an object
      // carrying any own key — the removed input-framing request included — is
      // refused before this host creates a registration or a one-shot bootstrap,
      // never silently dropped on the way to the broker. Absence (the only shape
      // any current caller uses) is unaffected, and the broker re-checks it.
      assertStatusRegistrationOptions(stale.length === 0 ? undefined : stale[0] as StatusRegistrationOptions | undefined);
      // The ACTUAL broker records every capability marker in the one-shot
      // bootstrap from the handlers it is actually given, before any child exists.
      const registration = broker.register(instanceId, {
        onStatus: (status) => {
          const update: InstanceStatusUpdate = {
            ...statusFields(status),
            activity: status.activity,
            ...(status.nativeSession === undefined ? {} : { nativeSession: status.nativeSession }),
          };
          handlers.onStatus(update);
        },
        onDisconnect: handlers.onDisconnect,
        ...(handlers.onReconnect ? { onReconnect: handlers.onReconnect } : {}),
        ...(handlers.onSpawnRequest ? { onSpawnRequest: handlers.onSpawnRequest } : {}),
        ...(handlers.messaging ? { messaging: handlers.messaging } : {}),
        // Forwarded only when the manager installed it, so the broker advertises
        // routed SessionSpawn in a bootstrap only when this host really routes.
        ...(handlers.onRoutedSpawnRequest ? { onRoutedSpawnRequest: handlers.onRoutedSpawnRequest } : {}),
        // The creation-support declaration rides only beside the routed handler it
        // describes, so the broker advertises it only when this host honors it.
        ...(handlers.onRoutedSpawnRequest && handlers.routedSpawnCreateWorkspace === true
          ? { routedSpawnCreateWorkspace: true }
          : {}),
        ...(handlers.onRoutedSpawnRequest && handlers.routedSpawnCloneWorkspace === true
          ? { routedSpawnCloneWorkspace: true }
          : {}),
        // Forwarded only beside routed spawn, exactly as the manager installed it,
        // so the broker advertises SessionHosts only when this host really answers.
        ...(handlers.onRoutedSpawnRequest && handlers.onSessionHostsRequest
          ? { onSessionHostsRequest: handlers.onSessionHostsRequest }
          : {}),
      });
      // Keep the broker's exact registration closures and their auth/tuple fences.
      return registration satisfies InstanceStatusRegistration;
    },
  };
}

function toSidebarItem(view: NativeInstanceView): SidebarItem {
  const current = view.nativeSession;
  // The authenticated current-file observation is private guard data. Never
  // let it cross into the sidebar DTO even if a manager implementation passes
  // the protocol object through unchanged.
  const nativeSession = current === null ? null : {
    sessionId: current.sessionId,
    epoch: current.epoch,
    name: current.name,
    ...(current.persistence === undefined ? {} : { persistence: current.persistence }),
  };
  const item: SidebarItem = {
    id: view.id,
    label: view.label,
    workspace: view.workspace,
    agentDir: view.agentDir,
    lifecycle: view.lifecycle,
    hasLiveProcess: view.hasLiveProcess,
    // The row's own recorded backend, when it has one: the sidebar never
    // infers a provider from state, output, or missing telemetry.
    ...(view.backend === undefined ? {} : { backend: view.backend }),
    ...statusFields(view),
    // The row's own declared applicability, carried only when the row declared
    // something. This host never declares a category unreportable on a row's behalf.
    ...(view.statusSupport === undefined ? {} : { statusSupport: view.statusSupport }),
    // #822: the row's callback-delivery state, only while degraded or paused.
    ...(view.callbackDelivery === undefined ? {} : { callbackDelivery: view.callbackDelivery }),
    activity: view.activity,
    nativeSession,
  };
  if (view.exitCode !== undefined) {
    return { ...item, exitCode: view.exitCode };
  }
  return item;
}

async function confirmHostStorageRepair(): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    return await new Promise<boolean>((resolve) => {
      prompt.once("close", () => resolve(false));
      prompt.once("SIGINT", () => resolve(false));
      prompt.question("Session host storage permissions are not private. Repair them now? [y/N] ",
        answer => resolve(/^(?:y|yes)$/iu.test(answer.trim())));
    });
  } finally {
    prompt.close();
  }
}

function productionDependencies(): MainDependencies {
  return {
    checkHostStorage: env => preflightHostStorage(nativePiAgentDir(env), confirmHostStorageRepair),
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdin: process.stdin as unknown as MainStdin,
    stdout: process.stdout as unknown as MainStdout,
    signals: process as unknown as MainSignals,
    resolvePi: resolveNativePi,
    createBroker: (options) => createStatusBroker(options),
    createSessionSetup: ({ env }) => {
      const registry = new NativeAgentRegistry({ env });
      return { nativeSetup: true, profileRegistry: registry, nativeAgentDir: registry.agentDir };
    },
    createManager: (options) => new InstanceManager(options),
    // One normalized configuration, one resolution path: the selectable native
    // targets and the launcher both come from the same `ReviewGateConfig` the
    // rest of the product uses, so this host process never offers a target list
    // the launcher was not built from. That is configuration parity inside one
    // process, not executable-availability parity: each launch still resolves
    // the command against its own workspace and composed child environment, and
    // can still refuse on its argument, backend, platform, or trusted-cmd.exe
    // policy.
    nativeCliHosting: (env) => {
      const config = loadConfig(env).config;
      return {
        // The native session choices: the backend defaults only (#493).
        targets: listNativeCliNewSessionTargets(config),
        launch: createNativeCliLauncher(config, { ownedCodexBackend: OWNED_NATIVE_CODEX_BACKEND, claudeDaemonRestore: true }),
      };
    },
    createOwningHostService: (serviceDependencies) => createLocalOwningHostService(serviceDependencies),
    createSidebar: (options) => new SidebarController(options),
    hostObservation: createHostObservationSource(),
    createPeerCoordinator,
    listSavedCatalog: listSavedSessions,
    deleteSavedFile: deleteSavedSessionFile,
    openHostState: openProductionHostState,
    readHostShortcutConfig,
    writeHostLoggingConfig,
    writeHostShortcutConfig,
    readAppearanceConfig,
    writeAppearanceConfig,
    createTerminal: () => new ProcessTerminal(),
    createObserver: (options) => new KeyboardCapabilityObserver(options),
    createWriter: (output, options) => createSessionHostFrameWriter(output, options),
    runExternalEditor: runNativeExternalEditor,
    createTerminalDiagnosticsLog: (logOptions) => new TerminalDiagnosticsLog(logOptions),
    reportError: (message) => { process.stderr.write(`${message}\n`); },
  };
}

/**
 * Run an opt-in native session host. The module is inert until this function is
 * called; it does not construct a terminal, broker, setup registry, timer, listener,
 * or PTY as an import side effect.
 */
export async function runSessionHost(options: SessionHostOptions): Promise<number> {
  let snapshot: HostSnapshot;
  try {
    snapshot = snapshotOptions(options);
  } catch {
    safeReport(productionDependencies(), GENERIC_FAILURE_MESSAGE);
    return 1;
  }
  return runSessionHostController(snapshot, productionDependencies());
}

async function runSessionHostController(snapshot: HostSnapshot, dependencies: MainDependencies): Promise<number> {
  let packageRoot: string;
  let logOverrides: Partial<LoggingSettings>;
  let relativeConfigOverride: ManagedConfigOverrideRelativeResolution | undefined;
  try {
    // Windows environment names are case-insensitive. Normalize and reject
    // ambiguous ordinary aliases before startup storage/role checks, resolver
    // probes, or any resource construction. POSIX remains case-sensitive.
    snapshot = {
      ...snapshot,
      env: snapshotNativeEnvironment(snapshot.env, dependencies.platform),
    };
    try { logOverrides = loggingOverrides(snapshot.env); }
    catch (error) {
      safeReport(dependencies, error instanceof Error ? error.message : "Session host refused: invalid logging override.");
      return 1;
    }
    // Issue #653: a nonempty relative PI_REVIEW_GATE_CONFIG is resolved ONCE
    // against this host's startup directory, so every managed session (New,
    // SessionSpawn, and every other create from this snapshot) reads the same
    // absolute file instead of one per workspace. The resolution is total and
    // never refuses; every later consumer reads this one snapshot env.
    const configOverride = resolveManagedConfigOverride(snapshot.env, snapshot.startupCwd, dependencies.platform);
    snapshot = { ...snapshot, env: configOverride.env };
    relativeConfigOverride = configOverride.relative;
    packageRoot = assertStartupOptions(snapshot);
    assertPreflight(snapshot, dependencies);
    // Before configuration, roster/restore, Network, broker or terminal setup.
    const check = dependencies.checkHostStorage(snapshot.env);
    const storage = check === "ready" ? check : await check;
    if (storage !== "ready") {
      safeReport(dependencies, storage === "declined" ? "Session host permission repair declined. Exiting."
        : "Session host storage permissions could not be verified or repaired. Exiting.");
      return 1;
    }
  } catch (error) {
    safeReport(dependencies, error instanceof MainFailure && error.phase === "startup-options"
      ? "Session host startup options were rejected."
      : "Session host preflight failed.");
    return 1;
  }
  if (relativeConfigOverride !== undefined) {
    safeReport(dependencies, managedConfigOverrideWarning(relativeConfigOverride));
  }

  let pi: { file: string; version: string } | undefined;
  let sessionSetup: {
    nativeSetup: boolean;
    profileRegistry: ProfilePreparer;
    nativeAgentDir?: string;
  } | undefined;
  let broker: StatusBroker | undefined;
  let manager: OwningHostManager | undefined;
  let terminal: MainTerminal | undefined;
  let observer: MainObserver | undefined;
  let writer: MainWriter | undefined;
  let sidebar: SidebarController | undefined;
  let hostResourcesRequest: MainHostResourcesRequest | undefined;
  /** This host's one review lane owner, once its manager is composed (#736). */
  let nativeReviewLane: HostNativeReviewLaneOwner | undefined;
  let peerCoordinator: MainPeerCoordinator | undefined;
  let peerUiSnapshot: PeerUiSnapshot | undefined;
  let peerNetworkSettled = true;
  const peerBellAttempts = new Set<string>();
  let terminalStartAttempted = false;
  let terminalStarted = false;
  let observerListenerAttached = false;
  let startupComplete = false;
  let shutdownRequested = false;
  let runtimeFailure = false;
  let cleanupFailure = false;
  let shortcutStartupDiagnosticReported = false;
  let configuredHostShortcuts: HostShortcutBindings = DEFAULT_HOST_SHORTCUTS;
  let configuredLogging = DEFAULT_LOGGING;
  let loggingWarning: string | undefined;
  let applicationLog: HostApplicationLog | undefined;
  let effectiveHostShortcuts: HostShortcutBindings = DEFAULT_HOST_SHORTCUTS;
  let hostShortcutAgentDir: string | undefined;
  /** The host's own resolved appearance and any bounded read-refusal notice. */
  let configuredAppearance: SidebarAppearance = DEFAULT_SIDEBAR_APPEARANCE;
  let appearanceNotice: string | undefined;
  let legacyToggleOverride = snapshot.toggleKey !== undefined;
  let shortcutWarning: string | undefined;
  /**
   * This host's native provider hosting, resolved once from the operator's
   * already-normalized review-gate configuration: the targets the New form may
   * offer and the launcher the manager calls for a native row. A failure here
   * is not fatal and never reaches the child or the transcript — it simply means
   * this host offers no native session at all, so the New form keeps its exact
   * pre-native layout and every creation stays the ordinary Pi launch. Every
   * reader goes through `projectNativeCliNewSessionTargets` (#493), so even an
   * injected list can never surface a named external worker profile.
   */
  let nativeCliTargets: readonly SidebarNativeCliTarget[] = [];
  let nativeCliLaunch: NativeCliLaunch | undefined;
  try {
    const hosting = dependencies.nativeCliHosting(snapshot.env);
    nativeCliTargets = hosting.targets;
    nativeCliLaunch = hosting.launch;
  } catch {
    nativeCliTargets = [];
    nativeCliLaunch = undefined;
  }
  // The ONE content source this host displays (issue #389 display phase): a
  // local manager row, or one exact remote owner run/row. Every deliberate
  // selection — local or remote — advances `contentSelectionGeneration`, so a
  // superseded selection, callback, or late completion never retargets the pane.
  let contentTarget: MainContentTarget | undefined;
  let contentSelectionGeneration = 0;
  /** The accepted remote viewport, dropped the moment it stops being current. */
  let remoteContentView: AcceptedRemoteContent | undefined;
  /**
   * Immutable native IO bridge support for this host's whole lifetime, ON by
   * default: the one coordinator always gets its dynamic native IO callbacks (so
   * the owner side's capability never depends on this host's viewer preference),
   * and the viewer forwarding path exists. Only the explicit dependency-only
   * `false` test seam keeps the legacy display-only path. Owned children are not
   * part of this bridge: every hosted row's input is raw bytes and its copy is
   * captured host-side on its own surface whether or not this bridge is on.
   * Whether THIS viewer actually forwards input/copy to its displayed remote pane
   * is the separate, mutable, saved viewer preference, re-read for every protected
   * attempt.
   */
  const nativeIoBridgeEnabled = dependencies.nativeIoBridge !== false;
  /**
   * Monotonic remote native IO geometry epoch, advanced by every outer resize.
   *
   * An outer resize can reflow the physical screen and then return to its original
   * dimensions before any replacement frame is written (80 -> 70 -> 80). Pane
   * rectangle equality alone would then let a pre-resize receipt authorize input
   * and copies again, even though the screen may have been physically reflowed and
   * the replacement frame was never written. A written receipt carries the epoch
   * it was composed under; authority additionally requires the current epoch to
   * match, so a late pre-resize settlement can never revive it. This is a
   * remote-IO-only fact and adds nothing to Close or ordinary sidebar authority.
   */
  let remoteInputEpoch = 0;
  /**
   * The ONE brief notice shown when no sidebar pane is drawn to carry the
   * sidebar's own notice slot: the fixed remote-input messages, and a saved
   * evidence method's lane warnings (#1215). Each replaces the last; no history,
   * and no focus or overlay change.
   */
  let remoteInputNotice: string | undefined;
  /** Truthful display status of the deliberately selected remote stream. */
  let remoteContentStatus: { state: "waiting" | "unavailable"; message: string } | undefined;
  /** The one viewport this viewer last asked the selected stream for (deduped). */
  let lastContentViewport: { generation: number; cols: number; rows: number } | undefined;
  /** True while Main holds an outstanding selection with the one coordinator. */
  let contentStreamRequested = false;
  let views: NativeInstanceView[] = [];
  // Successful removals are terminal for this host id. A delayed roster
  // notification must not resurrect a detached row.
  const removedExitedIds = new Set<string>();
  // Globally persisted roster (issue 331): exclusive agent-directory ownership,
  // the remembered ordered slots, and the mapping from this run's manager rows
  // back to their slots. The store is mutated ONLY by roster changes (row
  // create/remove/rename/activate) and never by Quit or teardown, so a normal
  // host shutdown stops owned children without forgetting the roster.
  let hostState: HostStateHandle | undefined;
  /**
   * The ONE canonical presentation sequence (#477): every remembered local slot
   * AND every remembered remote card, in one insertion-ordered model whose
   * iteration order IS the sidebar order. Local records are held by reference
   * exactly as before; a remote entry holds durable presentation identity only,
   * never a remote roster DTO, status, run, subscription, or action target.
   * Every displayed, persisted, and sidebar-order view is DERIVED from this
   * model plus the current local rows and current peer UI snapshot on the read
   * itself: there is no ordered `Map` of records, no parallel key array, and no
   * order mirror anywhere else in this host.
   */
  const roster = new PresentationRoster<RosterRecord>();
  /**
   * This run's manager row id -> remembered LOCAL slot binding. It is a runtime
   * row binding ONLY, never an order store: the order lives in {@link roster}.
   */
  const rowSlots = new Map<string, string>();
  // Set for exactly the synchronous stretch of one `manager.create(...)` call
  // that continues an existing slot (startup restore or exited-row restart),
  // so the row inserted by that call is adopted into the reserved slot instead
  // of appending a new one. Nothing can interleave inside that stretch.
  let adoptingSlot: string | undefined;
  let rememberedActiveSlot: string | undefined;
  let lastPersistedRoster = "";
  let rosterPruneGeneration = 0;
  let lastPrunedSlotMembership: string | undefined;
  let rosterSaveFailureNoted = false;
  /** The newest roster Windows refused to save, tried again on a timer. */
  let refusedRosterSave: { readonly roster: StoredRoster; readonly serialized: string; attempts: number } | undefined;
  /** The newest save of each settings pane; a later one replaces a waiting retry. */
  const settingsSaves = new Map<string, number>();
  let settingsLostAtExit = false;
  /** What the last roster save left out at the size limits (#1292); undefined when everything fits. */
  let rosterOmissions: RosterOmissions | undefined;
  /** Since when each paired host's CURRENT run has been continuously current here (#1292). */
  const remoteRosterCurrentSince = new Map<string, { readonly hostRunId: string; readonly since: number }>();
  /** The day each remembered remote card was last listed by its current owner, by identity key (#1292). */
  const remoteLastSeenDays = new Map<string, number>();
  /** When this run first checked for expired remote cards on the current day (#1292). */
  let expiryWait: { readonly day: number; readonly since: number } | undefined;
  let rosterProblemNoted = false;
  let restoreAbort: AbortController | undefined;
  // Every deliberate sidebar action (activation, removal, stop, navigation
  // that reaches Main, typing) advances this generation. A delayed startup
  // restore applies the remembered active entry only while the generation is
  // unchanged, so a later user action is never overridden even when it left
  // `contentTarget` undefined or moved it to a remote owner.
  let deliberateActionGeneration = 0;
  // Positive evidence that this host's owned-child state settled: a successful
  // manager shutdown result, or a live-state query that actually answered.
  // Unknown/absent evidence never authorizes releasing exclusive ownership.
  let ownedStateSettled = false;
  // #682: this host's native managed Start/Inspect lane, armed only for an
  // exclusively owned agent directory with supported saved worker settings, and
  // the drain of its owner custody that shutdown starts once and awaits.
  let nativeManagedLane: NativeManagedHostLane | undefined;
  let nativeManagedDrain: Promise<NativeManagedOwnerCustodyDrainResult> | undefined;
  let layout: HostLayout | undefined;
  /**
   * The ONE remote New request in flight on this host. It is deliberately not a
   * queue: a second submission while it is outstanding is refused truthfully
   * rather than queued, batched, or retargeted, and nothing about it is
   * re-derived from a later roster observation.
   */
  let createOnPeerAttempt: CreateOnPeerAttempt | undefined;
  /**
   * One owner-reported `started` row whose requester roster observation has not
   * arrived yet. It exists only to keep this side truthful while the coordinator's
   * own selection intent waits for the row: a `roster-unavailable`/`row-unavailable`
   * fence is then reported as pending, never as "unavailable". The ordinary roster
   * event (or any later deliberate selection) ends it; it never selects, polls,
   * replays, or retries anything by itself.
   */
  let pendingCreatedRemote:
    | { readonly hostId: string; readonly hostRunId: string; readonly rowId: string }
    | undefined;
  /** In-flight remote closes and owner-confirmation reminders (never authority). */
  const remoteCloseTracker = new RemoteCloseTracker();
  /**
   * Advances on every terminal geometry change. A remote-close highlight receipt
   * carries the epoch it was written in, so a reflow (even one that returns to
   * the previous size) never leaves stale highlight authority behind.
   */
  let remoteCloseHighlightEpoch = 0;
  let lastNativeCols: number | undefined;
  let lastNativeRows: number | undefined;
  let resizeInProgress = false;
  // This host's own local viewing surface (#474). Its content target follows the
  // local Main owner and its size follows the native pane; the one manager stores
  // both facts and performs the only resize. `localViewerState` is what this host
  // last registered — the row it displays and the pane it offered — so a created
  // row, a new selection, a detach, and any pane change all re-state the fact at
  // the one owner of geometry, while plain input and unrelated redraws do not.
  // `localViewerDirty` forces a re-state after a local action that must reach the
  // manager even when these recorded facts did not visibly move.
  let localViewerId: string | undefined;
  let localViewerState: { target: string | undefined; cols: number; rows: number } | undefined;
  let localViewerDirty = true;
  let rosterSyncInProgress = false;
  let rosterSyncQueued = false;
  let redrawQueued = false;
  /**
   * The writer an outstanding content refresh was requested from (see
   * scheduleContentRedraw). Every composition clears it: a composition reads
   * every current fact, so a later refresh call for it does nothing.
   */
  let contentRefreshWriter: MainWriter | undefined;
  let hostGraphicsEnabled = false;
  let negotiationReady = false;
  let observedFlags = 0;
  let passiveInputListener: ((data: string | Buffer) => void) | undefined;
  /**
   * The ONE owner of pointer input: written-frame evidence, held buttons, the
   * outer reporting modes, and the edge-hold timer. Main offers it frames and
   * lifecycle events, and applies what each routed report asks for.
   */
  const pointer = createOuterPointer({
    facts: () => ({
      phase: shutdownRequested ? "stopped" : externalEditorActive ? "suspended" : "active",
      terminalStarted: terminal !== undefined && terminalStarted,
      layout,
      sidebar,
    }),
    requestedCapture: requestedMouseCapture,
    sourceIsCurrent: focusClickSourceIsCurrent,
    write: writeOwnedMouseSequence,
    requestRedraw: scheduleRedraw,
  });
  /**
   * The ONE owner of what a confirming action may still name: which drawn
   * dialogs, forms, and pickers the writer actually wrote. Main offers it every
   * composition and lifecycle event, and hands each claim to it before acting.
   */
  const features = createFeatureFrameOwner({
    facts: () => ({
      phase: shutdownRequested ? "stopped" : externalEditorActive ? "suspended" : "active",
      terminalStarted: terminal !== undefined && terminalStarted,
      sidebar,
    }),
    screen: () => terminal === undefined ? undefined : {
      cols: clampDimension(terminal.columns, 80),
      rows: clampDimension(terminal.rows, 24),
    },
    layoutAt: currentHostLayout,
    preparedDelete: () => remoteSavedPrepared,
    requireWrite: () => writer?.invalidate?.(),
  });
  let forcedCount = 0;
  let remainingCount = 0;
  let shutdownPromise: Promise<void> | undefined;
  let externalEditorActive = false;
  let externalEditorAbort: AbortController | undefined;
  let externalEditorTask: Promise<string | undefined> | undefined;
  const createTasks = new Set<Promise<void>>();
  // One close per row: the shared fence for BOTH the local `d`/Delete route and
  // the owner-side Close provider, and the existing shutdown barrier that awaits
  // every accepted close.
  const rowStopTasks = new Map<string, Promise<OwnerCloseFacts>>();
  // Exited-row restart (deliberate Enter): one attempt per old row id, a
  // per-request mapping for cancellation, and every task promise retained for
  // shutdown awaiting. The task map is the duplicate fence; the set is not.
  const rowResumeTasks = new Map<string, RowResumeAttempt>();
  const rowResumeTaskSet = new Set<Promise<void>>();
  const rowResumeRequests = new Map<number, { readonly oldId: string; readonly controller: AbortController }>();
  // Exited-row restart native readiness is event-driven only: the manager's
  // existing onChange callback wakes these waiters (there is no polling, timer
  // loop, PID scan, or additional terminal owner). Each waiter is registered
  // for exactly one replacement child id and removed on settlement.
  const rowReadinessWaiters = new Map<string, Set<(forced: RowResumeReadiness | undefined) => void>>();
  const deferredRowResumes = new Map<number, { readonly requestId: number; readonly id: string; readonly retryNative?: true }>();
  // Automatic Retry timers by slot. A recovery no sidebar asked for (automatic or
  // from a paired viewer) uses a negative request id, which never names a sidebar request.
  const autoRetries = new Map<string, NodeJS.Timeout>();
  let nextBackgroundRecoveryId = -1;
  // Slot recovery reads the saved list in its own freshness scope, so it never
  // makes an open Saved picker stale, and concurrent recoveries share one read.
  const recoveryCatalogScope = createSavedCatalogFreshnessScope();
  let recoveryCatalogRead: Promise<SavedSessionCatalog | undefined> | undefined;
  const recoveryCatalogAbort = new AbortController();
  let publishedRecovery = "[]";
  const deferredCreates = new Map<number, Extract<SidebarAction, { type: "create" }>>();
  /**
   * The frozen written-frame geometry of each checked Local create (#493) whose
   * one-shot receipt was consumed, keyed by request id until it launches or is
   * refused. A request queued for negotiation keeps the exact geometry its receipt
   * belonged to, so a resize (even one that returns to the same size) retires it
   * before anything is created.
   */
  const createWorkspaceFrameProofs = new Map<number, FormGeometry>();
  // Deliberate saved-conversation picker (issue 323): the last accepted
  // catalog mints admissions; listing controllers are aborted on dismiss and
  // shutdown so late completions never contribute.
  let savedCatalog: SavedSessionCatalog | undefined;
  let savedCatalogPickerId: number | undefined;
  let savedCatalogRequestId: number | undefined;
  const savedListControllers = new Map<number, AbortController>();
  const savedOpenTasks = new Set<Promise<void>>();
  const deferredSavedOpens = new Map<number, { readonly file: string; readonly sessionId: string }>();
  // --- Requester-side remote Saved (the selected owner host's Saved history). ---
  // One per-Main owner keeps remote Saved reads and their shared slots together.
  // These collaborators are live views of Main, not stale Sidebar/coordinator snapshots.
  const remoteSavedOperations = createRemoteSavedOperations({
    sidebar: () => sidebar,
    shutdownRequested: () => shutdownRequested,
    ownerSavedController,
    scheduleRedraw,
    admitEntry: admitRemoteSavedEntry,
    admissionStillCurrent: remoteSavedAdmissionStillCurrent,
    stageStarted: stageRemoteSavedResume,
    prepareDelete: prepareRemoteSavedDelete,
    relayout: () => reconcileLayout(true),
  });
  /**
   * The one owner Delete target Main prepared and the Sidebar opened a dialog for:
   * the exact frozen picker, query revision, destination, owner run, and owner
   * handles of a Delete-prepare the owner answered with `confirmation-required`.
   */
  let remoteSavedPrepared: RemoteDeleteTarget | undefined;
  // Terminal parser diagnostics (#428): a host-owned clearable warning plus a
  // private bounded log. Clearing the warning never touches the log.
  const diagnosticsWarning = new TerminalDiagnosticsWarning();
  let diagnosticsLog: TerminalDiagnosticsLogLike | undefined;
  // Actual native clipboard routing failures (#466) share that sink with
  // fixed codes only. Native Pi's own Copied feedback is the per-copy status;
  // the host adds none.
  const clipboardDiagnostics = new HostClipboardDiagnosticCollector({
    deliver: (instanceId, event) => handleTerminalDiagnostic(instanceId, event),
  });
  // The one presentation-independent owning-session boundary (#473). It is
  // constructed before any listener or teardown path can run, opens the only
  // manager this host will ever have, and owns the row operations that need no
  // presentation state. It keeps no session facts of its own: the teardown
  // latch is read live from this controller, never copied.
  const messaging = new SessionPeerDirectory({
    network: () => shutdownRequested ? undefined : peerCoordinator?.readSessionMessaging?.(),
    rows: () => manager?.list() ?? [],
    target: id => manager?.sessionPeerTarget?.(id),
    runId: () => hostService.readInventorySnapshot()?.hostRunId,
  });

  const hostService = dependencies.createOwningHostService({
    launchedAddress: rowId => messaging.launch(rowId),
    createManager: dependencies.createManager,
    teardownRequested: () => shutdownRequested,
    // Narrow read-only view of THIS host's existing roster authority for the
    // inventory projection (#477): the durable slot this host holds (or will
    // hold) for that row, derived from the SAME deterministic rule
    // `adoptRosterViews` applies to that same row, so the FIRST negotiated
    // observation already carries the slot this host adopts and persists. No
    // slot state is copied, mirrored, cached, or guessed here: the accessor
    // reads the binding and the canonical roster this host already owns, and it
    // is only ever asked about a row the manager itself just listed. This is
    // presentation metadata only: row selection, input, and sidebar actions keep
    // using the manager row id.
    rosterSlotIdFor: (rowId) => durableSlotForRow(rowId),
    rosterLabelFor: (view) => rosterRowLabel(view),
    // #922: which stopped or unrestored row its own slot can reopen, and the
    // remembered sessions no manager row stands for.
    rosterRecoveryFor: (view) => {
      const slotId = rowSlots.get(view.id);
      const record = slotId === undefined ? undefined : roster.getLocal(slotId);
      return record === undefined ? undefined : rowRecovery(record, view);
    },
    rosterUnavailableRows: (listedSlots) => unavailableInventoryRows(listedSlots),
  });
  let finishRun!: (status: number) => void;
  const runFinished = new Promise<number>((resolve) => { finishRun = resolve; });

  const onSignal = (): void => requestShutdown(false);
  const onInputEnd = (): void => requestShutdown(false);
  const onOutputError = (): void => requestShutdown(true);
  const removeOuterListeners = (): void => {
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
      try {
        dependencies.signals.removeListener(signal, onSignal);
      } catch {
        cleanupFailure = true;
      }
    }
    try {
      dependencies.stdin.removeListener("end", onInputEnd);
    } catch {
      cleanupFailure = true;
    }
    try {
      dependencies.stdout.removeListener("error", onOutputError);
    } catch {
      cleanupFailure = true;
    }
  };

  function requestShutdown(failed: boolean): void {
    shutdownRequested = true;
    if (failed) runtimeFailure = true;
    try { externalEditorAbort?.abort(); } catch { /* exact child ownership is contained by the helper */ }
    if (startupComplete) beginShutdown();
  }

  function addOuterListeners(): void {
    dependencies.signals.on("SIGTERM", onSignal);
    dependencies.signals.on("SIGHUP", onSignal);
    dependencies.signals.on("SIGINT", onSignal);
    dependencies.stdin.on("end", onInputEnd);
    dependencies.stdout.on("error", onOutputError);
  }

  function findActiveView(): NativeInstanceView | undefined {
    const id = localActiveId();
    return id === undefined ? undefined : views.find((view) => view.id === id);
  }

  /**
   * The local row Main displays, or undefined while a remote owner (or nothing)
   * is selected. This is the ONLY path from the content target into local row
   * authority — `manager.surface/write/rename/stop/resume/remove`, the native
   * clipboard route, and the local viewing surface — so a remote opaque id can
   * never reach a local manager method, even on an id collision.
   */
  function localActiveId(): string | undefined {
    return contentTarget?.kind === "local" ? contentTarget.id : undefined;
  }

  /** The one content controller, or undefined for a metadata-only coordinator. */
  function contentController(): PeerContentController | undefined {
    const content = peerCoordinator?.content;
    if (content === undefined) return undefined;
    return typeof content.selectContent === "function"
      && typeof content.updateContentViewport === "function"
      && typeof content.readContent === "function"
      ? content
      : undefined;
  }

  /**
   * The live viewer-side remote input/copy preference of the ONE coordinator, read
   * fresh on every call (never cached). `undefined` means no viewer forwarding
   * exists at all: the legacy explicit-false bridge seam, no coordinator or
   * content controller, a controller without the policy reader, or a read that
   * threw or was malformed. `enabled: false` is a known Off (or unavailable saved
   * settings, which the coordinator reports as Off).
   */
  function readViewerInputPolicy(): PeerViewerNativeInputPolicy | undefined {
    if (!nativeIoBridgeEnabled) return undefined;
    const content = contentController();
    if (content === undefined || typeof content.readViewerNativeInputPolicy !== "function") return undefined;
    try {
      const policy: unknown = content.readViewerNativeInputPolicy();
      if (policy === null || typeof policy !== "object") return undefined;
      const record = policy as Record<string, unknown>;
      const enabled = record.enabled;
      const generation = record.generation;
      if (typeof enabled !== "boolean" || typeof generation !== "number" || !Number.isSafeInteger(generation)) {
        return undefined;
      }
      return { enabled, generation };
    } catch {
      return undefined;
    }
  }

  /** The current ENABLED viewer policy, or undefined while forwarding is off/absent. */
  function enabledViewerInputPolicy(): PeerViewerNativeInputPolicy | undefined {
    const policy = readViewerInputPolicy();
    return policy?.enabled === true ? policy : undefined;
  }

  /** The accepted remote viewport, only while it still matches the deliberate target. */
  function currentRemoteContentView(): AcceptedRemoteContent | undefined {
    const view = remoteContentView;
    const target = contentTarget;
    if (view === undefined || target === undefined || target.kind !== "remote") return undefined;
    if (view.selectionGeneration !== contentSelectionGeneration) return undefined;
    return view.hostId === target.hostId && view.rowId === target.rowId && view.hostRunId === target.hostRunId
      ? view
      : undefined;
  }

  /**
   * True only when the frame the writer ACTUALLY committed drew a remote source.
   * A queued, held, or superseded candidate is never a receipt, so an
   * identical-bytes replacement of a different source cannot inherit authority.
   */
  function writtenSourceIsRemote(): boolean {
    return pointer.evidence().written?.contentSource?.startsWith("remote|") === true;
  }

  /** Release the single global stream; never a remote stop, retry, or notice. */
  function releaseSelectedContent(): void {
    if (!contentStreamRequested) return;
    contentStreamRequested = false;
    const content = contentController();
    if (content === undefined) return;
    try {
      content.selectContent(null);
    } catch {
      // The coordinator owns its own bounded failure reporting; Main displays
      // only what its observation says and never retries here.
    }
  }

  /** Drop Main's remote display facts (the deliberate target is cleared by the caller). */
  function clearRemoteContentSelection(): void {
    remoteContentView = undefined;
    remoteContentStatus = undefined;
    lastContentViewport = undefined;
    remoteInputNotice = undefined;
    // A later local selection or an explicit detach supersedes any create-awaiting
    // fact; it never re-selects, retries, or polls on its own.
    pendingCreatedRemote = undefined;
    releaseSelectedContent();
    // Releasing the remote source returns pointer capture to the ordinary host
    // path; nothing is submitted without a written remote source.
    if (nativeIoBridgeEnabled) pointer.syncCapture();
  }

  /**
   * Deliberate display of one exact remote owner row. The roster DTO is the only
   * source of the tuple: `hostRunId === null` honestly means no owner run was
   * observed, and Main never guesses one, never connects, never prompts for a
   * key, and never falls back to a local row or another host. Keys, grants, run,
   * row, generation, and stream retirement stay with the one coordinator.
   */
  function selectRemoteContent(hostId: string, hostRunId: string | null, rowId: string): void {
    const usable = typeof hostId === "string" && hostId.length > 0
      && typeof rowId === "string" && rowId.length > 0
      && (hostRunId === null || (typeof hostRunId === "string" && hostRunId.length > 0));
    if (!usable) {
      sidebar?.showError(REMOTE_CONTENT_INVALID_MESSAGE);
      scheduleRedraw();
      return;
    }
    contentSelectionGeneration += 1;
    contentTarget = { kind: "remote", hostId, hostRunId, rowId };
    remoteContentView = undefined;
    lastContentViewport = undefined;
    // A new deliberate selection is a new context: the one brief notice belongs
    // to the previous target and is not carried over.
    remoteInputNotice = undefined;
    // Any LATER selection supersedes the freshly created row's awaiting fact. The
    // selection the create completion itself emits names that exact row, so it is
    // recognized here by identity — never by a label, index, or ordering.
    if (pendingCreatedRemote !== undefined
      && (pendingCreatedRemote.hostId !== hostId
        || pendingCreatedRemote.hostRunId !== hostRunId
        || pendingCreatedRemote.rowId !== rowId)) {
      pendingCreatedRemote = undefined;
    }
    const content = contentController();
    if (hostRunId === null || content === undefined) {
      // Nothing exact can be named to the coordinator, so nothing is requested.
      // The deliberate target is retained and reported truthfully as unavailable.
      releaseSelectedContent();
      remoteContentStatus = {
        state: "unavailable",
        message: hostRunId === null ? REMOTE_CONTENT_UNOBSERVED_MESSAGE : REMOTE_CONTENT_UNSUPPORTED_MESSAGE,
      };
      sidebar?.showError(remoteContentStatus.message);
    } else {
      const pane = currentHostLayout(clampDimension(terminal?.columns, 80), clampDimension(terminal?.rows, 24)).native;
      const cols = clampDimension(pane.cols, 80);
      const rows = clampDimension(pane.rows, 24);
      const selectionGeneration = contentSelectionGeneration;
      remoteContentStatus = { state: "waiting", message: REMOTE_CONTENT_WAITING_MESSAGE };
      lastContentViewport = { generation: selectionGeneration, cols, rows };
      try {
        content.selectContent({ hostId, hostRunId, rowId, selectionGeneration, cols, rows });
        contentStreamRequested = true;
      } catch {
        remoteContentStatus = { state: "unavailable", message: REMOTE_CONTENT_UNAVAILABLE_MESSAGE };
        sidebar?.showError(remoteContentStatus.message);
      }
    }
    // The local viewing surface displays nothing while a remote owner is shown.
    // Its siblings keep their last canonical size and their children keep
    // parsing and running; only the previously displayed row stops being shown.
    localViewerDirty = true;
    syncRosterAndSchedule();
    reconcileLayout(true);
  }

  /**
   * The one advisory content callback. It contributes display facts only: it
   * never selects, focuses, connects, retries, or writes, and it is fenced after
   * teardown. A frame is accepted only against Main's own current deliberate
   * target and the coordinator's own complete current view, so a superseded
   * callback, stale generation, different run/row, mixed frame/geometry pair, or
   * regressed sequence cannot paint another owner or resurrect a retired stream.
   */
  function handleContentChange(observation: PeerContentObservation): void {
    if (shutdownRequested || sidebar === undefined) return;
    const target = contentTarget;
    if (target === undefined || target.kind !== "remote") return;
    const generation = contentSelectionGeneration;
    const desired = observation.target;
    if (desired !== null && (desired.selectionGeneration !== generation
      || desired.hostId !== target.hostId
      || desired.rowId !== target.rowId
      || desired.hostRunId !== target.hostRunId)) {
      // A stale or foreign selection never touches this pane.
      return;
    }
    const view = observation.view;
    if (observation.state === "current" && view !== undefined && target.hostRunId !== null) {
      if (acceptRemoteView(view, { hostId: target.hostId, hostRunId: target.hostRunId, rowId: target.rowId }, generation)) {
        return;
      }
      // A published view that fails the tuple/geometry/sequence fences changes
      // nothing on screen; the current honest status stays as reported.
      scheduleRedraw();
      return;
    }
    const wasUnavailable = remoteContentStatus?.state === "unavailable";
    remoteContentView = undefined;
    // A retired or not-yet-current view stops defining pointer capture, so the
    // ordinary host path resumes until this owner publishes again.
    if (nativeIoBridgeEnabled) pointer.syncCapture();
    if (observation.state === "connecting" || observation.state === "current") {
      remoteContentStatus = { state: "waiting", message: REMOTE_CONTENT_WAITING_MESSAGE };
      scheduleRedraw();
      return;
    }
    // An owner-reported `started` row this side has not observed yet is NOT an
    // unavailable display: the coordinator's retained selection intent is served
    // by the next roster event. Only the two availability reasons are treated this
    // way; a lost connection, changed run, or missing pin stays a real refusal.
    const awaitingCreatedRow = pendingCreatedRemote !== undefined
      && pendingCreatedRemote.hostId === target.hostId
      && pendingCreatedRemote.hostRunId === target.hostRunId
      && pendingCreatedRemote.rowId === target.rowId
      && (observation.reason === "roster-unavailable" || observation.reason === "row-unavailable");
    if (awaitingCreatedRow) {
      remoteContentStatus = { state: "waiting", message: REMOTE_CONTENT_CREATED_WAITING_MESSAGE };
      scheduleRedraw();
      return;
    }
    remoteContentStatus = { state: "unavailable", message: REMOTE_CONTENT_UNAVAILABLE_MESSAGE };
    if (!wasUnavailable) sidebar?.showError(remoteContentStatus.message);
    scheduleRedraw();
  }

  /**
   * Accept one published viewport for display. Every tuple fact comes from the
   * owner's own transfer metadata — the native conversation tuple is captured
   * with its source and never derived from screen text — and the coordinator's
   * current view must still be this exact snapshot. The monotonic sequence fence
   * runs on a new accept only; the frame already on screen may be repainted.
   */
  function acceptRemoteView(
    view: PeerSelectedContent,
    target: { readonly hostId: string; readonly hostRunId: string; readonly rowId: string },
    generation: number,
  ): boolean {
    if (view.hostId !== target.hostId || view.selectionGeneration !== generation) return false;
    const snapshot = view.snapshot;
    const meta = snapshot.meta;
    const frame = snapshot.frame;
    if (!meta || !frame) return false;
    if (meta.hostRunId !== target.hostRunId || meta.sessionId !== target.rowId) return false;
    if (typeof meta.subscriptionId !== "string" || meta.subscriptionId.length === 0) return false;
    if (!Number.isSafeInteger(meta.sequence) || meta.sequence < 1) return false;
    const geometry = meta.geometry;
    if (!geometry
      || !Number.isSafeInteger(geometry.cols) || !Number.isSafeInteger(geometry.rows)
      || !Number.isSafeInteger(geometry.revision) || geometry.revision < 0
      || geometry.cols < 1 || geometry.rows < 1
      || geometry.cols > MAX_CONTENT_DIMENSION || geometry.rows > MAX_CONTENT_DIMENSION) {
      return false;
    }
    // The frame and the canonical geometry it claims must be one observation.
    if (frame.cols !== geometry.cols || frame.rows !== geometry.rows) return false;
    const nativeSession = meta.nativeSession === null || typeof meta.nativeSession !== "object"
      ? null
      : (typeof meta.nativeSession.sessionId === "string" && meta.nativeSession.sessionId.length > 0
        && Number.isSafeInteger(meta.nativeSession.epoch) && meta.nativeSession.epoch >= 1
        ? { sessionId: meta.nativeSession.sessionId, epoch: meta.nativeSession.epoch }
        : null);
    const previous = remoteContentView;
    if (previous !== undefined
      && previous.selectionGeneration === generation
      && previous.subscriptionId === meta.subscriptionId
      && meta.sequence <= previous.sequence) {
      // A repeated or regressed publish of one stream never replaces the frame
      // already on screen; the accepted frame may still be repainted.
      scheduleRedraw();
      return true;
    }
    // Only the coordinator's own complete current view may be painted.
    let current: PeerContentObservation | undefined;
    try {
      current = contentController()?.readContent();
    } catch {
      current = undefined;
    }
    if (current === undefined || current.view === undefined || current.view.snapshot !== snapshot) {
      scheduleRedraw();
      return true;
    }
    const epoch = nativeSession === null ? "none" : String(nativeSession.epoch);
    const contentKey = boundedOwnerKey("remote", [
      target.hostId, target.hostRunId, target.rowId, String(generation),
      nativeSession === null ? "none" : nativeSession.sessionId, epoch,
    ].join("|"));
    // The host-written native IO source and observed modes are retained from THIS
    // exact complete publish (never re-read from a newer one on its behalf). Both
    // are validated, copied, and frozen; a missing, unknown, or incoherent fact
    // leaves no input capability at all rather than an inferred one.
    const inputModes = readRemoteInputModes(meta.inputModes);
    const inputSource = inputModes === undefined ? undefined : readRemoteNativeIoSource(meta.inputSource, {
      hostRunId: target.hostRunId,
      sessionId: target.rowId,
      nativeSession,
      geometry: { cols: geometry.cols, rows: geometry.rows, revision: geometry.revision },
    });
    remoteContentView = {
      hostId: target.hostId,
      hostRunId: target.hostRunId,
      rowId: target.rowId,
      selectionGeneration: generation,
      subscriptionId: meta.subscriptionId,
      sequence: meta.sequence,
      nativeSession,
      geometry: { cols: geometry.cols, rows: geometry.rows, revision: geometry.revision },
      frame,
      contentKey,
      sourceKey: contentKey,
      graphicsOwnerId: contentKey,
      inputSource,
      inputModes,
    };
    // A positively accepted viewport for this exact row ends any awaiting fact: the
    // ordinary content path owns it from here, so a later loss is reported honestly.
    if (pendingCreatedRemote !== undefined
      && pendingCreatedRemote.hostId === target.hostId
      && pendingCreatedRemote.hostRunId === target.hostRunId
      && pendingCreatedRemote.rowId === target.rowId) {
      pendingCreatedRemote = undefined;
    }
    remoteContentStatus = undefined;
    // A freshly published view's own retained reporting mode (including a
    // mode-only change) is what the outer capture must follow.
    if (nativeIoBridgeEnabled) pointer.syncCapture();
    // A published viewport is the only reason this frame appears: an arriving
    // frame repaints on its own, with no keyboard, roster, or resize event.
    scheduleContentRedraw();
    return true;
  }

  /** The owner's own sanitized roster labels, used only for the title line. */
  function remoteContentHeader(hostId: string, rowId: string): string {
    const host = peerUiSnapshot?.hosts?.find((candidate) => candidate.id === hostId);
    const row = host?.roster.rows?.find((candidate) => candidate.id === rowId);
    const hostLabel = displayLabel(host?.label);
    const rowLabel = displayLabel(row?.label);
    if (hostLabel !== "" && rowLabel !== "") return `${hostLabel} \u00b7 ${rowLabel}`;
    return hostLabel !== "" ? hostLabel : "Remote session";
  }

  /** Bounded, control-free display text from an owner-supplied label. */
  function displayLabel(value: string | undefined): string {
    if (typeof value !== "string") return "";
    const clean = value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "").trim();
    return clean.length <= 80 ? clean : clean.slice(0, 80);
  }

  /**
   * The host-owned truth shown in the native pane while a remote target is
   * deliberately selected and no authorized viewport is currently available. It
   * renders no remote content: the pane is the host's until the owner's own
   * frame is accepted, and it must not claim no session was selected.
   */
  function remoteStatusFrame(pane: HostPaneRect): TerminalFrame {
    const message = remoteContentStatus?.message ?? REMOTE_CONTENT_WAITING_MESSAGE;
    return {
      cols: pane.cols,
      rows: pane.rows,
      lines: Array.from({ length: pane.rows }, (_unused, index) => index === 0 ? message : ""),
      cursor: { column: 0, row: 0, visible: false },
    };
  }

  /**
   * Forward ONE deduped newest viewport for the current selection generation.
   * The pane size is only this viewer's request; the canonical geometry of what
   * is displayed always comes from the owner's own frame metadata.
   */
  function syncRemoteContentViewport(pane: HostPaneRect): void {
    const target = contentTarget;
    if (target === undefined || target.kind !== "remote" || target.hostRunId === null) return;
    const content = contentController();
    if (content === undefined) return;
    const cols = clampDimension(pane.cols, 80);
    const rows = clampDimension(pane.rows, 24);
    const generation = contentSelectionGeneration;
    if (lastContentViewport !== undefined
      && lastContentViewport.generation === generation
      && lastContentViewport.cols === cols
      && lastContentViewport.rows === rows) return;
    lastContentViewport = { generation, cols, rows };
    try {
      content.updateContentViewport({ selectionGeneration: generation, cols, rows });
    } catch {
      // Latest-only advisory sizing; the coordinator keeps its own one pending
      // request and its own bounded failure reporting.
    }
  }

  function updatePeerUi(snapshot: PeerUiSnapshot): void {
    if (shutdownRequested) return;
    const previousSnapshot = peerUiSnapshot;
    // The order view and the placement bindings the sidebar reads during that
    // rebuild resolve against the snapshot being projected. A sidebar that
    // refuses the snapshot leaves this host's observed network display exactly as
    // it was, exactly as before.
    peerUiSnapshot = snapshot;
    try {
      sidebar?.setPeerUiSnapshot(snapshot);
    } catch {
      peerUiSnapshot = previousSnapshot;
      sidebar?.showError("Network display is unavailable; local sessions are unchanged");
      scheduleRedraw();
      return;
    }
    // The canonical mixed order claims a remote identity only once the sidebar
    // ACCEPTED the snapshot that first showed it. A refused rebuild must not
    // consume that first observation: the same snapshot accepted later still
    // remembers the new position and publishes it once. The visible order is
    // unchanged either way, because the sidebar's own order projection already
    // places an identity the canonical sequence does not name yet in the
    // snapshot's source order, after the ordered cards and before the actions.
    const positionsChanged = observeRemotePresentationIdentities(snapshot, previousSnapshot);
    // A new or forgotten remote position is a roster change exactly like a local
    // row create or a committed reorder: it is published once through the same
    // honest persistence path (bounded notice on failure, the previously
    // published document untouched, and no claim that an order was saved when
    // the write was refused). An unchanged observation writes nothing. A full
    // roster is fitted again, because which cards are active may have changed.
    if (positionsChanged || rosterOmissions !== undefined) persistRoster();
    // A reminder this host can positively see no longer applies is dropped here;
    // nothing is opened, retried, or confirmed by this reconciliation.
    remoteCloseTracker.reconcile(snapshot);
    // The freshly created row's own roster event ends its awaiting fact: from here
    // the coordinator's ordinary roster reconciliation owns the retained
    // selection. A complete observation without that host/run/row is positive
    // loss, and an unobserved projection is no evidence either way.
    const created = pendingCreatedRemote;
    if (created !== undefined) {
      const host = snapshot.hosts?.find((candidate) => candidate.id === created.hostId);
      if (host === undefined) {
        pendingCreatedRemote = undefined;
      } else if ((host.roster.hostRunId ?? null) !== created.hostRunId) {
        pendingCreatedRemote = undefined;
      } else if (host.roster.rows !== null
        && host.roster.rows.some((row) => row.id === created.rowId)) {
        pendingCreatedRemote = undefined;
      }
    }
    // A written dialog for a target the owner no longer lists loses its
    // authority immediately instead of staying confirmable until a redraw.
    abandonVanishedRemoteCloseTarget();
    for (const id of peerBellAttempts) {
      if (!snapshot.consents.some((consent) => consent.id === id)) peerBellAttempts.delete(id);
    }
    features.peerStateChanged();
    // A hidden/narrow sidebar may need a visible non-focusing alert band. Only
    // the compositor/one viewer owner changes geometry; this never selects a row.
    if (!externalEditorActive) reconcileLayout(true);
    scheduleRedraw();
  }

  function attemptIncomingPeerBell(id: string): void {
    if (shutdownRequested || peerBellAttempts.has(id)) return;
    let current: PeerUiSnapshot | undefined;
    try { current = peerCoordinator?.read() ?? peerUiSnapshot; } catch { return; }
    if (!current?.consents.some((consent) => consent.id === id && consent.kind === "incoming")) return;
    peerBellAttempts.add(id);
    if (!current.settings?.bellEnabled || !terminalStarted || !terminal) return;
    try { terminal.write("\x07"); } catch { /* Best-effort attempt only; no retries, fallback, or shutdown. */ }
  }

  function startPeerNetworking(): void {
    const agentDir = sessionSetup?.nativeAgentDir;
    const piExecutable = pi?.file;
    if (shutdownRequested || !hostState || sessionSetup?.nativeSetup !== true
      || typeof agentDir !== "string" || agentDir === "") return;
    try {
      const reviewSettingsOwner = piExecutable === undefined ? undefined : createOwnerReviewSettingsHandler({
        agentDir,
        piExecutable,
        env: snapshot.env,
        args: snapshot.args,
        cwd: snapshot.startupCwd,
      }, {
        loadChoices: dependencies.loadReviewSettingsChoices,
        onPrimaryEvidenceMethodSaved: handlePrimaryEvidenceMethodSaved,
        // Remote Edit-settings occupancy is the DESTINATION Pi's own resolved
        // bindings (its install's defaults plus its native keybindings.json),
        // not this host's request-side bindings and not a copied table. The
        // owner decode still accepts an unchanged shortcut without consulting
        // it; a standalone host with no resolvable Pi install reports the
        // binding as unresolved rather than guessing.
        hostKeyOccupancy: createDestinationHostKeyOccupancy({ agentDir, piExecutable }),
      });
      const coordinator = dependencies.createPeerCoordinator({
        hostObservation: dependencies.hostObservation,
        agentDir,
        inventory: hostService,
        onSessionMessage: (from, request, signal) => messaging.receive(from, request, signal),
        // The optional authenticated exchange owns neither a settings UI nor
        // a live Pi session. Its provider reads and writes only this host's
        // persisted review-gate configuration under the coordinator's policy.
        ...(reviewSettingsOwner === undefined ? {} : { reviewSettingsProvider: reviewSettingsOwner }),
        // The SAME already-acquired owning-host service is the content source:
        // one manager, one inventory, one viewer registry. This adds no manager,
        // listener, store, grant, lease, or permission type; the owner-side
        // endpoint stays unreachable without a listener this coordinator starts.
        contentSource: hostService,
        // The owner-side Close provider is handed over at construction only.
        // This phase enables no remote Close: the coordinator never advertises,
        // sends, receives, or calls anything with it, so every existing lane,
        // fake, and frame behaves exactly as before. Main keeps the one close
        // core; no service, manager, store, registry, or global close API is
        // added, and `closeViewer` remains a display-surface retirement, never a
        // session close.
        closeOwnedSession,
        // The exact-slot recovery provider (#922) follows the same rule.
        recoverOwnedSession,
        // The owner-side rowless Create provider is handed over at construction
        // only, exactly like Close. It is the same seam the local New action uses
        // (`hostService.startNewSession`), so it needs no second manager, no selected
        // row, no native conversation tuple, no viewer, and no launch/activate
        // path: the owner's own provider decides, and only a peer that negotiated
        // the optional capability can ever reach it.
        createOwnedSession,
        // The owner-side prompted SessionSpawn provider (issue #493) on the same one
        // create core; only a peer that negotiated the optional capability can reach
        // it, and a native kind is still authorized only by this host's own catalog.
        spawnOwnedSession,
        // The owner-side NATIVE create provider and this host's live advertised
        // target catalog are handed over together, and ONLY when this host really
        // has native launch support. With no real launcher neither option is
        // supplied, so this host never acknowledges the native lane and never
        // advertises a target it could not launch — every existing lane, fake, and
        // frame behaves exactly as before. The pair reuses the very seam the local
        // native New action uses (`hostService.startNewSession` with the operator's
        // chosen backend and target id), so no second manager, config, discovery
        // system, selected row, viewer, or launch path is added.
        //
        // The catalog reader IS the one fresh read-only launch probe below, so this
        // owner explicitly declares `nativeCliAvailability`: every advertised or
        // re-proved catalog is what that probe found launchable at the moment of
        // the read, and nothing in Main keeps a second written availability list.
        ...(nativeCliLaunch === undefined ? {} : {
          nativeCreateOwnedSession: createNativeOwnedSession,
          nativeCliTargets: probeNativeCliTargets,
          nativeCliAvailability: true,
        }),
        // Every creation provider above (blank, native, prompted) forwards an opt-in
        // `createWorkspace: true` into the one owner create, which creates this host's
        // workspace only after all existing admission; so this owner declares support
        // and the bridge acknowledges it beside each creation lane it serves.
        createWorkspaceSupported: true,
        cloneWorkspaceSupported: true,
        // Blank Pi and native New can also report a path-free pre-row refusal.
        createWorkspaceResultSupported: true,
        // Rename uses this same host's existing verified native-name operation.
        renameOwnedSession,
        // Separately negotiated; peer Codex uses the same proof and provider
        // read-back as local Codex Edit, never a host caption or Pi rename.
        ...(nativeCliLaunch === undefined ? {} : { renameCodexOwnedSession }),
        // OWNER Saved serving: the real native Saved catalog view over the SAME
        // owning-host service (its guarded Resume/Delete primitives and its
        // non-mutating delete preparation) and the exact native listing inputs the
        // Local picker uses, under the view's own freshness scope. The factory is
        // never called here: the roster bridge creates at most one view per channel
        // binding, lazily, after an authorized request, and pairs it with the
        // coordinator's own live server delete policy. No manager, listing, store,
        // or policy registry is created by handing it over.
        savedCatalogViewFactory: () => createNativeSavedCatalogView({
          host: hostService,
          readCatalogOptions: readNativeSavedCatalogOptions,
          listCatalog: listNativeSavedCatalog,
        }),
        // REQUESTER Saved use: the explicit opt-in that arms the one Saved
        // controller. Both halves are independent of
        // this viewer's own remote input/copy preference.
        savedViewer: true,
        onChange: updatePeerUi,
        onIncomingConsentArrival: attemptIncomingPeerBell,
        onContentChange: handleContentChange,
        // The bridge is on by default, so these callbacks are always supplied (only
        // the dependency-only explicit-false seam omits them). They are fixed for the
        // coordinator's lifetime, which keeps the owner side's inbound capability
        // independent of this host's own viewer preference. Each one is a DYNAMIC
        // re-proof of Main's current written/uncovered/focused source AND the
        // current viewer preference on every protected write or completed copy;
        // supplying them is not a permission.
        ...(nativeIoBridgeEnabled ? {
          nativeIo: {
            authorizeInput: authorizeRemoteNativeInput,
            onCopy: handleRemoteNativeCopy,
          },
        } : {}),
      });
      peerCoordinator = coordinator;
      peerNetworkSettled = false;
      updatePeerUi(coordinator.read());
      void Promise.resolve().then(async () => {
        if (!shutdownRequested) await coordinator.start();
      }).catch(() => {
        if (!shutdownRequested) {
          sidebar?.showError("Network setup could not be completed; local sessions are unchanged");
          scheduleRedraw();
        }
      });
    } catch {
      sidebar?.showError("Network controls are unavailable; local sessions are unchanged");
      scheduleRedraw();
    }
  }

  function performPeerCommand(command: PeerUiCommand): void {
    const coordinator = peerCoordinator;
    if (!coordinator) {
      sidebar?.showError("Network controls are unavailable in this host");
      scheduleRedraw();
      return;
    }
    void Promise.resolve().then(async () => {
      if (!shutdownRequested) await coordinator.perform(command);
    }).catch(() => {
      if (!shutdownRequested) sidebar?.showError("The network action could not be completed; check the host status");
    }).finally(() => {
      if (!shutdownRequested) { reconcileLayout(true); scheduleRedraw(); }
    });
  }

  function currentHostLayout(cols: number, rows: number): HostLayout {
    const options = {
      sidebarVisible: sidebar?.visible ?? false,
      focus: sidebar ? sidebarFocus(sidebar.focus) : "main" as HostFocus,
      savedDeleteConfirmation: sidebar?.savedDeleteConfirmationActive ?? false,
      hostConfirmation: (sidebar?.peerConsentConfirmationActive ?? false)
        || (sidebar?.peerRepairConfirmationActive ?? false),
    };
    const basic = computeHostLayout(cols, rows, options);
    // Match the redraw routes: forms and ordinary confirmations can replace
    // the roster even when a sidebar rectangle exists. Reserve real rows
    // whenever its notification is obscured; never probe by rendering or
    // trade the alert away to preserve a form's minimum height.
    const rosterShowsNotice = basic.sidebar !== undefined
      && (basic.form !== undefined || (options.focus !== "form" && options.focus !== "confirm"));
    return peerUiSnapshot?.consents.length && !rosterShowsNotice
      ? computeHostLayout(cols, rows, { ...options, bannerRows: 6 })
      : basic;
  }

  function writeOwnedMouseSequence(sequence: string): boolean {
    if (!terminal || !terminalStarted) return false;
    try {
      terminal.write(sequence);
      return true;
    } catch {
      runtimeFailure = true;
      shutdownRequested = true;
      if (startupComplete) beginShutdown();
      return false;
    }
  }

  /** What the focused Main content asks the outer terminal to report right now. */
  function requestedMouseCapture(): {
    local: TerminalMouseReportingRequest | undefined;
    remote: TerminalMouseReportingRequest | undefined;
  } {
    const view = findActiveView();
    const surface = view?.hasLiveProcess && view.lifecycle === "alive" ? manager?.surface(view.id) : undefined;
    const mainFocused = sidebar?.focus === "main";
    let local: TerminalMouseReportingRequest | undefined;
    if (mainFocused && surface) {
      // Outer capture follows the child's requested reporting, which stays at
      // the committed frame's request while a synchronized frame is held, so
      // a sibling or roster sync mid-frame cannot drop or downgrade capture.
      // Packet forwarding remains gated per packet by inputModes(), which
      // withholds mouse reporting until the frame commits.
      try {
        local = surface.requestedMouseReporting();
      } catch {
        local = undefined;
      }
    }
    // Only the bridge plus this viewer's CURRENT enabled preference with a
    // current remote view asks for anything; local rows, a viewer that turned
    // remote input/copy Off, and the legacy display-only path keep their exact
    // capture, and packet forwarding stays gated per attempt.
    const remote = enabledViewerInputPolicy() !== undefined && mainFocused
      ? currentRemoteContentView()?.inputModes
      : undefined;
    return { local, remote };
  }

  /**
   * Redraw for a change that only updates displayed content or the roster (a
   * child's parsed output, a manager change, an arriving remote viewport).
   * While the writer still retains a frame it has not taken for drawing yet
   * (it waits for the redraw interval, an in-flight write, or a blocked sink),
   * a newer composition would only replace that frame. Such changes are
   * therefore composed once, right before the writer takes its next frame, so
   * continuous output composes about once per frame the writer can actually
   * draw instead of once per output chunk, without delaying that frame. Host
   * UI, focus, layout, and input keep the immediate scheduleRedraw.
   */
  function scheduleContentRedraw(): void {
    const current = writer;
    if (current !== undefined && current.hasPendingFrame?.() === true && current.requestFrameRefresh !== undefined) {
      // One outstanding request to this writer already covers this change.
      if (contentRefreshWriter === current) return;
      contentRefreshWriter = current;
      current.requestFrameRefresh(() => {
        // A composition since the request already drew these changes.
        if (contentRefreshWriter !== current) return;
        contentRefreshWriter = undefined;
        scheduleRedraw();
      });
      return;
    }
    scheduleRedraw();
  }

  function scheduleRedraw(): void {
    if (redrawQueued || shutdownRequested || externalEditorActive || !writer || !sidebar || !terminal) return;
    redrawQueued = true;
    queueMicrotask(() => {
      redrawQueued = false;
      if (shutdownRequested || externalEditorActive || !writer || !sidebar || !terminal) return;
      // This composition reads every current fact, including deferred content.
      contentRefreshWriter = undefined;
      try {
        const cols = clampDimension(terminal.columns, 80);
        const rows = clampDimension(terminal.rows, 24);
        const currentLayout = currentHostLayout(cols, rows);
        features.revokeSavedDelete();
        pointer.layoutChanging(currentLayout, "compose");
        layout = currentLayout;
        features.layoutChanged(currentLayout);
        const view = findActiveView();
        const surface = view ? manager?.surface(view.id) : undefined;
        // Exactly ONE selected source is displayed: the local owner's own surface
        // frame, or the one accepted remote native viewport carried unchanged. No
        // scraping, transcript rendering, filtering, or raw bytes are involved —
        // both go through the same compositor, graphics fallback, and frame writer.
        const remoteView = currentRemoteContentView();
        let mainFrame = remoteView !== undefined ? remoteView.frame : surface?.frame();
        if (mainFrame === undefined && contentTarget?.kind === "remote") {
          // A deliberate remote target with nothing currently authorized: the host
          // owns the pane and says what is actually happening.
          mainFrame = remoteStatusFrame(currentLayout.native);
        }
        if (mainFrame && view && (!view.hasLiveProcess || view.lifecycle !== "alive")) {
          mainFrame = {
            ...mainFrame,
            cursor: { ...mainFrame.cursor, visible: false },
          };
        }
        // Wide layout with the form or Saved-delete warning open: the roster
        // stays left while that content temporarily replaces the native
        // right pane. Narrow overlays and every other focus render a single
        // sidebar-owned pane.
        const focus = sidebarFocus(sidebar.focus);
        let sidebarFrame: RenderedSidebar = { lines: [] };
        let formFrame: RenderedSidebar | undefined;
        if (currentLayout.sidebar) {
          if (focus === "form" && currentLayout.form !== undefined) {
            sidebarFrame = sidebar.renderRoster(currentLayout.sidebar.cols, currentLayout.sidebar.rows);
            formFrame = sidebar.renderForm(currentLayout.form.cols, currentLayout.form.rows);
          } else if (focus === "confirm"
            && (sidebar.peerConsentConfirmationActive || sidebar.peerRepairConfirmationActive)
            && currentLayout.form !== undefined) {
            sidebarFrame = sidebar.renderRoster(currentLayout.sidebar.cols, currentLayout.sidebar.rows);
            formFrame = sidebar.renderForm(currentLayout.form.cols, currentLayout.form.rows);
          } else if (focus === "confirm" && sidebar.savedDeleteConfirmationActive
            && currentLayout.form !== undefined) {
            sidebarFrame = sidebar.renderRoster(currentLayout.sidebar.cols, currentLayout.sidebar.rows);
            formFrame = sidebar.renderSavedDeleteConfirmation(currentLayout.form.cols, currentLayout.form.rows);
          } else {
            sidebarFrame = sidebar.render(currentLayout.sidebar.cols, currentLayout.sidebar.rows);
          }
        }
        // A session can legitimately be smaller than this pane when another viewer
        // holds a smaller minimum (#474). Its frame is drawn at the pane's top-left
        // corner and padded, so the content rectangle — not the containing pane —
        // is what this row actually displayed, and that rectangle is what image
        // placement and positional authority are bounded by.
        const nativeContent = nativeContentRect(currentLayout.native, mainFrame);
        const nativeGeometry = view?.hasLiveProcess === true && view.lifecycle === "alive"
          ? canonicalGeometryStamp(view.id)
          : undefined;
        const nativeOwnerId = view?.hasLiveProcess === true && view.lifecycle === "alive"
          && surface !== undefined
          && nativeContent !== undefined
          ? view.id
          : undefined;
        // What the compositor ACTUALLY drew in the native pane. A wide form or
        // Saved-delete confirmation replaces that pane and a narrow sidebar
        // overlay covers it, so neither can establish a remote drawn-source
        // receipt: the deliberate selection stays, its receipt does not.
        const remoteDrawn = remoteView !== undefined
          && currentLayout.form === undefined
          && !(currentLayout.sidebarOverlay === true
            && currentLayout.sidebar !== undefined
            && focus !== "main")
          && nativeContent !== undefined
          ? { view: remoteView, rect: nativeContent }
          : undefined;
        // The accepted publish's own retained native IO facts, if it carried any.
        // Copied into the candidate receipt below; never re-read from a newer view.
        const drawnInputSource = remoteDrawn?.view.inputSource;
        const drawnInputModes = remoteDrawn?.view.inputModes;
        // A candidate receipt exists only while this viewer's remote input/copy
        // preference is currently ON, and it carries that preference's generation:
        // turning it Off retires the receipt at the next frame, and turning it back
        // On mints a different receipt that needs its own actually-written frame.
        const inputPolicy = remoteDrawn === undefined ? undefined : enabledViewerInputPolicy();
        const nativeIoReceipt: WrittenRemoteNativeInput | undefined = inputPolicy !== undefined
          && remoteDrawn !== undefined && drawnInputSource !== undefined && drawnInputModes !== undefined
          ? Object.freeze({
            hostId: remoteDrawn.view.hostId,
            hostRunId: remoteDrawn.view.hostRunId,
            rowId: remoteDrawn.view.rowId,
            selectionGeneration: remoteDrawn.view.selectionGeneration,
            subscriptionId: remoteDrawn.view.subscriptionId,
            source: drawnInputSource,
            inputModes: drawnInputModes,
            geometry: remoteDrawn.view.geometry,
            nativeContent: Object.freeze({
              column: remoteDrawn.rect.column,
              row: remoteDrawn.rect.row,
              cols: remoteDrawn.rect.cols,
              rows: remoteDrawn.rect.rows,
            }),
            resizeEpoch: remoteInputEpoch,
            policyGeneration: inputPolicy.generation,
          })
          : undefined;
        // The graphics layer's owner key distinguishes the actual source. A local
        // row keeps its exact manager id (unchanged image-id cache); a remote
        // viewport gets a key carrying its host, run, row, selection, and native
        // conversation epoch, so another host's image cache is never reused for
        // these placements.
        const nativeGraphicsOwnerId = remoteDrawn !== undefined
          ? remoteDrawn.view.graphicsOwnerId
          : nativeOwnerId;
        // Graphics follow the real active view/surface pair, never the
        // sidebar's highlighted row, and are projected only into the validated
        // content rectangle so a padded session keeps its images and their text
        // fallback. The compositor removes this layer when an overlay or form
        // actually covers the native pane.
        const nativeGraphics = nativeGraphicsOwnerId !== undefined && mainFrame?.graphics !== undefined
          && nativeContent !== undefined
          ? { ownerId: nativeGraphicsOwnerId, pane: nativeContent, frame: mainFrame.graphics }
          : undefined;
        // A drawn dialog, form, or picker is captured AFTER the renders above and
        // before the writer sees this frame, so a later action can require the
        // writer's receipt for THIS frame rather than a later render.
        const drawnFeatures = features.capture(sidebar, currentLayout);
        // Title only. Lifecycle, activity and input ownership belong below
        // session-card titles, never on the active conversation's title line. A
        // remote owner is identified by its own sanitized roster labels.
        const header = contentTarget?.kind === "remote"
          ? remoteContentHeader(contentTarget.hostId, contentTarget.rowId)
          : view ? rosterRowLabel(view) : "Session host";
        // The existing host notice surface. The diagnostics warning keeps its
        // ordinary priority; the one brief remote-input notice uses the same
        // header only while no sidebar pane is drawn to carry it, so an ordinary
        // wide layout still shows it in the roster exactly like every other
        // sidebar notice.
        // A full roster (#1292) goes first: unlike diagnostics, it has no roster
        // entry of its own to stay visible in.
        const persistentHeaderNotice = rosterOmissions !== undefined
          ? `! Session roster full: ${rosterOmissions.active + rosterOmissions.inactive} not saved`
          : terminalDiagnosticsHeaderNotice(diagnosticsWarning.view());
        const headerNotice = remoteInputNotice !== undefined && currentLayout.sidebar === undefined
          ? remoteInputNotice
          : persistentHeaderNotice;
        const composed = composeHostFrame(currentLayout, {
          main: mainFrame,
          sidebar: sidebarFrame,
          form: formFrame,
          ...(currentLayout.banner === undefined ? {} : {
            banner: sidebar.renderPeerAlert(currentLayout.banner.cols, currentLayout.banner.rows),
          }),
          ...(nativeGraphics ? { nativeGraphics } : {}),
          header,
          ...(headerNotice === undefined ? {} : { headerNotice }),
          focus,
        });
        const mousePresentation: MouseFramePresentation = {
          layout: currentLayout,
          focus,
          sidebar: sidebar.captureMousePresentation(),
          nativeOwnerId,
          nativeContent: nativeOwnerId === undefined ? undefined : nativeContent,
          remoteContent: remoteDrawn === undefined
            ? undefined
            : {
              rect: remoteDrawn.rect,
              subscriptionId: remoteDrawn.view.subscriptionId,
              geometryRevision: remoteDrawn.view.geometry.revision,
            },
          nativeGeometry: nativeOwnerId === undefined ? undefined : nativeGeometry,
          contentKey: remoteView !== undefined
            ? remoteDrawn?.view.contentKey
            : nativeOwnerId === undefined ? undefined : `local|${nativeOwnerId}`,
          contentSource: remoteView === undefined
            ? (nativeOwnerId === undefined ? undefined : `local|${nativeOwnerId}`)
            : remoteDrawn === undefined
              ? undefined
              : `${remoteDrawn.view.sourceKey}|sub=${remoteDrawn.view.subscriptionId}`
                + `|seq=${remoteDrawn.view.sequence}`
                + `|geom=${remoteDrawn.view.geometry.cols}x${remoteDrawn.view.geometry.rows}`
                + `@${remoteDrawn.view.geometry.revision}`
                + `|rect=${remoteDrawn.rect.column}:${remoteDrawn.rect.row}`
                + `:${remoteDrawn.rect.cols}:${remoteDrawn.rect.rows}`,
          remoteCloseEpoch: remoteCloseHighlightEpoch,
          // The candidate receipt of the remote native source this frame draws. It
          // becomes authority only when the writer reports THIS candidate written.
          nativeInput: nativeIoReceipt,
        };
        // A frame that authorizes something else than the last one needs its own
        // actual write, even when the composed bytes are identical.
        const pointerFrame = pointer.offer(mousePresentation);
        if (pointerFrame.requiresWrite) writer.invalidate?.();
        const featureFrame = drawnFeatures.offer();
        writer.submit(composed, cols, rows, (disposition: SessionHostFrameDisposition) => {
          // Pointer evidence and held gestures settle first, on every disposition.
          pointerFrame.settle(disposition);
          featureFrame.settle(disposition);
        });
      } catch {
        requestShutdown(true);
      }
    });
  }

  /** Revoke old draw-derived mouse authority before picker rows/query change. */
  function invalidateMouseAuthorization(): void {
    // A held gesture is authorized by exactly those maps, so it ends with them
    // while its pressed button stays fenced.
    pointer.revoke();
    writer?.invalidate?.();
  }

  function publishDiagnosticsWarning(): void {
    try {
      sidebar?.setTerminalDiagnosticsWarning(diagnosticsWarning.view());
    } catch {
      // The warning is advisory UI; it must never stop ongoing work.
    }
    scheduleRedraw();
  }

  /**
   * One surface's post-parse diagnostics: persist bounded records (when the
   * private log is available) and update the clearable composed warning. The
   * child, its input route, focus, and the active owner are untouched.
   */
  function handleTerminalDiagnostic(instanceId: string, event: TerminalDiagnosticEvent): void {
    try {
      for (const record of event.records) diagnosticsLog?.appendDiagnostic(instanceId, record);
      diagnosticsLog?.noteSuppressed(event.suppressed);
      if (diagnosticsWarning.note(event.warningCount)) publishDiagnosticsWarning();
    } catch {
      // Diagnostics are best effort; parsing and rendering continue.
    }
  }

  function createFrameWriter(): MainWriter {
    return dependencies.createWriter(dependencies.stdout, {
      graphicsEnabled: hostGraphicsEnabled,
      onError: () => requestShutdown(true),
    });
  }

  const rosterErrorIdPrefix = "roster-error:";

  function rosterErrorItemId(slotId: string): string {
    return `${rosterErrorIdPrefix}${slotId}`;
  }

  function slotIdFromRosterErrorItemId(id: string): string | undefined {
    if (!id.startsWith(rosterErrorIdPrefix)) return undefined;
    const slotId = id.slice(rosterErrorIdPrefix.length);
    return slotId.length > 0 ? slotId : undefined;
  }

  function toRosterErrorItem(record: RosterRecord): SidebarItem {
    const name = record.name;
    const nativeBackend = isNativeCliBackend(record.backend) ? record.backend : undefined;
    return {
      id: rosterErrorItemId(record.slotId),
      label: nativeBackend === undefined
        ? (name !== undefined && name.trim().length > 0 ? name : "(unavailable conversation)")
        : sessionBackendDisplayLabel(nativeBackend),
      workspace: record.workspace ?? "",
      agentDir: "",
      lifecycle: "error",
      hasLiveProcess: false,
      unavailable: true,
      ...(savedIdentity(record) !== undefined ? { retryNativeRestore: true } : {}),
      ...(record.backend === undefined ? {} : { backend: record.backend }),
      busy: null,
      pendingInput: null,
      inputSurface: false,
      activity: [record.unavailableReason ?? "This conversation is unavailable"],
    };
  }

  /**
   * The presentation of one restored row whose resume settled before its own run
   * proved the remembered conversation (issue #277). It keeps the ACTUAL
   * manager row id, so the existing Delete, activation, and settlement guards
   * still act on the real row and its owned resources; only the drawn state is
   * the bounded unavailable placeholder, with a fixed reason rather than any raw
   * provider or launcher text. The slot keeps its remembered conversation and
   * target so a later restart can try again.
   */
  function toUnprovedRestoreItem(record: RosterRecord, view: NativeInstanceView): SidebarItem {
    const backend = isNativeCliBackend(view.backend) ? view.backend : undefined;
    return {
      id: view.id,
      label: backend === undefined ? record.name ?? view.label : sessionBackendDisplayLabel(backend),
      workspace: view.workspace.length > 0 ? view.workspace : record.workspace ?? "",
      agentDir: view.agentDir,
      lifecycle: "error",
      hasLiveProcess: false,
      unavailable: true,
      ...(savedIdentity(record) !== undefined ? { retryNativeRestore: true } : {}),
      ...(backend === undefined ? {} : { backend }),
      busy: null,
      pendingInput: null,
      inputSurface: false,
      activity: [unprovedRestoreReason(record, view)],
      nativeSession: null,
    };
  }

  /**
   * The ONE deterministic durable-slot rule of this host, applied to a row the
   * manager currently lists: the slot already bound to that row while its
   * remembered record still exists, else the slot reserved for an in-flight
   * `manager.create(...)` that continues an existing slot (startup restore or an
   * exited-row restart), else the row's own id — which is exactly the new slot
   * this host mints for that row. The read-only inventory accessor and the
   * adoption path below share this one rule, so the first negotiated
   * observation of a new row already carries the slot this host adopts and
   * persists for it. Nothing is guessed by label, workspace path, or
   * conversation, and no slot state is copied or cached to get there.
   */
  function durableSlotForRow(rowId: string): string {
    const reserved = rowSlots.get(rowId) ?? adoptingSlot;
    if (reserved !== undefined && roster.getLocal(reserved) !== undefined) return reserved;
    return rowId;
  }

  /**
   * Adopt every current manager row into its remembered slot and refresh that
   * slot's last-observed CURRENT conversation identity from the LATEST row in
   * manager order. A slot whose current row left the roster was deliberately
   * removed and is forgotten; a slot with no row stays remembered and renders
   * as a bounded error row at its own remembered position. Only LOCAL entries of
   * the canonical sequence are touched here: a remembered remote card is never
   * adopted, dropped, or reordered by local manager activity.
   */
  function adoptRosterViews(currentViews: NativeInstanceView[]): void {
    const byRow = new Map(currentViews.map((view) => [view.id, view]));
    const assigned = new Map<string, NativeInstanceView>();
    for (const view of currentViews) {
      const slotId = durableSlotForRow(view.id);
      const record = roster.getLocal(slotId);
      if (record === undefined) {
        const created: RosterRecord = { slotId: view.id };
        roster.setLocal(created);
        rowSlots.set(view.id, created.slotId);
        assigned.set(created.slotId, view);
      } else {
        rowSlots.set(view.id, record.slotId);
        assigned.set(record.slotId, view);
      }
    }
    for (const [slotId, view] of assigned) {
      const record = roster.getLocal(slotId);
      if (record === undefined) continue;
      record.rowId = view.id;
      record.unavailableReason = undefined;
      // An earlier attempt's reason ends with the session that proves its conversation.
      if (record.recoveryProblem !== undefined && view.hasLiveProcess === true
        && rowProvedConversation(view) === true) record.recoveryProblem = undefined;
      // A remembered Claude title belongs to the exact backend and workspace it was
      // recorded under; any change there forgets it (target and UUID are fenced below).
      if (record.claudeTitle !== undefined && (view.backend !== record.backend
        || (view.workspace.length > 0 && view.workspace !== record.workspace))) delete record.claudeTitle;
      if (view.workspace.length > 0) record.workspace = view.workspace;
      // The row's own recorded backend, never a guess: an unrecorded row keeps
      // no backend field, so the persisted roster stays byte-identical for Pi.
      if (view.backend !== undefined) record.backend = view.backend;
      if (isNativeCliBackend(view.backend)) syncNativeRestartIdentity(record, view.id);
      const observed = view.nativeSession ?? view.lastNativeSession;
      if (observed !== undefined && observed !== null && isValidNativeSessionId(observed.sessionId)) {
        record.sessionId = observed.sessionId;
        record.persistence = observed.persistence ?? "unknown";
        // A name outside the native display bound is dropped instead of making
        // the whole roster unpublishable.
        if (isValidRosterName(observed.name)) record.name = observed.name;
        else delete record.name;
      }
    }
    for (const record of [...roster.localRecords()]) {
      if (record.rowId === undefined || byRow.has(record.rowId)) continue;
      roster.deleteLocal(record.slotId);
    }
    // Row mappings only exist for current rows; a replaced or removed row's
    // mapping is dropped so a stale id can never claim a slot again.
    for (const rowId of [...rowSlots.keys()]) {
      if (!byRow.has(rowId)) rowSlots.delete(rowId);
    }
  }

  /**
   * Refresh one native slot's owner-private restart identity from the manager's
   * own record of its CURRENT row (issue #277). A manager without the accessor,
   * or one that no longer answers for the row, changes nothing, so a remembered
   * identity is never wiped by a missing read. When the row answers without a
   * conversation id, the previously remembered id was positively withdrawn and
   * is forgotten rather than kept stale. Nothing here touches the Pi `sessionId`,
   * name, or persistence fields, and it does not remember a native row label.
   */
  function syncNativeRestartIdentity(record: RosterRecord, rowId: string): void {
    const owner = manager;
    if (owner === undefined || typeof owner.readNativeConversationIdentity !== "function") return;
    const identity = owner.readNativeConversationIdentity(rowId);
    if (identity === undefined) return;
    const previousTarget = record.nativeTargetId;
    const previousConversation = record.nativeConversationId;
    if (isNativeCliTargetId(identity.targetId)) record.nativeTargetId = identity.targetId;
    if (identity.claudeAttachLaunchId !== undefined) record.claudeAttachLaunchId = identity.claudeAttachLaunchId;
    if (identity.conversationId !== undefined && isNativeConversationId(identity.conversationId)) {
      record.nativeConversationId = identity.conversationId;
    } else {
      delete record.nativeConversationId;
    }
    syncRememberedClaudeTitle(record, rowId, previousTarget, previousConversation);
  }

  /**
   * Keep one Claude slot's private title fallback bound to its exact saved
   * identity. A changed or withdrawn conversation UUID or launch target forgets it,
   * so it is never reused for another conversation; otherwise only a title the
   * manager currently holds as verified for that same proved UUID replaces it. A
   * missing, pending, or nameless provider sample, a startup or Stop title reset,
   * and an exited row all leave the last verified title as it was.
   */
  function syncRememberedClaudeTitle(
    record: RosterRecord,
    rowId: string,
    previousTarget: string | undefined,
    previousConversation: string | undefined,
  ): void {
    if (record.backend !== "claude" || record.nativeConversationId === undefined
      || record.nativeConversationId !== previousConversation || record.nativeTargetId !== previousTarget) {
      delete record.claudeTitle;
    }
    if (record.backend !== "claude") return;
    const verified = manager?.readVerifiedClaudeTitle?.(rowId);
    if (verified !== undefined && verified.conversationId === record.nativeConversationId
      && isValidRosterName(verified.label)) {
      record.claudeTitle = verified.label;
    }
  }

  /**
   * The manager's display label unless a Claude row has proved the exact saved
   * conversation its bound slot remembers a title for, and has no fresh title.
   * Inventory watches capture before Main reconciles its slots on manager change.
   * Recheck the workspace, target and conversation here, rather than assuming
   * slot reconciliation has already removed a stale title.
   */
  function rosterRowLabel(view: NativeInstanceView): string {
    if (view.backend !== "claude" || view.label !== sessionBackendDisplayLabel("claude")) return view.label;
    const slotId = rowSlots.get(view.id);
    const record = slotId === undefined ? undefined : roster.getLocal(slotId);
    const remembered = record?.claudeTitle;
    const owner = manager;
    if (record === undefined || remembered === undefined || record.backend !== "claude"
      || record.rowId !== view.id || record.workspace !== view.workspace
      || owner?.hasProvedNativeConversation?.(view.id) !== true) {
      return view.label;
    }
    const identity = owner.readNativeConversationIdentity?.(view.id);
    if (identity?.conversationId === undefined || identity.conversationId !== record.nativeConversationId
      || identity.targetId !== record.nativeTargetId || owner.readVerifiedClaudeTitle?.(view.id) !== undefined) {
      return view.label;
    }
    return remembered;
  }

  /**
   * Whether one row created by this run to reopen its slot's conversation settled
   * before its own run proved that conversation (issues #277 and #922). Read at
   * presentation time, never cached: a refused or failed resume whose process is
   * gone is unavailable, while a row still starting, alive, or waiting on the
   * provider's own authentication or trust prompt is never judged here, and a row
   * that proved its conversation and then exited is an ordinary exited row.
   */
  function restoredRowUnproved(record: RosterRecord, view: NativeInstanceView): boolean {
    if (record.restoreAttempted !== true) return false;
    if (view.hasLiveProcess !== false || (view.lifecycle !== "exited" && view.lifecycle !== "error")) return false;
    return rowProvedConversation(view) === false;
  }

  /**
   * Whether this row's own run proved the conversation it holds: the provider
   * identity for Claude and Codex, Pi's own authenticated session report for Pi.
   * Undefined when this manager cannot say.
   */
  function rowProvedConversation(view: NativeInstanceView): boolean | undefined {
    if (!isNativeCliBackend(view.backend)) return (view.nativeSession ?? view.lastNativeSession ?? undefined) !== undefined;
    return manager?.hasProvedNativeConversation?.(view.id);
  }

  /**
   * The one saved conversation this slot can reopen, for every backend, or
   * undefined when it remembers none exactly. A Pi conversation that was never
   * saved has nothing to reopen; the catalog still decides everything else.
   */
  function savedIdentity(record: RosterRecord): string | undefined {
    if (typeof record.workspace !== "string") return undefined;
    if (isNativeCliBackend(record.backend)) {
      return isNativeConversationId(record.nativeConversationId) && isNativeCliTargetId(record.nativeTargetId)
        ? record.nativeConversationId : undefined;
    }
    return isValidNativeSessionId(record.sessionId) && record.persistence !== "unsaved" ? record.sessionId : undefined;
  }

  /** The exact-slot action a settled row offers and why its last attempt did not complete (#922). */
  function rowRecovery(record: RosterRecord, view: NativeInstanceView): RosterRowRecovery | undefined {
    const unproved = restoredRowUnproved(record, view);
    if (!unproved && (view.lifecycle !== "exited" || view.hasLiveProcess !== false)) return undefined;
    if (savedIdentity(record) === undefined) return undefined;
    const reason = unproved ? unprovedRestoreReason(record, view) : record.recoveryProblem;
    return { action: unproved ? "retry" : "resume", ...(reason === undefined ? {} : { reason }) };
  }

  function unprovedRestoreReason(record: RosterRecord, view: NativeInstanceView): string {
    return record.unavailableReason ?? claudeRestoreReason(view.claudeRestoreProblem) ?? record.recoveryProblem
      ?? (isNativeCliBackend(view.backend)
        ? `This ${sessionBackendDisplayLabel(view.backend)} conversation could not be restored; it was not replaced`
        : "This conversation could not be restored; it was not replaced");
  }

  /** Remembered sessions with no manager row that a viewer may ask this host to retry (#922). */
  function unavailableInventoryRows(listedSlots: ReadonlySet<string>): OwningHostInventoryRow[] {
    return roster.localRecords().flatMap((record) => {
      if (listedSlots.has(record.slotId) || record.unavailableReason === undefined
        || record.workspace === undefined || savedIdentity(record) === undefined) return [];
      const item = toRosterErrorItem(record);
      return [Object.freeze({
        id: item.id,
        label: item.label,
        workspace: record.workspace,
        agentDir: "",
        lifecycle: "error" as const,
        hasLiveProcess: false,
        ...(record.backend === undefined ? {} : { backend: record.backend }),
        busy: null,
        pendingInput: null,
        inputSurface: false,
        activity: [...item.activity],
        nativeSession: null,
        rosterSlotId: record.slotId,
        recovery: "retry" as const,
        recoveryReason: record.unavailableReason,
      })];
    });
  }

  function claudeRestoreReason(problem: NativeInstanceView["claudeRestoreProblem"]): string | undefined {
    if (problem === "managed-route-unavailable") return "Claude is running this conversation in Agents view, but this host has no route to it. It was left running.";
    if (problem === "workspace-mismatch") return "The live Claude job reports a different workspace. It was left running and the saved slot was kept.";
    if (problem === "inventory-unavailable" || problem === "inventory-cleanup-unconfirmed") return "Claude’s background inventory is unavailable; no duplicate session was started.";
    // #953: the bounded wait ended with Claude still holding the conversation
    // open (or an unproven answer), so nothing was started and Retry stays.
    if (problem === "interactive-session-open") return "Claude still reports this conversation open; it was not restarted.";
    return undefined;
  }

  /**
   * Roster DTOs at their stable remembered positions: each remembered slot
   * contributes either its current manager row or, when it has none, its
   * bounded unavailable error row. A slot still awaiting its restore attempt is
   * simply not drawn yet; a live manager row is never hidden.
   */
  function currentRosterItems(): SidebarItem[] {
    const byRow = new Map(views.map((view) => [view.id, view]));
    const emitted = new Set<string>();
    const items: SidebarItem[] = [];
    for (const record of roster.localRecords()) {
      const view = record.rowId === undefined ? undefined : byRow.get(record.rowId);
      if (view !== undefined) {
        if (emitted.has(view.id)) continue;
        emitted.add(view.id);
        items.push(restoredRowUnproved(record, view)
          ? toUnprovedRestoreItem(record, view)
          : { ...toSidebarItem(view),
              label: rosterRowLabel(view),
              // #953: the one row this run's restoration is waiting on, and only
              // while its own launch is still preparing. Read at presentation
              // time from the slot's memory-only fact, never cached anywhere.
              ...(record.restoreWaiting === true && view.backend === "claude"
                && view.lifecycle === "starting" && view.hasLiveProcess !== true
                ? { restoreWaiting: true as const } : {}),
              ...(view.lifecycle === "exited" && view.hasLiveProcess === false
              && savedIdentity(record) !== undefined ? {
                  retryNativeRestore: true as const,
                  ...(record.recoveryProblem === undefined ? {} : { activity: [record.recoveryProblem] }),
                } : {}) });
        continue;
      }
      if (record.rowId !== undefined || record.unavailableReason === undefined) continue;
      items.push(toRosterErrorItem(record));
    }
    // Safety net: a manager row without a remembered slot is still drawn.
    for (const view of views) {
      if (!emitted.has(view.id)) items.push(toSidebarItem(view));
    }
    return items;
  }

  /** The exact owner run of one host's last complete roster observation. */
  function observedRosterRunId(host: PeerUiHost): string | null {
    const value = host.roster.hostRunId;
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  /**
   * The presentation identity one currently projected remote row carries.
   *
   * A row whose owner negotiated the roster-slot capability names the owner's
   * already-durable slot, which is exactly why it keeps its position across the
   * owner's absence, reconnect, and restart. An older owner names no slot, so
   * the identity is a JSON tuple naming BOTH the exact observed owner run and
   * the row id: a row id reused on a new owner run is a DIFFERENT identity and
   * is appended as a new card, never aliased onto the old one. The host part is
   * this viewer's own saved-destination handle. Nothing is matched by label,
   * workspace path, or conversation, and an identity outside the store's bounds
   * is not remembered at all rather than guessed into a position.
   */
  function remoteIdentityForRemoteRow(
    hostId: string,
    hostRunId: string | null,
    row: RemoteRosterRow,
  ): RemotePresentationIdentity | undefined {
    if (!isValidRosterRemoteHostId(hostId)) return undefined;
    const durableSlot = row.rosterSlotId;
    if (durableSlot !== undefined) {
      if (!isValidRosterRemoteOwnerId(durableSlot)) return undefined;
      return { kind: "remote", hostId, owner: { kind: "slot", id: durableSlot } };
    }
    if (typeof row.id !== "string" || row.id.length === 0) return undefined;
    // `null` and the string "null" render differently in JSON, so the tuple is
    // injective over (owner run or none) x row id.
    const legacyRuntimeId = JSON.stringify([hostRunId, row.id]);
    if (!isValidRosterRemoteOwnerId(legacyRuntimeId)) return undefined;
    return { kind: "remote", hostId, owner: { kind: "runtime", id: legacyRuntimeId } };
  }

  /**
   * Bring the canonical sequence up to date with the remote cards the given
   * snapshot shows, called only AFTER the sidebar accepted that same snapshot, so
   * a rebuild the sidebar refused never spends the first observation of an
   * identity the next accepted snapshot still shows. New identities append in
   * arrival (source) order; an already observed one is never re-appended, moved,
   * or reordered.
   *
   * An absent card keeps its position until its session is known to be gone
   * (#1292): losing a host, or restarting either side, proves nothing. It is gone
   * when
   * - its host is neither listed, nor saved, nor one that can return under the
   *   same id through another host;
   * - its host is current and the card names an owner run and row, which a later
   *   roster can never bring back;
   * - its host is current and dropped the card within the run that listed it; or
   * - its host has been current for {@link REMOTE_ROSTER_SETTLE_MS} without it.
   *
   * One whose host never returns expires instead ({@link forgetExpiredPlacements}).
   * Returns whether any position was added or forgotten.
   */
  function observeRemotePresentationIdentities(snapshot: PeerUiSnapshot, previous: PeerUiSnapshot | undefined): boolean {
    const hosts = snapshot.hosts;
    // `null` means the saved destinations are not loaded: nothing is known yet.
    if (hosts === null) return false;
    let changed = false;
    const now = performance.now();
    const currentRuns = new Map<string, { readonly hostRunId: string; readonly settled: boolean }>();
    for (const host of hosts) {
      const hostRunId = observedRosterRunId(host);
      if (host.roster.state !== "current" || host.roster.rows === null || hostRunId === null) continue;
      let current = remoteRosterCurrentSince.get(host.id);
      if (current?.hostRunId !== hostRunId) {
        current = { hostRunId, since: now };
        remoteRosterCurrentSince.set(host.id, current);
      }
      currentRuns.set(host.id, { hostRunId, settled: now - current.since >= REMOTE_ROSTER_SETTLE_MS });
    }
    for (const hostId of [...remoteRosterCurrentSince.keys()]) {
      if (!currentRuns.has(hostId)) remoteRosterCurrentSince.delete(hostId);
    }
    const known = new Set([...hosts, ...(snapshot.savedHosts ?? [])].map((host) => host.id));
    const listed = listedRemoteCards(snapshot);
    const listedBefore = listedRemoteCards(previous);
    for (const entry of roster.entries()) {
      if (entry.kind !== "remote") continue;
      const { hostId, owner } = entry.identity;
      const key = presentationIdentityKeyOf(entry.identity);
      if (listed.has(key)) continue;
      const current = currentRuns.get(hostId);
      const gone = current === undefined
        ? !known.has(hostId) && !isRoutedPeerHostId(hostId)
        : owner.kind === "runtime" || current.settled || listedBefore.get(key)?.hostRunId === current.hostRunId;
      if (!gone) continue;
      roster.deleteRemote(entry.identity);
      remoteLastSeenDays.delete(key);
      changed = true;
    }
    for (const host of hosts) {
      const rows = host.roster.rows;
      // `null` means no complete observation: not an empty roster, and no
      // evidence about any identity this host already remembers.
      if (rows === null) continue;
      const hostRunId = observedRosterRunId(host);
      for (const row of rows) {
        const identity = remoteIdentityForRemoteRow(host.id, hostRunId, row);
        if (identity === undefined) continue;
        if (roster.rememberRemote(identity)) changed = true;
        // At most one write a day: only the day is kept.
        const key = presentationIdentityKeyOf(identity);
        const today = currentDay();
        if (host.roster.state === "current" && (remoteLastSeenDays.get(key) ?? -1) < today) {
          remoteLastSeenDays.set(key, today);
          changed = true;
        }
      }
    }
    // Checked on every snapshot: on a viewer with no session of its own, nothing
    // else would check again once the day's wait is over.
    return forgetExpiredPlacements() || changed;
  }

  /**
   * Forget every absent remote card its owner has not listed for
   * {@link REMOTE_PLACEMENT_EXPIRY_DAYS}. Each day starts with time for paired hosts
   * to reconnect, so a viewer that was itself closed or asleep for that long, or
   * whose clock was just corrected, loses nothing. Returns whether any was forgotten.
   */
  function forgetExpiredPlacements(): boolean {
    if ((peerUiSnapshot?.hosts ?? null) === null) return false;
    const now = performance.now();
    const today = currentDay();
    if (expiryWait?.day !== today) expiryWait = { day: today, since: now };
    if (now - expiryWait.since < REMOTE_ROSTER_SETTLE_MS) return false;
    let changed = false;
    const oldest = today - REMOTE_PLACEMENT_EXPIRY_DAYS;
    let listed: ReturnType<typeof listedRemoteCards> | undefined;
    for (const entry of roster.entries()) {
      if (entry.kind !== "remote") continue;
      const key = presentationIdentityKeyOf(entry.identity);
      if ((remoteLastSeenDays.get(key) ?? oldest) >= oldest) continue;
      listed ??= listedRemoteCards(peerUiSnapshot);
      if (listed.has(key)) continue;
      roster.deleteRemote(entry.identity);
      remoteLastSeenDays.delete(key);
      changed = true;
    }
    return changed;
  }

  /**
   * Every remote card one snapshot lists, by presentation identity: the owner run
   * it was observed in, and whether it is active (its owner is current and its
   * session has not ended). Derived on each read and never stored.
   */
  function listedRemoteCards(snapshot: PeerUiSnapshot | undefined): Map<string, { readonly hostRunId: string | null; readonly active: boolean }> {
    const listed = new Map<string, { readonly hostRunId: string | null; readonly active: boolean }>();
    for (const host of snapshot?.hosts ?? []) {
      const hostRunId = observedRosterRunId(host);
      for (const row of host.roster.rows ?? []) {
        const identity = remoteIdentityForRemoteRow(host.id, hostRunId, row);
        if (identity === undefined) continue;
        const key = presentationIdentityKeyOf(identity);
        const active = listed.get(key)?.active === true || (host.roster.state !== "stale" && !rowEnded(row));
        listed.set(key, { hostRunId, active });
      }
    }
    return listed;
  }

  /** Whether one local or remote row's session has ended, rather than starting or running. */
  function rowEnded(row: { readonly hasLiveProcess: boolean; readonly lifecycle: string }): boolean {
    return !row.hasLiveProcess && (row.lifecycle === "exited" || row.lifecycle === "error");
  }

  /**
   * Whether one remembered local slot has no running session: its row ended, or
   * its conversation could not be restored. A slot still awaiting its restore
   * attempt, or being resumed or retried, is active.
   */
  function localSlotInactive(record: RosterRecord): boolean {
    if (rowResumeTasks.has(record.rowId ?? rosterErrorItemId(record.slotId))) return false;
    if (record.rowId === undefined) return record.unavailableReason !== undefined;
    const view = views.find((candidate) => candidate.id === record.rowId);
    return view !== undefined && rowEnded(view);
  }

  /**
   * Every unambiguous mapping between a remembered remote presentation identity
   * and the exact runtime card carrying it right now, derived from the CURRENT
   * snapshot on this read and never stored. Two visible rows of one owner that
   * name the same durable slot are ambiguous: neither one is guessed, converted
   * to the other, or used to retarget a move, so that identity simply has no
   * runtime binding while both live cards keep behaving exactly as before.
   */
  function remotePlacementBindings(): {
    readonly byIdentity: Map<string, RemotePlacementBinding>;
    readonly byRuntime: Map<string, RemotePlacementBinding>;
  } {
    const byIdentity = new Map<string, RemotePlacementBinding>();
    const ambiguous = new Set<string>();
    for (const host of peerUiSnapshot?.hosts ?? []) {
      const rows = host.roster.rows;
      if (rows === null) continue;
      const hostRunId = observedRosterRunId(host);
      for (const row of rows) {
        const identity = remoteIdentityForRemoteRow(host.id, hostRunId, row);
        if (identity === undefined) continue;
        const identityKey = presentationIdentityKeyOf(identity);
        if (ambiguous.has(identityKey)) continue;
        if (byIdentity.has(identityKey)) {
          // A duplicate durable slot: refuse the placement binding entirely
          // rather than pick one of the two rows.
          byIdentity.delete(identityKey);
          ambiguous.add(identityKey);
          continue;
        }
        byIdentity.set(identityKey, { identity, hostRunId, rowId: row.id });
      }
    }
    const byRuntime = new Map<string, RemotePlacementBinding>();
    for (const binding of byIdentity.values()) {
      byRuntime.set(remoteRuntimeKeyOf(binding.identity.hostId, binding.hostRunId, binding.rowId), binding);
    }
    return { byIdentity, byRuntime };
  }

  /**
   * The sidebar's read-only view of the ONE canonical order: only the runtime
   * identities this host actually holds right now, in canonical sequence. A
   * remembered local slot contributes its current manager row, or the bounded
   * unavailable row it actually draws; a slot still awaiting its restore attempt
   * draws nothing and is named by nothing. A remembered remote identity
   * contributes its current exact runtime card, or nothing while that card is
   * absent. This derives on every call from the canonical model plus the current
   * local rows and current snapshot: no second runtime-order map exists.
   */
  function currentSessionOrderView(): SidebarMainOwnerKey[] {
    const bindings = remotePlacementBindings().byIdentity;
    const keys: SidebarMainOwnerKey[] = [];
    for (const entry of roster.entries()) {
      if (entry.kind === "remote") {
        const binding = bindings.get(presentationIdentityKeyOf(entry.identity));
        if (binding === undefined) continue;
        keys.push({
          kind: "remote",
          hostId: binding.identity.hostId,
          hostRunId: binding.hostRunId,
          rowId: binding.rowId,
        });
        continue;
      }
      const record = entry.record;
      if (record.rowId !== undefined) {
        if (views.some((view) => view.id === record.rowId)) keys.push({ kind: "local", id: record.rowId });
        continue;
      }
      if (record.unavailableReason !== undefined) keys.push({ kind: "local", id: rosterErrorItemId(record.slotId) });
    }
    return keys;
  }

  /**
   * The canonical presentation identity one CURRENT runtime sidebar card names,
   * revalidated against this host's own facts: a current local row (or the
   * bounded unavailable row this host actually draws), or a remote card of the
   * exact current owner run and row that has an unambiguous placement binding.
   * No source index, label, or stale identity is ever accepted, and a card this
   * host cannot map refuses rather than retargets.
   */
  function presentationIdentityForRuntimeOwner(owner: SidebarMainOwnerKey): PresentationIdentity | undefined {
    if (owner.kind === "local") {
      const unavailableSlot = slotIdFromRosterErrorItemId(owner.id);
      if (unavailableSlot !== undefined) {
        const record = roster.getLocal(unavailableSlot);
        return record !== undefined && record.rowId === undefined
          ? { kind: "local", slotId: unavailableSlot }
          : undefined;
      }
      if (!views.some((view) => view.id === owner.id) || removedExitedIds.has(owner.id)) return undefined;
      const slotId = durableSlotForRow(owner.id);
      return roster.getLocal(slotId) !== undefined ? { kind: "local", slotId } : undefined;
    }
    const binding = remotePlacementBindings().byRuntime.get(remoteRuntimeKeyOf(owner.hostId, owner.hostRunId, owner.rowId));
    return binding === undefined ? undefined : binding.identity;
  }

  /**
   * One committed left-roster reorder (#477): revalidate both sides against the
   * exact CURRENT local or remote runtime identity, map them to presentation
   * identities of the ONE canonical sequence, move, then refresh and save once.
   *
   * A reorder is a placement change only. It never selects, activates, stops,
   * removes, creates, renames, quits, or reconnects anything, never writes the
   * owner's roster, and never touches the runtime host/run/row pair that input
   * and actions keep using. A cancelled preview never reaches this path, and a
   * refused one leaves both the in-memory and the published order untouched.
   */
  function applySessionReorder(
    source: SidebarMainOwnerKey,
    target: SidebarMainOwnerKey,
    placement: "before" | "after",
  ): void {
    const sourceIdentity = presentationIdentityForRuntimeOwner(source);
    const targetIdentity = presentationIdentityForRuntimeOwner(target);
    if (sourceIdentity === undefined || targetIdentity === undefined) {
      sidebar?.showError(ROSTER_REORDER_REFUSED_MESSAGE);
      scheduleRedraw();
      return;
    }
    if (!roster.move(sourceIdentity, targetIdentity, placement)) {
      sidebar?.showError(ROSTER_REORDER_REFUSED_MESSAGE);
      scheduleRedraw();
      return;
    }
    // One refresh, one save: the sidebar re-derives its cards from the canonical
    // view, and the persisted projection is the canonical sequence itself.
    syncRosterAndSchedule();
  }

  /**
   * The persisted projection of the canonical sequence: EVERY entry of the one
   * mixed order, in that order. A local entry keeps exactly its existing payload
   * shape; a remote entry contributes its durable presentation identity and
   * nothing else. A local slot with no authenticated conversation id or no known
   * workspace is still persisted (it can only ever restore as an unavailable
   * error entry), and a display-only name outside the native bound is dropped
   * rather than making the whole roster unpublishable. `inactive` names the
   * entries to leave out first if the roster is too large.
   */
  function buildRosterProjection(): {
    readonly roster: StoredRoster;
    readonly inactive: ReadonlySet<StoredRosterEntry>;
  } {
    const entries: StoredRosterEntry[] = [];
    const inactive = new Set<StoredRosterEntry>();
    const remoteCards = listedRemoteCards(peerUiSnapshot);
    for (const entry of roster.entries()) {
      if (entry.kind === "remote") {
        const key = presentationIdentityKeyOf(entry.identity);
        const lastSeenDay = remoteLastSeenDays.get(key);
        const placement: StoredRosterEntry = {
          kind: "remote",
          hostId: entry.identity.hostId,
          owner: { kind: entry.identity.owner.kind, id: entry.identity.owner.id },
          ...(lastSeenDay === undefined ? {} : { lastSeenDay }),
        };
        entries.push(placement);
        if (remoteCards.get(key)?.active !== true) inactive.add(placement);
        continue;
      }
      const record = entry.record;
      const slot: StoredRosterEntry = {
        slotId: record.slotId,
        ...(record.sessionId !== undefined && isValidNativeSessionId(record.sessionId)
          ? { sessionId: record.sessionId } : {}),
        ...(record.workspace !== undefined && isValidRosterWorkspace(record.workspace) ? { workspace: record.workspace } : {}),
        ...(record.name !== undefined && isValidRosterName(record.name) ? { name: record.name } : {}),
        ...(record.persistence !== undefined ? { persistence: record.persistence } : {}),
        ...(record.backend === undefined ? {} : { backend: record.backend }),
        // Owner-private native restart identity, only on a native slot and only
        // in the exact validated shapes the store accepts.
        ...(isNativeCliBackend(record.backend) && isNativeCliTargetId(record.nativeTargetId)
          ? { nativeTargetId: record.nativeTargetId } : {}),
        ...(isNativeCliBackend(record.backend) && isNativeConversationId(record.nativeConversationId)
          ? { nativeConversationId: record.nativeConversationId } : {}),
        ...(record.backend === "claude" && record.claudeAttachLaunchId !== undefined
          ? { claudeAttachLaunchId: record.claudeAttachLaunchId } : {}),
        // The private title fallback travels only with the exact restorable saved
        // identity it describes: the Claude UUID, its workspace, and its target.
        ...(record.backend === "claude" && isNativeConversationId(record.nativeConversationId)
          && record.workspace !== undefined && isValidRosterWorkspace(record.workspace)
          && isNativeCliTargetId(record.nativeTargetId)
          && record.claudeTitle !== undefined && isValidRosterName(record.claudeTitle)
          ? { claudeTitle: record.claudeTitle } : {}),
      };
      entries.push(slot);
      if (localSlotInactive(record)) inactive.add(slot);
    }
    const localId = localActiveId();
    const activeSlotId = localId !== undefined ? rowSlots.get(localId) : rememberedActiveSlot;
    const active = activeSlotId !== undefined && entries.some((entry) => isLocalRosterEntry(entry) && entry.slotId === activeSlotId)
      ? { activeSlotId }
      : {};
    return { roster: { version: ROSTER_STORE_VERSION, entries, ...active }, inactive };
  }

  /**
   * Announce a full roster (#1292). The header notice stays for as long as
   * anything is left out; the bell and the sidebar notice repeat each time more is.
   */
  function noteRosterOmissions(omissions: RosterOmissions, diagnostics?: ApplicationEvent): void {
    const before = rosterOmissions ?? { inactive: 0, active: 0 };
    if (before.active === omissions.active && before.inactive === omissions.inactive) return;
    if (diagnostics) logApplicationEvent(diagnostics);
    const total = omissions.active + omissions.inactive;
    rosterOmissions = total === 0 ? undefined : omissions;
    if (omissions.active > before.active || total > before.active + before.inactive) {
      sidebar?.showError(rosterLimitMessage(omissions));
      if (terminalStarted && terminal && peerUiSnapshot?.settings?.bellEnabled !== false) {
        try { terminal.write("\x07"); } catch { /* Best-effort attempt only; the notices remain. */ }
      }
    } else {
      sidebar?.updateError(rosterLimitMessage(before), total === 0 ? undefined : rosterLimitMessage(omissions));
    }
    scheduleRedraw();
  }

/**
 * What one roster publication attempt achieved. Only `"persisted"` and
 * `"unchanged"` mean the current state is on disk, less anything the size limits
 * left out and announced; every other member means the in-memory roster moved
 * ahead of what a restart can restore.
 *
 * `"deferred"` is the re-entrant case: a sync is already in progress, so this
 * call queued one and no publication was attempted here.
 */
type RosterPersistOutcome = "persisted" | "unchanged" | "disabled" | "failed" | "deferred";

  /**
   * Publish the roster only when it actually changed. A malformed or unwritable
   * store is never overwritten: persistence stays disabled and the bounded
   * problem is surfaced once instead.
   */
  function persistRoster(): RosterPersistOutcome {
    const handle = hostState;
    if (handle === undefined) return "disabled";
    if (handle.problem !== undefined) {
      if (!rosterProblemNoted && sidebar) {
        rosterProblemNoted = true;
        sidebar.showError(handle.problem);
        scheduleRedraw();
      }
      return "disabled";
    }
    forgetExpiredPlacements();
    const { roster: full, inactive } = buildRosterProjection();
    const { roster: projection, omitted, diagnostics } = fitRosterToLimits(full, inactive);
    noteRosterOmissions(omitted, diagnostics);
    const serialized = JSON.stringify(projection);
    // The durable document already holds exactly this state.
    if (serialized === lastPersistedRoster) {
      refusedRosterSave = undefined;
      // A removed slot that the size limits had left out changes no document (#1292).
      // Without an earlier prune, no read or commit has authorized one yet.
      if (lastPrunedSlotMembership !== undefined) pruneCommittedRosterAssociations();
      return "unchanged";
    }
    return saveRoster(handle, { roster: projection, serialized, attempts: 0 }) ? "persisted" : "failed";
  }

  /**
   * One attempt to save `save`, which replaces any older roster still waiting.
   * A refusal because another process has the file open is tried again shortly,
   * without blocking the interface, and is reported only when it lasts.
   */
  function saveRoster(handle: HostStateHandle, save: NonNullable<typeof refusedRosterSave>): boolean {
    refusedRosterSave = undefined;
    if (handle.persist(save.roster)) {
      lastPersistedRoster = save.serialized;
      pruneCommittedRosterAssociations();
      return true;
    }
    save.attempts += 1;
    if (handle.saveRefused === true && save.attempts < REPLACE_ATTEMPTS) {
      refusedRosterSave = save;
      setTimeout(() => {
        if (refusedRosterSave === save) saveRoster(handle, save);
      }, REPLACE_RETRY_MS);
    } else if (!rosterSaveFailureNoted && sidebar && !shutdownRequested) {
      rosterSaveFailureNoted = true;
      sidebar.showError(ROSTER_SAVE_FAILURE_MESSAGE);
      scheduleRedraw();
    }
    return false;
  }

  /** Keep a message written for the operator; a system error names private paths, so `plain` replaces it. */
  function settingsSaveMessage(error: unknown, plain: string): string {
    return error instanceof Error && typeof (error as NodeJS.ErrnoException).code !== "string" ? error.message : plain;
  }

  /**
   * Run one settings save, and run it again shortly while Windows refuses to
   * replace a file another process has open. The pane stays pending meanwhile.
   * Each attempt reads and checks the stored file afresh. `fail` shows the
   * message in the pane; one whose pane has closed is shown in the sidebar.
   * After shutdown begins only the file matters, and nothing is drawn.
   */
  function saveSettings<T>(pane: string, requestId: number, steps: {
    write(): T;
    apply(saved: T): void;
    message(error: unknown): string;
    fail(message: string): boolean | undefined;
  }): void {
    settingsSaves.set(pane, requestId);
    const attempt = (attempts: number): void => {
      try {
        const saved = steps.write();
        if (!shutdownRequested) steps.apply(saved);
      } catch (error) {
        if (attempts < REPLACE_ATTEMPTS && isRefusedReplace(error)) {
          setTimeout(() => {
            if (settingsSaves.get(pane) === requestId) attempt(attempts + 1);
          }, REPLACE_RETRY_MS);
          return;
        }
        if (shutdownRequested) settingsLostAtExit = true;
        else {
          const message = steps.message(error);
          if (steps.fail(message) === false) sidebar?.showError(message);
        }
      }
      settingsSaves.delete(pane);
      if (!shutdownRequested) scheduleRedraw();
    };
    attempt(1);
  }

  /**
   * Only a positively read or successfully committed roster authorizes removal. A
   * slot the size limits left out of that roster is still this host's, so it is kept.
   */
  function pruneCommittedRosterAssociations(): void {
    const state = hostState;
    const agentDir = sessionSetup?.nativeAgentDir;
    if (state === undefined || state.problem !== undefined || typeof agentDir !== "string" || agentDir === "") return;
    const ids = roster.localRecords().map((record) => record.slotId).sort();
    const membership = JSON.stringify(ids);
    if (lastPrunedSlotMembership === membership) return;
    lastPrunedSlotMembership = membership;
    const generation = ++rosterPruneGeneration;
    const stillCurrent = (): boolean => !shutdownRequested && hostState === state && rosterPruneGeneration === generation;
    void (async () => {
      const retained = new Set(ids);
      await nativeManagedLane?.awaitRemovedSlotHandoffs?.(retained);
      if (stillCurrent()) await pruneNativeManagedAssociations(sessionHostStateDir(agentDir), retained, stillCurrent);
    })().catch(() => {
      if (stillCurrent()) lastPrunedSlotMembership = undefined;
    });
  }

  /**
   * Seed the canonical sequence from the persisted roster observed at open:
   * local records and remote presentation identities in the document's own
   * order, which IS the remembered mixed order.
   */
  function initializeRosterRecords(stored: StoredRoster | undefined): void {
    if (stored !== undefined) {
      for (const entry of stored.entries) {
        if (entry.kind === "remote") {
          const identity = { kind: "remote" as const, hostId: entry.hostId, owner: { kind: entry.owner.kind, id: entry.owner.id } };
          roster.rememberRemote(identity);
          if (entry.lastSeenDay !== undefined) remoteLastSeenDays.set(presentationIdentityKeyOf(identity), entry.lastSeenDay);
          continue;
        }
        if (roster.getLocal(entry.slotId) !== undefined) continue;
        roster.setLocal({
          slotId: entry.slotId,
          ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
          ...(entry.workspace !== undefined ? { workspace: entry.workspace } : {}),
          ...(entry.name !== undefined ? { name: entry.name } : {}),
          ...(entry.persistence !== undefined ? { persistence: entry.persistence } : {}),
          ...(entry.backend !== undefined ? { backend: entry.backend } : {}),
          ...(isNativeCliBackend(entry.backend) && entry.nativeTargetId !== undefined
            ? { nativeTargetId: entry.nativeTargetId } : {}),
          ...(isNativeCliBackend(entry.backend) && entry.nativeConversationId !== undefined
            ? { nativeConversationId: entry.nativeConversationId } : {}),
          ...(entry.claudeAttachLaunchId === undefined ? {} : { claudeAttachLaunchId: entry.claudeAttachLaunchId }),
          ...(entry.claudeTitle === undefined ? {} : { claudeTitle: entry.claudeTitle }),
        });
      }
    }
    rememberedActiveSlot = stored?.activeSlotId;
    // Baseline the published projection so an unchanged roster is never rewritten.
    lastPersistedRoster = JSON.stringify(buildRosterProjection().roster);
    // Entries from before the day was recorded start counting now. That is not in
    // the baseline, so the next save writes it.
    const today = currentDay();
    for (const entry of roster.entries()) {
      if (entry.kind !== "remote") continue;
      const key = presentationIdentityKeyOf(entry.identity);
      if (!remoteLastSeenDays.has(key)) remoteLastSeenDays.set(key, today);
    }
  }

  /**
   * Deliberate removal of one remembered-but-unavailable entry. Only a slot
   * that owns no manager row can be removed here; a live/exited row is removed
   * through its own manager-owned path.
   */
  function removeRosterEntry(slotId: string): void {
    const record = roster.getLocal(slotId);
    if (record === undefined || record.rowId !== undefined) {
      sidebar?.showError(REMOVE_REFUSED_MESSAGE);
      scheduleRedraw();
      return;
    }
    cancelAutoRetry(slotId);
    roster.deleteLocal(slotId);
    if (rememberedActiveSlot === slotId) rememberedActiveSlot = undefined;
    syncRosterAndSchedule();
    reconcileLayout(true);
  }

  /**
   * How one slot's remembered conversation may be reopened now, or why it may not.
   * Startup restoration, automatic rechecks, and every deliberate Resume or Retry
   * decide here, for every backend.
   */
  function decideSlotRestore(
    entry: Pick<RosterRecord, "sessionId" | "workspace" | "persistence" | "backend" | "nativeTargetId"
      | "nativeConversationId" | "claudeAttachLaunchId">,
    catalog: SavedSessionCatalog | undefined,
  ): { readonly createOptions: CreateInstanceOptions | undefined; readonly reason: string; readonly cause: ApplicationEvent["reason"] } {
    let createOptions: CreateInstanceOptions | undefined;
    let cause: ApplicationEvent["reason"] = "unavailable";
    let reason = "This conversation is unavailable";
    const entrySessionId = entry.sessionId;
    // A remembered native row (#277) is restarted only from its OWN remembered
    // exact conversation UUID and its recorded workspace, with the launch target
    // its remembered target id maps to (#493): its backend's default target —
    // a remembered legacy `external:<id>` worker target deliberately restores
    // as base Claude or base Codex, with no lookup of that old entry — re-proved
    // against this host's CURRENT offered catalog. There is no provider file
    // search, no newest-session adoption, and no Pi lookup; anything missing or
    // refused stays a bounded unavailable placeholder and is never served as a
    // Pi session or a fresh conversation.
    if (isNativeCliBackend(entry.backend)) {
      const provider = sessionBackendDisplayLabel(entry.backend);
      const conversationId = entry.nativeConversationId;
      const targetId = entry.nativeTargetId;
      const restoreTargetId = nativeCliRestoreTargetId(entry.backend, targetId);
      const workspace = canonicalExistingDirectory(entry.workspace);
      if (conversationId === undefined || !isNativeConversationId(conversationId)) {
        cause = "missing";
        reason = `This remembered ${provider} session has no known conversation; it was not restarted`;
      } else if (targetId === undefined || !isNativeCliTargetId(targetId)) {
        cause = "no-target";
        reason = `This remembered ${provider} session has no known launch target; it was not restarted`;
      } else if (nativeCliLaunch === undefined) {
        cause = "unsupported";
        reason = `This host cannot start ${provider} sessions; this conversation was not restarted`;
      } else if (restoreTargetId === undefined
        || findRemoteNativeCliTarget(definedNativeCliTargets(), entry.backend, restoreTargetId) === null) {
        cause = "no-target";
        reason = `This conversation's ${provider} launch target is no longer configured; it was not restarted`;
      } else if (workspace === undefined) {
        cause = "storage";
        reason = "This conversation's recorded workspace is unavailable; it was not restarted";
      } else if (entry.backend === "codex" && codexConversationOpen(conversationId)) {
        cause = "conflict";
        reason = "This Codex conversation is already open in this host";
      } else {
        createOptions = {
          workspace,
          backend: entry.backend,
          // Always explicit. The default target is the deliberate #493 mapping
          // of the remembered id, never a fallback for a missing identity.
          nativeCliTarget: restoreTargetId,
          nativeResumeConversationId: conversationId,
          ...(entry.claudeAttachLaunchId === undefined ? {} : { claudeAttachLaunchId: entry.claudeAttachLaunchId }),
        };
      }
      return { createOptions, reason, cause };
    }
    // The remembered workspace is part of the contract: a conversation whose
    // current header resolves elsewhere is never silently launched there.
    const rememberedWorkspace = canonicalExistingDirectory(entry.workspace);
    const matching = entrySessionId === undefined
      ? []
      : (catalog?.rows.filter((row) => row.id === entrySessionId) ?? []);
    const row = matching[0];
    if (entrySessionId === undefined) {
      cause = "missing";
      reason = "This remembered session never reported a conversation; it was not restarted";
    } else if (catalog === undefined) {
      cause = "read-failed";
      reason = "The saved conversation list is unavailable; this conversation was not restarted";
    } else if (matching.length > 1) {
      cause = "conflict";
      reason = "More than one saved conversation matches this session; it was not restarted";
    } else if (row === undefined) {
      cause = catalog.issueCount !== 0 ? "incomplete" : "missing";
      reason = catalog.issueCount !== 0
        ? "The saved conversation list is incomplete; this conversation was not restarted"
        : entry.persistence === "unsaved"
          ? "This conversation was never saved to disk; it was not restarted"
          : "This conversation is no longer saved to disk; it was not restarted";
    } else {
      const admitted = hostService.admitSavedConversation(catalog, row);
      if (admitted.status === "refused") {
        cause = "rejected";
        reason = `This conversation could not be revalidated: ${savedRefusalNotice(admitted.reason)}`;
      } else if (rememberedWorkspace === undefined || rememberedWorkspace !== admitted.admission.workspace) {
        cause = "storage";
        reason = "This conversation's recorded workspace changed; it was not restarted";
      } else {
        createOptions = { workspace: admitted.admission.workspace, savedSession: admitted.admission };
      }
    }
    return { createOptions, reason, cause };
  }

  /**
   * Automatic global roster restoration (issue 331). Every remembered Pi entry is
   * revalidated against a FRESH saved-conversation catalog and restarted only
   * through a new exact branded admission as a NEW independently owned child in
   * the conversation's recorded workspace. Every remembered native entry (#277)
   * is restarted only when it remembers one exact provider conversation UUID and
   * a launch target id that maps to its backend's default target (#493: the
   * default itself, or a legacy `external:<id>` worker target, which is
   * deliberately restored as base Claude or base Codex without consulting that
   * entry), that default is in this host's CURRENT offered catalog, and its
   * recorded workspace still exists: it then becomes a NEW independently owned
   * child asked to resume exactly that conversation, which its own run must still
   * prove. No conversation is adopted or guessed; an entry that cannot be
   * restarted stays visible as a bounded error row and never starts a fresh
   * session.
   */
  async function restorePersistedRoster(): Promise<void> {
    const handle = hostState;
    const activeManager = manager;
    const activeSidebar = sidebar;
    const stored = handle?.roster;
    if (handle === undefined || activeManager === undefined || activeSidebar === undefined) return;
    if (handle.problem !== undefined) return; // surfaced truthfully by persistRoster
    // Restoration is this host's LOCAL authority: a remembered remote card holds
    // a position in the same order but is never started, adopted, or revalidated
    // here, so it takes no part in this pass.
    const remembered = stored === undefined ? [] : stored.entries.filter(isLocalRosterEntry);
    if (remembered.length === 0) return;
    // Automatic activation is fenced by the deliberate-action generation, not by
    // the current content target alone: a user who activates and then clears/removes a
    // row during a slow restore must not have the remembered sibling activated
    // afterwards. The startup fence is absolute — any deliberate action at all,
    // including one received while keyboard negotiation is still settling,
    // invalidates the automatic activation.
    const generationAtStart = 0;
    const agentDir = sessionSetup?.nativeAgentDir;
    const activePi = pi;
    const controller = new AbortController();
    restoreAbort = controller;
    let catalog: SavedSessionCatalog | undefined;
    // A remembered native slot has no Pi conversation to look for (#277), so a
    // roster made ONLY of native slots never starts the Pi saved-conversation
    // scan at all: its restorations and placeholders never read unrelated Pi
    // history. As soon as one remembered slot could be a Pi conversation, the
    // existing single catalog snapshot is taken exactly as before.
    const needsPiCatalog = remembered.some((entry) => !isNativeCliBackend(entry.backend));
    if (needsPiCatalog
      && typeof agentDir === "string" && agentDir !== "" && activePi !== undefined && activePi.file && activePi.version) {
      try {
        catalog = await dependencies.listSavedCatalog({
          agentDir,
          piExecutable: activePi.file,
          expectedPiVersion: activePi.version,
          signal: controller.signal,
        });
      } catch {
        catalog = undefined;
      }
    }
    if (controller.signal.aborted || shutdownRequested || manager !== activeManager) return;
    // Decide every entry synchronously from this one catalog snapshot, minting
    // each branded admission BEFORE any row is created: a later listing, a
    // catalog revision bump, or a concurrent user action can never invalidate an
    // admission half-way through restoration.
    const decisions = remembered.map((entry) => ({ entry, ...decideSlotRestore(entry, catalog) }));
    let initialActiveRowId: string | undefined;
    for (const decided of decisions) {
      if (shutdownRequested || manager !== activeManager) return;
      // A native slot needs no listing, and an earlier one may have opened its conversation since.
      const decision = isNativeCliBackend(decided.entry.backend)
        ? { entry: decided.entry, ...decideSlotRestore(decided.entry, undefined) } : decided;
      const slotId = decision.entry.slotId;
      const record = roster.getLocal(slotId);
      if (record === undefined) continue;
      const restore = { event: "session.restore", correlationId: slotId, backend: decision.entry.backend ?? "pi",
        conversationId: decision.entry.nativeConversationId ?? decision.entry.sessionId } as const;
      if (decision.createOptions === undefined) {
        logApplicationEvent({ ...restore, level: "warn", outcome: "skipped", reason: decision.cause });
        record.rowId = undefined;
        record.unavailableReason = decision.reason;
        scheduleAutoRetry(slotId);
        continue;
      }
      // Memory only: this slot's next row reopens a saved conversation, so its
      // settlement before proof is presented as unavailable, not as a plain exit.
      record.restoreAttempted = true;
      const started = performance.now();
      logApplicationEvent({ ...restore, outcome: "started" });
      const createOptions = decision.createOptions;
      // #953: ONLY this automatic restoration of one exact remembered Claude
      // conversation opts into the bounded startup-restore wait, and it carries
      // nothing but a one-shot notice. A deliberate start, a manual Retry, a
      // Codex or Pi entry, and every blocked or ambiguous decision above are
      // untouched. The notice changes this row's PRESENTATION and nothing else:
      // the same managed row keeps the same launch owner.
      let waiting: { readonly notice: Promise<void>; readonly settle: () => void } | undefined;
      if (createOptions.backend === "claude" && createOptions.nativeResumeConversationId !== undefined) {
        let settle: () => void = () => undefined;
        const notice = new Promise<void>((fulfill) => { settle = fulfill; });
        waiting = { notice, settle };
        createOptions.claudeRestoreWait = {
          onConfigBackoff: settle, // Yield without claiming Claude still has the conversation open.
          onWaiting: () => {
            const live = roster.getLocal(slotId);
            if (live === undefined || shutdownRequested || manager !== activeManager) {
              settle();
              return;
            }
            logApplicationEvent({ ...restore, sessionId: live.rowId, outcome: "deferred", current: "waiting", reason: "restore" });
            live.restoreWaiting = true;
            settle();
            // Only this one row's drawn state changed; it keeps its position,
            // its id, and the current selection.
            syncRosterAndSchedule();
          },
        };
      }
      // Clearing the presentation fact and drawing the settled row is the same
      // one path whether the launch settles while this loop waits or long after
      // it has moved on, and it never touches the active selection.
      const clearWaiting = (): void => {
        const live = roster.getLocal(slotId);
        if (live === undefined || live.restoreWaiting === undefined) return;
        live.restoreWaiting = undefined;
        syncRosterAndSchedule();
      };
      adoptingSlot = slotId;
      let created: Promise<string>;
      try {
        // Restoration creates on the same single manager the owning-host service
        // opened: the slot-adoption window has to wrap the synchronous stretch of
        // the create call itself, so this path cannot use the async start path.
        created = activeManager.create(createOptions);
        if (slotId === stored?.activeSlotId) initialActiveRowId = record.rowId;
      } finally {
        adoptingSlot = undefined;
      }
      // A refused or unproved restore is retried later, never holding up this loop.
      scheduleAutoRetry(slotId);
      // The launch is observed from this instant, whether or not this loop is
      // still standing here for it: a waiting row's eventual outcome updates
      // only its own row.
      const settled = created.then(
        (sessionId) => {
          // Creation settled; this is not proof of the provider's conversation identity.
          logApplicationEvent({ ...restore, sessionId, outcome: "accepted", durationMs: performance.now() - started });
          clearWaiting();
          return "settled" as const;
        },
        () => {
          const live = roster.getLocal(slotId);
          logApplicationEvent({ ...restore, sessionId: live?.rowId, level: "error", outcome: "failed", reason: "launch",
            durationMs: performance.now() - started });
          if (live !== undefined && live.rowId === undefined) {
            live.unavailableReason = "This conversation could not be started; it was not replaced";
          }
          clearWaiting();
          return "failed" as const;
        },
      );
      if (waiting === undefined) {
        await settled;
        continue;
      }
      // Advance the rest of the roster while this row waits on an interactive
      // session or backs off after a config change. Keep observing its outcome.
      await Promise.race([settled, waiting.notice]);
    }
    if (shutdownRequested || manager !== activeManager) return;
    // Only the remembered entry's initial row can become active at startup.
    // A retry may replace it while a later row is pending, and deliberate
    // input still takes precedence over startup activation.
    if (deliberateActionGeneration === generationAtStart) {
      const activeSlot = stored?.activeSlotId;
      const activeRecord = activeSlot === undefined ? undefined : roster.getLocal(activeSlot);
      if (initialActiveRowId !== undefined && activeRecord?.rowId === initialActiveRowId) {
        contentTarget = { kind: "local", id: activeRecord.rowId };
        rememberedActiveSlot = activeRecord.slotId;
        reconcileLayout(true);
      }
    }
    syncRosterAndSchedule();
  }

  function syncRosterAndSchedule(content = false): RosterPersistOutcome {
    if (!manager || !sidebar || shutdownRequested) return "disabled";
    if (rosterSyncInProgress) {
      if (!rosterSyncQueued) {
        rosterSyncQueued = true;
        queueMicrotask(() => {
          rosterSyncQueued = false;
          syncRosterAndSchedule();
        });
      }
      return "deferred";
    }
    rosterSyncInProgress = true;
    let outcome: RosterPersistOutcome = "failed";
    try {
      views = manager.list().filter((view) => !removedExitedIds.has(view.id));
      adoptRosterViews(views);
      const localId = localActiveId();
      if (localId !== undefined && !views.some((view) => view.id === localId)) {
        contentTarget = undefined;
        contentSelectionGeneration += 1;
        rememberedActiveSlot = undefined;
        // The manager already retired every surface on that row; re-state the
        // local view so it displays nothing rather than a vanished row. A remote
        // target is never cleared by local roster activity.
        localViewerDirty = true;
      }
      // View-only observer: the sidebar's white title highlight follows the
      // actual content owner — a local row or one exact remote owner — and is
      // cleared here when that local owner row is gone, so a sibling is never
      // falsely highlighted. It never changes activation or ownership.
      sidebar.setActiveMainOwnerKey(contentTarget);
      sidebar.updateItems(currentRosterItems());
      outcome = persistRoster();
      pointer.syncCapture();
      if (content) scheduleContentRedraw();
      else scheduleRedraw();
    } catch {
      requestShutdown(true);
    } finally {
      rosterSyncInProgress = false;
    }
    publishRecoveryChanges();
    return outcome;
  }

  /**
   * A slot's recovery facts are this host's own, so a change in them alone reaches
   * inventory watchers only when this host says so.
   */
  function publishRecoveryChanges(): void {
    const byRow = new Map(views.map((view) => [view.id, view]));
    const facts = JSON.stringify(roster.localRecords().flatMap((record) => {
      const view = record.rowId === undefined ? undefined : byRow.get(record.rowId);
      const fact = view !== undefined ? rowRecovery(record, view)
        : record.unavailableReason !== undefined && savedIdentity(record) !== undefined
          ? { action: "retry", reason: record.unavailableReason } : undefined;
      return fact === undefined ? [] : [[record.slotId, view?.id, fact.action, fact.reason]];
    }));
    if (facts === publishedRecovery) return;
    publishedRecovery = facts;
    hostService.notifyRosterAuthorityChange();
  }

  /**
   * Restate this host's local viewing surface on the one manager (#474): which
   * session it displays (possibly none) and how wide its native pane is. Only
   * the addressed session can be resized by this; a background session nobody
   * displays keeps its last size, and `adoptAsInitialGeometry` alone changes the
   * initial-sizing rule for sessions created later.
   */
  function localViewerNeedsSync(pane: HostPaneRect): boolean {
    if (localViewerDirty) return true;
    const localId = localActiveId();
    if (localViewerState === undefined) return localId !== undefined;
    return localViewerState.target !== localId
      || localViewerState.cols !== pane.cols
      || localViewerState.rows !== pane.rows;
  }

  function syncLocalViewerGeometry(pane: HostPaneRect, adoptAsInitialGeometry: boolean): void {
    if (!manager) return;
    if (adoptAsInitialGeometry) hostService.setInitialGeometry(pane.cols, pane.rows);
    if (localViewerId === undefined) {
      const opened = hostService.openViewer();
      if (opened === undefined) return;
      localViewerId = opened.viewerId;
    }
    const result = hostService.updateViewer(localViewerId, {
      sessionId: localActiveId() ?? null,
      cols: pane.cols,
      rows: pane.rows,
    });
    // What this host asked for, whether or not the manager accepted it: an
    // exited or errored row stays refused rather than retried on every redraw.
    localViewerState = { target: localActiveId(), cols: pane.cols, rows: pane.rows };
    if (result.applied) {
      localViewerDirty = false;
      return;
    }
    if (result.reason === "unknown-viewer") {
      // The manager no longer has this surface (its row finished or teardown
      // began). Nothing is retried blindly; a later deliberate selection or
      // layout change registers a fresh surface.
      localViewerId = undefined;
      localViewerState = undefined;
      localViewerDirty = false;
      return;
    }
    // `unknown-session` is the truthful current answer (the displayed row
    // exited or errored), and `invalid-geometry` cannot come from a computed
    // pane. Either way the manager's own facts stand.
    localViewerDirty = false;
  }

  /**
   * The manager's canonical size for one row, or nothing when the row, the
   * dimensions, or the read itself is unusable (#474). A missing fact is never
   * replaced with a guessed size.
   */
  function canonicalGeometryStamp(id: string): CanonicalSessionGeometry | undefined {
    const geometry: SessionGeometry | undefined = hostService.readSessionGeometry(id);
    if (geometry === undefined) return undefined;
    if (!Number.isSafeInteger(geometry.cols) || !Number.isSafeInteger(geometry.rows)
      || !Number.isSafeInteger(geometry.revision)
      || geometry.cols < 1 || geometry.rows < 1) return undefined;
    return { cols: geometry.cols, rows: geometry.rows, revision: geometry.revision };
  }

  /**
   * Positional native input and native clipboard requests are authorized only
   * against the content the display actually committed for that row (#474):
   *
   * - the written frame and the latest render agree on one owner, one native pane,
   *   and one drawn content rectangle, so nothing is authorized against a frame
   *   that was never written;
   * - the manager's current canonical size and revision still match the ones that
   *   drawn content came from, so a resize queued behind writer backpressure
   *   authorizes neither its newly exposed padding nor its not-yet-drawn size;
   * - no form or actually drawn sidebar overlay covers the native pane. An
   *   overlay-capable layout with Main focused draws no sidebar rectangle, so it
   *   covers nothing and native input keeps its ordinary path.
   *
   * The returned rectangle is the drawn content, never the containing pane: cells
   * of a padded pane belong to the host, not the child. `undefined` refuses
   * positional work outright; keyboard and paste input claims no cell and is
   * unaffected.
   */
  function nativeInputAuthority(id: string): HostPaneRect | undefined {
    const { written: shown, latest } = pointer.evidence();
    if (layout === undefined || shown === undefined || latest === undefined) return undefined;
    // Coverage, not overlay capability: a narrow layout keeps `sidebarOverlay`
    // set while Main is focused, but draws no sidebar rectangle there, and Main
    // owns the whole content pane. Only a layout that actually paints something
    // over the native pane refuses positional authority — and the written and
    // latest layouts both count, so uncovering Main cannot authorize input before
    // its uncovered frame has been written.
    const covered = (value: HostLayout): boolean => value.form !== undefined
      || (value.sidebarOverlay && value.sidebar !== undefined);
    if (covered(layout) || covered(shown.layout) || covered(latest.layout)) return undefined;
    if (shown.nativeOwnerId !== id || latest.nativeOwnerId !== id) return undefined;
    if (!samePaneGeometry(shown.layout.native, layout.native)
      || !samePaneGeometry(latest.layout.native, layout.native)) return undefined;
    const drawn = shown.nativeContent;
    if (drawn === undefined || !samePaneGeometry(drawn, latest.nativeContent)) return undefined;
    const current = canonicalGeometryStamp(id);
    if (current === undefined
      || shown.nativeGeometry === undefined || latest.nativeGeometry === undefined
      || !sameCanonicalGeometry(shown.nativeGeometry, current)
      || !sameCanonicalGeometry(latest.nativeGeometry, current)) return undefined;
    return drawn;
  }

  /**
   * The ONE actual-written remote native IO receipt, but only while every
   * independent current fact still proves it.
   *
   * Called synchronously for EVERY protected input write (and re-checked by the
   * coordinator/client after each caller callback), so nothing cached, queued, or
   * descriptor-shaped can authorize a write. It deliberately re-reads:
   *
   * - the started/not-shutting-down/not-handed-off terminal state;
   * - CURRENT, WRITTEN, and latest-candidate Main focus, and whether each of those
   *   layouts actually paints a form or sidebar rectangle over the native pane;
   *   the same native pane geometry and drawn content rectangle must agree, so a
   *   pending resize, an undrawn layout, or an uncovering frame refuses input until
   *   its own frame is written;
   * - the deliberate remote target, which must still be the written receipt's own
   *   host, owner run, row, and selection generation;
   * - the caller's expected source (the whole tuple, epoch, geometry revision,
   *   viewer revision, and host commitment), which must BE the written one;
   * - the CURRENT accepted viewport, whose retained source must still be that
   *   exact source (ordinary text output with fresh snapshots and sequences is
   *   fine), plus the requested input modes when this is an input proof;
   * - the coordinator's own descriptive target, compared field by field as an
   *   independent second opinion; it never selects or rewrites anything.
   *
   * No manager, owner-local row, `localActiveId`, local clipboard route, native
   * input authority, last-input/dispatch counter, or history participates.
   */
  function currentWrittenRemoteNativeInput(expected: {
    readonly hostId: string;
    readonly selectionGeneration: number;
    readonly subscriptionId: string;
    readonly source: NativeIoInputSource;
    readonly inputModes?: TerminalInputModes;
  }): WrittenRemoteNativeInput | undefined {
    if (!nativeIoBridgeEnabled || shutdownRequested || externalEditorActive) return undefined;
    if (terminal === undefined || !terminalStarted || sidebar === undefined) return undefined;
    if (sidebar.focus !== "main") return undefined;
    const { written: shown, latest } = pointer.evidence();
    const currentLayout = layout;
    if (shown === undefined || latest === undefined || currentLayout === undefined) return undefined;
    const receipt = shown.nativeInput;
    if (receipt === undefined) return undefined;
    // A resize (even one that returns to the original dimensions before anything
    // is repainted) revokes the written receipt until a post-resize frame is
    // actually written.
    if (receipt.resizeEpoch !== remoteInputEpoch) return undefined;
    // This viewer's remote input/copy preference must be ON right now, and still
    // the exact preference generation the written frame was composed under: Off
    // refuses, and an Off -> On return never revives a receipt written before it.
    const policy = enabledViewerInputPolicy();
    if (policy === undefined || receipt.policyGeneration !== policy.generation) return undefined;
    // Physical Main focus on the actually written frame AND on the latest candidate.
    if (shown.focus !== "main" || latest.focus !== "main") return undefined;
    // Actual coverage, not overlay capability: an overlay-capable layout with Main
    // focused paints no sidebar rectangle and covers nothing.
    const covered = (value: HostLayout): boolean => value.form !== undefined
      || (value.sidebarOverlay && value.sidebar !== undefined);
    if (covered(currentLayout) || covered(shown.layout) || covered(latest.layout)) return undefined;
    if (!samePaneGeometry(shown.layout.native, currentLayout.native)
      || !samePaneGeometry(latest.layout.native, currentLayout.native)) return undefined;
    // The written receipt's rectangle is exactly what THIS pane draws for that same
    // canonical geometry, so a moved/resized pane or a new frame size cannot reuse
    // an old rectangle's coordinates.
    if (!samePaneGeometry(receipt.nativeContent, {
      column: currentLayout.native.column,
      row: currentLayout.native.row,
      cols: receipt.geometry.cols,
      rows: receipt.geometry.rows,
    })) return undefined;
    // The deliberate target is the written receipt's own target, exactly.
    const target = contentTarget;
    if (target === undefined || target.kind !== "remote" || target.hostRunId === null) return undefined;
    if (target.hostId !== receipt.hostId || target.hostRunId !== receipt.hostRunId
      || target.rowId !== receipt.rowId) return undefined;
    if (receipt.selectionGeneration !== contentSelectionGeneration) return undefined;
    if (shown.contentSource?.startsWith("remote|") !== true) return undefined;
    // The caller's expected target must BE the written receipt.
    if (expected.hostId !== receipt.hostId
      || expected.selectionGeneration !== receipt.selectionGeneration
      || expected.subscriptionId !== receipt.subscriptionId
      || !nativeIoSourceEquals(expected.source, receipt.source)) return undefined;
    if (expected.inputModes !== undefined && !sameTerminalInputModes(expected.inputModes, receipt.inputModes)) {
      return undefined;
    }
    // The currently published view must still carry this exact written source (and
    // the same modes for input). Its publish sequence and snapshot object are never
    // compared, so ordinary output never stalls typing or held input.
    const view = currentRemoteContentView();
    if (view === undefined || view.inputSource === undefined || view.inputModes === undefined) return undefined;
    if (view.subscriptionId !== receipt.subscriptionId) return undefined;
    if (!nativeIoSourceEquals(view.inputSource, receipt.source)) return undefined;
    if (expected.inputModes !== undefined && !sameTerminalInputModes(view.inputModes, receipt.inputModes)) {
      return undefined;
    }
    // The coordinator's own description is an independent comparison only.
    const content = contentController();
    if (content === undefined || typeof content.readNativeInputTarget !== "function") return undefined;
    const described = content.readNativeInputTarget();
    if (described === undefined) return undefined;
    if (described.hostId !== receipt.hostId
      || described.selectionGeneration !== receipt.selectionGeneration
      || described.subscriptionId !== receipt.subscriptionId
      || !nativeIoSourceEquals(described.source, receipt.source)) return undefined;
    // Modes are freshness evidence for INPUT only; a copy is text, so it never
    // gains a per-input-mode history or dispatch counter of its own.
    if (expected.inputModes !== undefined && !sameTerminalInputModes(described.inputModes, receipt.inputModes)) {
      return undefined;
    }
    return receipt;
  }

  /** The existing sidebar's brief, sanitized, non-modal notice slot. */
  function showRemoteInputNotice(message: string): void {
    // One fixed slot, no per-input history, no dialog, no retry, no focus change.
    // The sidebar carries it whenever its pane is drawn; the composed header
    // carries the same slot whenever no sidebar pane is drawn (hidden sidebar or
    // narrow Main), so a refusal is never invisible.
    remoteInputNotice = message;
    sidebar?.showError(message);
    scheduleRedraw();
  }

  /**
   * #1215: a confirmed Save on THIS host, from its own editor or a paired one,
   * changed the Primary evidence method. Every live review lane hears it now; the
   * Save never waits for them. Their warnings go to this host's own notice slot
   * only (the sidebar, or the header while no sidebar pane is drawn), never into
   * a session's input or a model's context.
   */
  function handlePrimaryEvidenceMethodSaved(saved: ReviewGateConfig): void {
    const warnings = new Set<string>();
    nativeReviewLane?.notifyEvidenceSettings(saved, (reported) => {
      for (const warning of reported) warnings.add(warning);
      if (shutdownRequested) return;
      // The slot is bounded, so the count leads: sessions that warned alike share
      // one line, and a cut list still says how many there were.
      const text = [...warnings].join(" ");
      showRemoteInputNotice(warnings.size > 1 ? `${warnings.size} review evidence warnings: ${text}` : text);
    });
  }

  /**
   * One brief fixed notice when THIS viewer's saved remote input/copy preference
   * is known Off: nothing is submitted, and nothing about the connection, owner,
   * Hosting/Auto, or any other viewer changes. True when the attempt was refused.
   */
  function refuseWhileViewerInputOff(): boolean {
    if (readViewerInputPolicy()?.enabled !== false) return false;
    showRemoteInputNotice(REMOTE_INPUT_VIEWER_OFF_MESSAGE);
    return true;
  }

  /**
   * Submit ONE caller-normalized remote input against the actual-written receipt.
   *
   * Only a local refusal (before any submission) may say nothing was sent. Once
   * the delegate was invoked, a rejection, a malformed result, or an explicit
   * `unknown` is reported as UNCERTAIN — never as nothing sent, success, or an
   * executed command. Nothing is retried, replayed, reconnected, re-granted,
   * queued for a later frame, or handed to a local row.
   */
  function submitRemoteNativeInput(kind: NativeIoInputKind, text: string): void {
    try {
      if (!nativeIoBridgeEnabled) return;
      if (refuseWhileViewerInputOff()) return;
      const written = pointer.evidence().written?.nativeInput;
      if (written === undefined) {
        showRemoteInputNotice(REMOTE_INPUT_NOT_SENT_MESSAGE);
        return;
      }
      const expected = {
        hostId: written.hostId,
        selectionGeneration: written.selectionGeneration,
        subscriptionId: written.subscriptionId,
        source: written.source,
        inputModes: written.inputModes,
      };
      if (currentWrittenRemoteNativeInput(expected) === undefined) {
        showRemoteInputNotice(REMOTE_INPUT_NOT_SENT_MESSAGE);
        return;
      }
      const content = contentController();
      if (content === undefined || typeof content.sendNativeInput !== "function") {
        // An older/display-only controller offers no native capability: a fixed
        // refusal, never a local fallback.
        showRemoteInputNotice(REMOTE_INPUT_NOT_SENT_MESSAGE);
        return;
      }
      const request: PeerNativeInputRequest = { ...expected, kind, text };
      let pending: Promise<NativeInputSendResult> | undefined;
      try {
        pending = content.sendNativeInput(request);
      } catch {
        // The delegate was invoked and its outcome is unknowable.
        showRemoteInputNotice(REMOTE_INPUT_UNCERTAIN_MESSAGE);
        return;
      }
      if (pending === undefined) {
        // A controller that produced no outcome told us nothing about the wire.
        showRemoteInputNotice(REMOTE_INPUT_UNCERTAIN_MESSAGE);
        return;
      }
      // This covers keyboard, paste, and pointer submissions alike: the owner's
      // echo returns on the remote viewport after a round trip, so the next local
      // frame is taken promptly for the window instead of waiting out the interval.
      writer?.expedite?.(REMOTE_INPUT_EXPEDITE_MS);
      // One truthful settlement: only a fixed `not-sent` may say nothing was sent;
      // `unknown`, a rejection, or no recognizable outcome stays UNCERTAIN.
      const settle = (result: NativeInputSendResult | undefined): void => {
        try {
          if (result === undefined) {
            showRemoteInputNotice(REMOTE_INPUT_UNCERTAIN_MESSAGE);
          } else if (result.status === "submitted") {
            // Local transport return only: never claimed as processed or executed.
          } else if (result.status === "not-sent") {
            // Presentation only, and only for THIS viewer's own pending-operation
            // (backpressure) bound: the endpoint refused the logical operation before
            // any transport write, so the input stays unsent, nothing is retried or
            // replayed, no success is claimed, and no NEW notice is raised. A notice
            // from an earlier refusal or uncertain handoff is left exactly as drawn.
            // Every other `not-sent` reason — and any unrecognized reason, unknown
            // outcome, rejection, or throw — keeps its existing visible notice.
            if (result.reason === "busy") return;
            showRemoteInputNotice(result.reason === "too-large"
              ? REMOTE_INPUT_PASTE_TOO_LARGE_MESSAGE
              : REMOTE_INPUT_NOT_SENT_MESSAGE);
          } else {
            showRemoteInputNotice(REMOTE_INPUT_UNCERTAIN_MESSAGE);
          }
        } catch {
          // A notice failure never becomes an unhandled rejection.
        }
      };
      void Promise.resolve(pending).then((result) => settle(result), () => settle(undefined));
    } catch {
      // Containment only: routing must never take down the host.
      showRemoteInputNotice(REMOTE_INPUT_NOT_SENT_MESSAGE);
    }
  }

  /**
   * ONE keyboard or paste packet for the selected remote owner.
   *
   * Keyboard text is the existing source normalization under the ACTUAL public
   * `ProcessTerminal.kittyProtocolActive` value; the owner translates once for its
   * own native modes. A complete bracketed paste contributes only its exact outer
   * brackets' TEXTBODY, refused whole above the decoded 1 MiB text bound (never
   * truncated, and never an image or clipboard payload). An incomplete packet is
   * never handed to the owner.
   */
  function routeRemoteForward(data: string): void {
    try {
      if (!nativeIoBridgeEnabled || terminal === undefined) return;
      if (refuseWhileViewerInputOff()) return;
      if (data.startsWith(BRACKETED_PASTE_START)) {
        if (!data.endsWith(BRACKETED_PASTE_END)
          || data.length < BRACKETED_PASTE_START.length + BRACKETED_PASTE_END.length) return;
        const body = data.slice(BRACKETED_PASTE_START.length, data.length - BRACKETED_PASTE_END.length);
        if (Buffer.byteLength(body, "utf8") > NATIVE_TEXT_PASTE_MAX_BYTES) {
          showRemoteInputNotice(REMOTE_INPUT_PASTE_TOO_LARGE_MESSAGE);
          return;
        }
        submitRemoteNativeInput("paste", body);
        return;
      }
      submitRemoteNativeInput("keyboard", normalizeNativeSourceInput(data, terminal.kittyProtocolActive));
    } catch {
      showRemoteInputNotice(REMOTE_INPUT_NOT_SENT_MESSAGE);
    }
  }

  /**
   * ONE native pointer packet for the selected remote owner, mapped from the
   * screen cell into the written content rectangle's own content coordinates.
   *
   * A packet in the pane's padding claims no content cell and is dropped without
   * a submission. The emitted form is one canonical SGR report with the observed
   * button/modifiers/release preserved; raw terminal coordinates, raw X10 bytes,
   * and image payloads are never forwarded. The owner maps this SGR report to its
   * own actual mouse modes (including legacy X10).
   */
  function routeRemoteMouseInput(mouse: ParsedMouseInput): void {
    try {
      if (!nativeIoBridgeEnabled) return;
      if (refuseWhileViewerInputOff()) return;
      const written = pointer.evidence().written?.nativeInput;
      if (written === undefined) {
        showRemoteInputNotice(REMOTE_INPUT_NOT_SENT_MESSAGE);
        return;
      }
      const drawn = written.nativeContent;
      if (mouse.x < drawn.column || mouse.x >= drawn.column + drawn.cols
        || mouse.y < drawn.row || mouse.y >= drawn.row + drawn.rows) {
        // Padding belongs to the host: no content cell was claimed, so nothing is
        // submitted and no input notice is raised for a mere pointer position.
        return;
      }
      const localX = mouse.x - drawn.column;
      const localY = mouse.y - drawn.row;
      submitRemoteNativeInput("mouse",
        `\x1b[<${mouse.button};${localX + 1};${localY + 1}${mouse.release ? "m" : "M"}`);
    } catch {
      showRemoteInputNotice(REMOTE_INPUT_NOT_SENT_MESSAGE);
    }
  }

  /**
   * The coordinator's dynamic per-write proof. It is deliberately stateless: every
   * call re-evaluates the current written receipt, focus, coverage, geometry,
   * source, modes, and the coordinator's own description. Anything but an
   * independent `true` (including a throw) refuses the write.
   */
  function authorizeRemoteNativeInput(target: PeerNativeInputTarget): boolean {
    try {
      return currentWrittenRemoteNativeInput({
        hostId: target.hostId,
        selectionGeneration: target.selectionGeneration,
        subscriptionId: target.subscriptionId,
        source: target.source,
        inputModes: target.inputModes,
      }) !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * The coordinator's copy callback: emit the EXISTING outer OSC 52 form for this
   * initiating viewer's own written, uncovered, Main-focused remote source only.
   *
   * The copy arrives after the coordinator has already proved its current selected
   * endpoint and exact source; Main independently re-proves the same facts here.
   * Copies are not input: no input modes, dispatch order, per-input history, or
   * last-input counter participates, so an asynchronously later copy from an
   * earlier input is still delivered when it belongs to the same current scope.
   * Nothing is broadcast, relayed raw, written to the owner/local clipboard route,
   * or replayed after the source moves. While this viewer's remote input/copy
   * preference is Off no clipboard write is requested; nothing owner-side is
   * cancelled by that, and an older copy is not fenced out by a newer dispatch.
   */
  function handleRemoteNativeCopy(receipt: PeerNativeCopyReceipt): void {
    try {
      if (!nativeIoBridgeEnabled || terminal === undefined) return;
      const source = receipt.source;
      const event = receipt.event;
      // Validate the producer's own facts against the source it rode with. Two
      // families never mix: a Pi conversation copy names the same conversation twice,
      // while a hosted provider TEXT copy names that row's recorded backend and carries
      // no tuple at all (and none is invented here).
      if (source === null || typeof source !== "object" || event === null || typeof event !== "object") return;
      if (isNativeIoNativeCliSource(source)) {
        // A hosted provider TEXT copy names that row's recorded backend and carries no
        // tuple at all; the two must agree, and none is invented here.
        if (!isNativeIoNativeCliCopyEvent(event) || event.backend !== source.backend) return;
      } else if (isNativeIoNativeCliCopyEvent(event)) {
        // The two families never mix on one frame.
        return;
      } else if (event.sessionId !== source.nativeSession.sessionId
        || event.sessionEpoch !== source.nativeSession.epoch) {
        return;
      }
      if (currentWrittenRemoteNativeInput({
        hostId: receipt.hostId,
        selectionGeneration: receipt.selectionGeneration,
        subscriptionId: receipt.subscriptionId,
        source,
      }) === undefined) return;
      if (event.kind === "unavailable") {
        // The eligible owner's own authenticated producer could not forward a
        // copy. Only a fixed diagnostic code is recorded; no success is claimed.
        clipboardDiagnostics.note(source.sessionId, event.reason === "unsupported-runtime"
          ? "clipboard-unsupported-runtime"
          : "clipboard-provenance-unavailable");
        return;
      }
      const encoded = event.encoded;
      // The client already validated and assembled the whole encoded payload under
      // this unchanged producer bound; it is carried here in full, never shrunk.
      if (typeof encoded !== "string" || encoded.length === 0
        || encoded.length > NATIVE_COPY_MAX_ENCODED_CHARS) return;
      try {
        terminal.write(`\x1b]52;c;${encoded}\x07`);
      } catch {
        // Never the exception text, payload, or stack: a fixed code only.
        clipboardDiagnostics.note(source.sessionId, "clipboard-terminal-write-failed");
      }
    } catch {
      // Containment only; a copy failure never escapes into the coordinator.
    }
  }

  function reconcileLayout(resizeChildren: boolean): void {
    if (!terminal || !sidebar || shutdownRequested) return;
    try {
      const cols = clampDimension(terminal.columns, 80);
      const rows = clampDimension(terminal.rows, 24);
      const next = currentHostLayout(cols, rows);
      // Abandons any held gesture this layout no longer draws.
      pointer.layoutChanging(next, "reconcile");
      layout = next;
      features.layoutChanged(next);
      const changed = next.native.cols !== lastNativeCols || next.native.rows !== lastNativeRows;
      if (manager && !resizeInProgress && (resizeChildren || localViewerNeedsSync(next.native))) {
        resizeInProgress = true;
        try {
          syncLocalViewerGeometry(next.native, resizeChildren && changed);
          if (resizeChildren) {
            lastNativeCols = next.native.cols;
            lastNativeRows = next.native.rows;
          }
        } finally {
          resizeInProgress = false;
        }
      } else if (lastNativeCols === undefined || lastNativeRows === undefined) {
        lastNativeCols = next.native.cols;
        lastNativeRows = next.native.rows;
      }
      // One deduped newest viewport for the selected remote stream. The pane is
      // only this viewer's request; what is displayed stays the owner's own
      // canonical frame geometry.
      syncRemoteContentViewport(next.native);
      pointer.syncCapture();
      scheduleRedraw();
    } catch {
      requestShutdown(true);
    }
  }

  /**
   * The owner's own "this row is the actually-shown, uncovered, focused Main
   * surface right now" proof, shared by the Pi copy route and the hosted provider
   * copy route. Stale, sibling, hidden, unfocused, covered, form, changed-geometry,
   * and shutting-down states all refuse; nothing here claims anything about the
   * producer, only about what this terminal currently displays.
   */
  function nativeClipboardMainGuards(id: string): boolean {
    const { written: shown, latest } = pointer.evidence();
    return terminal !== undefined && terminalStarted && !shutdownRequested && !externalEditorActive
      && sidebar?.focus === "main" && localActiveId() === id && layout !== undefined
      && layout.form === undefined
      && shown?.focus === "main" && latest?.focus === "main"
      && shown.nativeOwnerId === id && latest.nativeOwnerId === id
      && shown.layout.form === undefined
      && shown.layout.cols === layout.cols && shown.layout.rows === layout.rows
      && latest.layout.cols === layout.cols && latest.layout.rows === layout.rows
      && samePaneGeometry(shown.layout.native, layout.native) && samePaneGeometry(latest.layout.native, layout.native)
      // Use the same actual-coverage and written-owner/geometry authority as
      // positional input. Overlay capability alone does not cover Main: the gate
      // checks current, shown, and latest layouts so an actual overlay or an
      // undrawn uncovering/geometry transition cannot authorize a copy (#474).
      // Padding stays host-owned; valid fully drawn child content stays eligible.
      && nativeInputAuthority(id) !== undefined;
  }

  function routeNativeClipboard(id: string, event: NativeClipboardEvent): void {
    const view = views.find((row) => row.id === id);
    if (!view?.hasLiveProcess || view.lifecycle !== "alive"
      || view.nativeSession?.sessionId !== event.sessionId || view.nativeSession.epoch !== event.sessionEpoch) return;
    const ownsVisibleMain = nativeClipboardMainGuards(id);
    // Stale, sibling, hidden, unfocused, covered, form, changed-geometry, and
    // shutting-down requests are ordinary safety refusals: quiet, fail closed.
    if (!ownsVisibleMain) return;
    // The event is now produced by THIS host: the manager captured the row's own
    // OSC 52 copy on that row's terminal surface and attributed it to owner-local
    // input. There is no in-child producer left to report an unavailable copy, so
    // any non-copy shape is a shape this host never emits, and it delivers nothing.
    if (event.kind !== "copy") return;
    // TERM's label is not evidence of OSC 52 capability, and native Pi has
    // already produced this user copy request (and its own Copied feedback).
    // The started Main owner that cleared every source, session, focus,
    // display, and geometry check submits the generated request; a successful
    // write only proves the request left the host, never that the client
    // clipboard changed, so success adds no host status or diagnostic.
    try {
      terminal!.write(`\x1b]52;c;${event.encoded}\x07`);
    } catch {
      // Never the exception text, payload, or stack: a fixed code only.
      clipboardDiagnostics.note(id, "clipboard-terminal-write-failed");
    }
  }

  /**
   * The owner-local route of one captured hosted provider TEXT copy. The manager
   * already proved the row, the child incarnation, and that the last input it
   * accepted on that exact child was owner-local; this function adds only the
   * owner's own live-row and actual-display proof, the same guards the Pi copy route
   * uses. A hosted provider child has no Pi conversation, so no tuple is compared
   * and none is invented. There is no viewer fallback: if these guards refuse, the
   * copy is dropped quietly and nothing else receives it.
   */
  function routeNativeCliClipboard(id: string, event: NativeCliClipboardEvent): void {
    const view = views.find((row) => row.id === id);
    if (!view?.hasLiveProcess || view.lifecycle !== "alive") return;
    // The row Main can see must be the same hosted backend the manager recorded on
    // the child this copy rode in from; a mismatch is a stale view, not a route.
    if (view.backend !== event.backend) return;
    if (!nativeClipboardMainGuards(id)) return;
    const surface = terminal;
    if (surface === undefined) return;
    const encoded = event.encoded;
    // The manager re-validated this payload as canonical base64 UTF-8 text under the
    // unchanged producer bound; it is carried here in full, never shrunk.
    if (typeof encoded !== "string" || encoded.length === 0
      || encoded.length > NATIVE_COPY_MAX_ENCODED_CHARS) return;
    try {
      surface.write(`\x1b]52;c;${encoded}\x07`);
    } catch {
      // Never the exception text, payload, or stack: a fixed code only.
      clipboardDiagnostics.note(id, "clipboard-terminal-write-failed");
    }
  }

  function routeForward(data: string): void {
    if (!terminal || !sidebar || sidebar.focus !== "main" || shutdownRequested || externalEditorActive) return;
    // A deliberately selected remote viewport never falls back to a local row.
    // With the default bridge it routes one caller-normalized native submission to
    // that exact selected stream while this viewer's preference is on (Off is a
    // brief fixed refusal); the explicit-false legacy seam keeps the silent drop.
    if (contentTarget?.kind === "remote") {
      routeRemoteForward(data);
      return;
    }
    const view = findActiveView();
    if (!view || !view.hasLiveProcess || view.lifecycle !== "alive" || !layout || !manager) return;
    const surface = manager.surface(view.id);
    if (!surface) return;
    try {
      const sourceNormalized = normalizeNativeSourceInput(data, terminal.kittyProtocolActive);
      const viewport = nativeInputAuthority(view.id);
      // A mouse packet claims a cell of the displayed content. With no written,
      // current snapshot for that row there is no defensible viewport, so the
      // packet is dropped; keyboard and paste packets make no positional claim
      // (the translator never consults a viewport for them) and keep their
      // ordinary path.
      if (viewport === undefined && parseMouseInput(sourceNormalized) !== undefined) return;
      const translated = translateInput(sourceNormalized, surface.inputModes(), viewport ?? layout.native);
      if (translated !== undefined) {
        manager.write(view.id, translated);
        // The echo of this keystroke, paste, or click arrives on the row's next
        // output; let it be drawn at the next frame rather than the next
        // redraw-interval slot.
        writer?.expedite?.(LOCAL_INPUT_EXPEDITE_MS);
      }
    } catch {
      // The process may have exited between the snapshot and write. Never
      // retry against a sibling or expose the underlying native diagnostic.
    }
  }

  /** Main's half of the focus-only click: what that frame drew is still current and live. */
  function focusClickSourceIsCurrent(shown: MouseFramePresentation): boolean {
    if (shown.nativeOwnerId !== undefined) return localFocusClickTargetIsCurrent(shown.nativeOwnerId);
    return shown.remoteContent !== undefined && layout !== undefined
      && remoteFocusClickTargetIsCurrent(shown, shown.remoteContent, layout);
  }

  /** The drawn local owner is still the active, live row with a surface. */
  function localFocusClickTargetIsCurrent(ownerId: string): boolean {
    if (!manager || localActiveId() !== ownerId) return false;
    const view = findActiveView();
    if (!view || view.id !== ownerId || !view.hasLiveProcess || view.lifecycle !== "alive") return false;
    try {
      return manager.surface(view.id) !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * The drawn remote viewport is still the deliberately selected one. Proven from
   * the compositor's own written presentation and the current accepted viewport —
   * never from the native IO receipt, which depends on Main focus and on this
   * viewer's Remote input/copy preference: focusing is UI-only and needs neither.
   * The pointer has already required a frame written after any reflow; here
   * the current accepted viewport must be the same host/run/row/selection/
   * conversation source on the same subscription and canonical geometry revision
   * and still fill exactly the rectangle that frame drew.
   */
  function remoteFocusClickTargetIsCurrent(
    presentation: MouseFramePresentation,
    drawn: RemoteDrawnContent,
    currentLayout: HostLayout,
  ): boolean {
    const view = currentRemoteContentView();
    if (view === undefined || view.contentKey !== presentation.contentKey
      || view.subscriptionId !== drawn.subscriptionId
      || view.geometry.revision !== drawn.geometryRevision) return false;
    return samePaneGeometry(nativeContentRect(currentLayout.native, view.frame), drawn.rect);
  }

  function handleMouseInput(data: string, mouse: ParsedMouseInput): void {
    const outcome = pointer.route(data, mouse);
    if (outcome.deliberate) deliberateActionGeneration += 1;
    if (outcome.refresh === "layout") reconcileLayout(false);
    if (outcome.refresh !== "none") scheduleRedraw();
    // No mouse packet reaches a session while a host form, dialog, or roster
    // owns focus.
    if (!outcome.forwardToMain || sidebar?.focus !== "main") return;
    // A written remote viewport is display-only under the explicit-false legacy
    // seam or while this viewer's remote input/copy preference is Off; otherwise
    // the packet is submitted as one canonical content-space SGR report for the
    // exact written source. A deliberately selected remote target whose new
    // viewport is not written yet has no pointer authority either: its packet is
    // refused rather than reinterpreted as keyboard input or forwarded to a local
    // row.
    if (writtenSourceIsRemote() || contentTarget?.kind === "remote") routeRemoteMouseInput(mouse);
    else routeForward(data);
  }

  function handleTerminalInput(data: string): void {
    if (shutdownRequested || externalEditorActive || !sidebar) return;
    try {
      const mouse = parseMouseInput(data);
      if (mouse !== undefined) {
        if (mouse !== null) handleMouseInput(data, mouse);
        return;
      }
      // Focus-only and selection-only host actions (for example the roster-only
      // Alt+Right return to Main) emit no SidebarAction, so the deliberate-action
      // generation is advanced from the sidebar's own observable state as well.
      const previousFocus = sidebar.focus;
      const previousSelection = sidebar.selectedId;
      const previousVisibility = sidebar.visible;
      sidebar.handleInput(data);
      if (sidebar.focus !== previousFocus || sidebar.selectedId !== previousSelection
        || sidebar.visible !== previousVisibility) {
        deliberateActionGeneration += 1;
      }
      // Main-owned native input does not change host presentation unless the
      // focus/selection/visibility snapshot changed (for example, the reserved
      // toggle). Keep all non-Main input on the normal redraw path: roster
      // navigation and form input can change presentation without changing the
      // pane geometry. Child surface onChange remains responsible for drawing
      // native output changes.
      const unchangedMainPresentation = previousFocus === "main"
        && sidebar.focus === "main"
        && sidebar.selectedId === previousSelection
        && sidebar.visible === previousVisibility;
      if (!unchangedMainPresentation) {
        reconcileLayout(false);
        scheduleRedraw();
      }
    } catch {
      requestShutdown(true);
    }
  }

  function handleTerminalResize(): void {
    // A reflow, including one that returns to the previous size before anything is
    // repainted, ends every held gesture and revokes pointer authority until a
    // frame composed after it is actually written.
    pointer.reflow();
    // The same holds for every drawn dialog, form, and picker, and for whatever
    // was admitted from one but not sent yet: only a frame written after the
    // reflow may authorize anything again.
    features.reflow();
    // No highlight written at the old geometry may authorize a remote close.
    remoteCloseHighlightEpoch += 1;
    // Physical reflow revokes every remote native IO receipt until a post-resize
    // frame is actually written, including a resize that returns to the previous
    // size before anything is repainted. Remote input/copy only; Close and
    // ordinary host UI keep their own independent written proofs.
    remoteInputEpoch += 1;
    // A real outer resize can reflow the physical screen and then return to
    // the same final geometry before the next coalesced redraw (for example
    // 80 -> 40 -> 80). Invalidate the known baseline before recomputing so the
    // next frame is a complete repaint even when content and geometry did not
    // change. The injected writer seam may omit invalidation; the real writer
    // always implements it.
    writer?.invalidate?.();
    reconcileLayout(true);
  }

  async function handoffExternalEditor(
    text: string,
    maxTextBytes?: number,
    preserveFinalLineTerminator?: boolean,
  ): Promise<string | undefined> {
    if (externalEditorActive || shutdownRequested || !terminal || !terminalStarted) {
      throw new Error("external editor handoff is unavailable");
    }
    externalEditorActive = true;
    // The handoff retires every geometry-bound receipt: the terminal is handed to
    // the editor and repainted, so a remote New receipt composed before it is dead.
    features.suspend();
    // No held gesture or host-pane press survives a TTY handoff; an abandoned
    // gesture's button stays fenced, so its release still cannot reach a child.
    pointer.suspend();
    const controller = new AbortController();
    externalEditorAbort = controller;
    let terminalPaused = false;
    try {
      await terminal.drainInput(INPUT_DRAIN_MAX_MS, INPUT_DRAIN_IDLE_MS);
      if (shutdownRequested || controller.signal.aborted) return undefined;
      const activeWriter = writer;
      writer = undefined;
      pointer.forgetFrames();
      if (!activeWriter) {
        requestShutdown(true);
        throw new Error("external editor handoff is unavailable");
      }
      let writerSettled = false;
      try {
        writerSettled = await activeWriter.close();
      } catch {
        writerSettled = false;
      }
      if (!writerSettled) {
        requestShutdown(true);
        throw new Error("external editor handoff could not settle terminal output");
      }
      if (shutdownRequested || controller.signal.aborted) return undefined;
      if (!pointer.releaseCapture("stop-on-failure")) {
        requestShutdown(true);
        throw new Error("terminal handoff failed");
      }
      try {
        terminal.stop();
      } catch {
        requestShutdown(true);
        throw new Error("terminal handoff failed");
      }
      terminalStarted = false;
      terminalPaused = true;
      // Only a generic text field reports its own bound and line shape (#653);
      // every existing field keeps the original call shape exactly.
      const result = await dependencies.runExternalEditor(text, {
        env: snapshot.env,
        cwd: snapshot.startupCwd,
        signal: controller.signal,
        ...(maxTextBytes === undefined ? {} : { maxTextBytes }),
        ...(preserveFinalLineTerminator === undefined ? {} : { preserveFinalLineTerminator }),
      });
      if (shutdownRequested || controller.signal.aborted) return undefined;
      return result;
    } finally {
      if (externalEditorAbort === controller) externalEditorAbort = undefined;
      if (!shutdownRequested && terminalPaused && terminal) {
        try {
          const resumedWriter = createFrameWriter();
          writer = resumedWriter;
          resumedWriter.start();
          if (shutdownRequested) throw new Error("terminal output could not be restored");
          terminal.start(handleTerminalInput, handleTerminalResize);
          terminalStarted = true;
          pointer.syncCapture();
        } catch {
          requestShutdown(true);
        }
      }
      externalEditorActive = false;
      if (!shutdownRequested) {
        reconcileLayout(false);
        scheduleRedraw();
      }
    }
  }

  function startExternalEditor(
    text: string,
    maxTextBytes?: number,
    preserveFinalLineTerminator?: boolean,
  ): Promise<string | undefined> {
    const task = handoffExternalEditor(text, maxTextBytes, preserveFinalLineTerminator);
    externalEditorTask = task;
    void task.then(
      () => { if (externalEditorTask === task) externalEditorTask = undefined; },
      () => { if (externalEditorTask === task) externalEditorTask = undefined; },
    );
    return task;
  }

  /** The observation-only feature of the existing owner Create/resync controller. */
  function hostResourcesRefreshController(): PeerCreateController | undefined {
    const coordinator = peerCoordinator as (Partial<PeerCoordinatorWithCreate> | undefined);
    if (coordinator === undefined) return undefined;
    try {
      const candidate = coordinator.ownerCreate;
      return candidate !== undefined && typeof candidate.refreshNativeTargets === "function" ? candidate : undefined;
    } catch {
      return undefined;
    }
  }

  function remoteHostResourcesHost(
    snapshot: PeerUiSnapshot,
    target: Extract<SidebarHostResourcesTarget, { kind: "remote" }>,
  ): PeerUiHost | undefined {
    if (target.hostRunId === null) return undefined;
    const host = snapshot.hosts?.find((candidate) => candidate.id === target.hostId);
    if (host === undefined || host.state !== "connected" || host.roster.state !== "current"
      || host.roster.rows === null || host.discoveryRefreshing === true
      || (host.roster.hostRunId ?? null) !== target.hostRunId || host.fingerprint !== target.fingerprint) {
      return undefined;
    }
    return host;
  }

  /** Resync the existing negotiated roster, then read only its fresh observation. */
  async function freshRemoteHostResources(
    target: Extract<SidebarHostResourcesTarget, { kind: "remote" }>,
  ): Promise<HostObservation | null> {
    const coordinator = peerCoordinator;
    const controller = hostResourcesRefreshController();
    if (coordinator === undefined || controller === undefined) throw new Error("remote observation unavailable");
    const refresh = controller.refreshNativeTargets;
    if (typeof refresh !== "function") throw new Error("remote observation unavailable");
    const before = remoteHostResourcesHost(readPeerSnapshotForDiscovery(coordinator), target);
    if (before === undefined) throw new Error("remote observation target changed");
    const result = await refresh.call(controller, target.hostId);
    if (result.kind !== "refreshed" || result.hostRunId !== target.hostRunId) {
      throw new Error("remote observation refresh unavailable");
    }
    const after = remoteHostResourcesHost(readPeerSnapshotForDiscovery(coordinator), target);
    if (after === undefined || after.roster.hostRunId !== result.hostRunId) {
      throw new Error("remote observation target changed");
    }
    if (after.hostObservation === null || after.hostObservation === undefined) return null;
    const observation = parseHostObservation(after.hostObservation);
    if (observation === undefined) throw new Error("remote observation invalid");
    return observation;
  }

  function retireHostResourcesRequest(requestId?: number, sourceSidebar?: SidebarController): void {
    const current = hostResourcesRequest;
    if (current === undefined || (requestId !== undefined && current.requestId !== requestId)
      || (sourceSidebar !== undefined && current.sidebar !== sourceSidebar)) return;
    hostResourcesRequest = undefined;
    try { current.controller.abort(); } catch { /* abort is best-effort */ }
  }

  /** Sample only for the exact open/Refresh request still owned by the sidebar. */
  function requestHostResources(
    action: Extract<SidebarAction, { type: "host-resources-refresh" }>,
    sourceSidebar: SidebarController | undefined,
  ): void {
    const targetSidebar = sourceSidebar;
    if (targetSidebar === undefined || targetSidebar !== sidebar || shutdownRequested
      || !targetSidebar.isHostResourcesRequestCurrent(action.requestId, action.target)) return;
    if (hostResourcesRequest?.sidebar === targetSidebar && hostResourcesRequest.requestId === action.requestId) return;
    retireHostResourcesRequest();
    const controller = new AbortController();
    hostResourcesRequest = { requestId: action.requestId, controller, sidebar: targetSidebar };
    void (async () => {
      try {
        const observation = action.target.kind === "local"
          ? await dependencies.hostObservation(true)
          : await freshRemoteHostResources(action.target);
        if (shutdownRequested || sidebar !== targetSidebar
          || !targetSidebar.isHostResourcesRequestCurrent(action.requestId, action.target, true)) return;
        targetSidebar.completeHostResourcesRefresh(action.requestId, observation);
      } catch {
        if (shutdownRequested || sidebar !== targetSidebar
          || !targetSidebar.isHostResourcesRequestCurrent(action.requestId, action.target, true)) return;
        targetSidebar.failHostResourcesRefresh(action.requestId, "Host observation unavailable; try Refresh");
      } finally {
        if (hostResourcesRequest?.sidebar === targetSidebar
          && hostResourcesRequest.requestId === action.requestId) hostResourcesRequest = undefined;
      }
    })();
  }

  /**
   * Answer one New-form fresh-native request (#493) for exactly the Host choice
   * it was made under. Local: the ONE fresh launch probe at this host's startup
   * cwd (the workspace field is not consulted until submit). Remote: the
   * destination's existing bounded catalog refresh, after which the sidebar reads
   * that destination's CURRENT probed projection for the run the refresh observed.
   * A legacy, busy, failed, or missing refresh is `unavailable`, so no unverified
   * native choice is offered and nothing falls back. The sidebar ignores a late
   * answer for a closed form, another Host, or a superseded request; nothing here
   * selects, focuses, connects, retries, or changes visibility.
   */
  function refreshNewFormNativeTargets(refreshId: number, hostId: string | undefined): void {
    const target = sidebar;
    if (target === undefined || shutdownRequested) return;
    const settle = (result: SidebarNativeRefreshResult): void => {
      if (shutdownRequested || sidebar !== target) return;
      let accepted = false;
      try {
        accepted = target.settleNewFormNativeRefresh(refreshId, result);
      } catch {
        accepted = false;
      }
      if (!accepted) return;
      reconcileLayout(true);
      scheduleRedraw();
    };
    if (hostId === undefined) {
      void probeNativeCliTargets().then(
        (targets) => settle({ kind: "local", targets }),
        () => settle({ kind: "unavailable" }),
      );
      return;
    }
    const controller = ownerCreateController();
    const refresh = controller?.refreshNativeTargets;
    if (controller === undefined || typeof refresh !== "function") {
      settle({ kind: "unavailable" });
      return;
    }
    void Promise.resolve()
      .then(() => refresh.call(controller, hostId))
      .then(
        (result) => settle(result?.kind === "refreshed" && typeof result.hostRunId === "string"
          ? { kind: "remote", hostRunId: result.hostRunId }
          : { kind: "unavailable" }),
        () => settle({ kind: "unavailable" }),
      );
  }

  // Snapshot once before a capability check or asynchronous provider probe.
  // A malformed request must never become an existing-workspace launch.
  function ownerCreationOptions(request: { readonly createWorkspace?: unknown }): Pick<CreateInstanceOptions, "createWorkspace"> | undefined {
    try {
      const createWorkspace = parseWorkspaceCreation(request.createWorkspace);
      return createWorkspace ? { createWorkspace } : {};
    } catch {
      return undefined;
    }
  }

  function peerSupportsCreation(controller: PeerCreateController, hostId: string, choice: true | WorkspaceClone): boolean {
    try {
      return controller.supportsCreateWorkspace?.(hostId) === true
        && (choice === true || controller.supportsCloneWorkspace?.(hostId) === true);
    } catch {
      return false;
    }
  }

  /**
   * The written-frame proof for one local New submission that requested
   * a directory or clone. The sidebar's action names
   * the form generation and render token of the frame it captured; this side
   * requires that exact frame to be the one the actual writer committed, still
   * current, for the Local host, the exact workspace, the drawn provider, and a
   * matching creation choice, including the clone fields. Consume the receipt so the same
   * submission can never be launched twice. Anything else fails the request
   * without creating anything and without falling back to an ordinary create.
   */
  function proveLocalCreateWorkspaceFrame(action: Extract<SidebarAction, { type: "create" }>): boolean {
    const activeSidebar = sidebar;
    if (activeSidebar === undefined || shutdownRequested) return false;
    const proof = features.consumeCreateForm({
      hostKind: "local",
      renderToken: action.renderToken,
      formGeneration: action.formGeneration,
      workspace: action.workspace,
      providerKey: action.backend === undefined ? "pi" : `native:${action.nativeCliTarget ?? ""}`,
      createWorkspace: action.createWorkspace,
    });
    if (proof === undefined) {
      activeSidebar.failCreate(action.requestId, CREATE_ON_PEER_UNWRITTEN_NOTICE);
      return false;
    }
    // Keep the consumed receipt's geometry with the request: the launch re-proves
    // it, so a request queued for negotiation can never outlive a reflow.
    createWorkspaceFrameProofs.set(action.requestId, proof.geometry);
    return true;
  }

  /**
   * True only while the frozen written-frame geometry of one checked Local create
   * is still the current geometry: the same outer terminal size, the same
   * geometry epoch (a resize that returned to the same size still retires it),
   * no external-editor handoff, and the form pane drawn at the same rectangle.
   */
  function createWorkspaceFrameStillCurrent(requestId: number): boolean {
    const geometry = createWorkspaceFrameProofs.get(requestId);
    if (geometry === undefined || shutdownRequested || externalEditorActive || !terminalStarted) return false;
    return features.formGeometryIsCurrent(geometry);
  }

  function launchCreate(action: Extract<SidebarAction, { type: "create" }>): void {
    if (!manager || shutdownRequested || !negotiationReady) return;
    if (action.createWorkspace) {
      // The last-instant proof for a creating Local request, immediately before
      // the manager is asked — including a request that waited for negotiation:
      // its written frame's frozen terminal/pane geometry and geometry epoch must
      // still be current, and this exact request must still own the still-open
      // Local form with the same generation, workspace, and CHECKED box. Otherwise
      // nothing is created and the request is never launched as an ordinary
      // create instead.
      let current = false;
      try {
        current = typeof action.formGeneration === "number"
          && createWorkspaceFrameStillCurrent(action.requestId)
          && sidebar?.createStillCurrent({
          requestId: action.requestId,
          formGeneration: action.formGeneration,
          workspace: action.workspace,
          createWorkspace: action.createWorkspace,
        }) === true;
      } catch {
        current = false;
      }
      // The frozen proof is one-shot either way: it is never reused by a retry.
      createWorkspaceFrameProofs.delete(action.requestId);
      if (!current) {
        sidebar?.failCreate(action.requestId, CREATE_ON_PEER_FORM_CHANGED_MESSAGE);
        scheduleRedraw();
        return;
      }
    }
    // The host's NEW provider gate (#493): a NEW native session names only its
    // backend's default target. A named external worker profile — even one this
    // host still has configured for review or execution — is refused here before
    // any create, never served by a default target, the other backend, or a Pi
    // create. An absent target keeps the manager's own backend default, exactly
    // as before.
    if (action.backend !== undefined && action.nativeCliTarget !== undefined
      && !isNativeCliNewSessionTarget(action.backend, action.nativeCliTarget)) {
      sidebar?.failCreate(action.requestId, GENERIC_CREATE_FAILURE);
      scheduleRedraw();
      return;
    }
    // The New form's explicit provider choice travels unchanged: the manager
    // validates the backend and target, and the host's injected native launcher
    // owns discovery, argv, and environment. An absent backend is the ordinary
    // Pi create, exactly as before.
    const failureNotice = isWorkspaceClone(action.createWorkspace) ? CLONE_LAUNCH_UNCONFIRMED : GENERIC_CREATE_FAILURE;
    const createOptions: CreateInstanceOptions = {
      workspace: action.workspace,
      ...(action.backend === undefined ? {} : { backend: action.backend }),
      ...(action.nativeCliTarget === undefined ? {} : { nativeCliTarget: action.nativeCliTarget }),
      // Never infer creation from a missing or empty path.
      ...(action.createWorkspace ? { createWorkspace: action.createWorkspace } : {}),
    };
    let task!: Promise<void>;
    task = (async () => {
      try {
        // The deliberate New seam (#919): a positively missing noncreating
        // workspace is refused before any row exists.
        const outcome = await hostService.startNewSession(createOptions);
        if (outcome.status === "unavailable" || shutdownRequested || !sidebar) return;
        if (outcome.status === "missing-workspace") {
          // Nothing was started, listed, or remembered: only the form's notice
          // changes, so no roster sync or layout reconciliation is needed.
          sidebar.failCreate(action.requestId, CREATE_MISSING_WORKSPACE_NOTICE);
          scheduleRedraw();
        } else if (outcome.status === "clone-failed") {
          sidebar.failCreate(action.requestId, cloneFailureNotice(outcome.reason));
          syncRosterAndSchedule();
          reconcileLayout(true);
        } else if (outcome.status === "failed") {
          sidebar.failCreate(action.requestId, failureNotice);
          scheduleRedraw();
        } else {
          if (outcome.status === "started") {
            // A successful New submission activates the created child as the
            // Main input owner (the sidebar emits select); launch-error rows
            // never reach this success path.
            sidebar.completeCreate(action.requestId, outcome.id);
          } else {
            sidebar.failCreate(action.requestId, failureNotice);
          }
          syncRosterAndSchedule();
          reconcileLayout(true);
        }
      } catch {
        if (!shutdownRequested && sidebar) {
          sidebar.failCreate(action.requestId, failureNotice);
          scheduleRedraw();
        }
      } finally {
        createTasks.delete(task);
      }
    })();
    createTasks.add(task);
  }

  /** Snapshot actual title-line columns for the layout with the sidebar shown. */
  function sidebarTitleColumnsSnapshot(): number {
    const cols = clampDimension(terminal?.columns, 80);
    const rows = clampDimension(terminal?.rows, 24);
    const visibleLayout = computeHostLayout(cols, rows, { sidebarVisible: true, focus: "sidebar" });
    return visibleLayout.sidebar?.cols ?? cols;
  }

  /**
   * Deliberate saved-conversation open (issue 323): revalidate the exact
   * catalog row against the live file and known-owned duplicates, then start
   * a NEW independently owned child with the exact branded per-child
   * --session admission. The active session is never touched; a successful
   * open activates the restored child as the Main input owner (the sidebar
   * emits select), with the pane's visibility unchanged.
   */
  function launchSavedOpen(requestId: number, file: string, sessionId: string): void {
    if (!manager || !sidebar || shutdownRequested) return;
    const pickerId = sidebar.savedPickerRequestId;
    const catalog = savedCatalog;
    const row = catalog === undefined || pickerId === undefined || savedCatalogPickerId !== pickerId
      ? undefined
      : catalog.rows.find(
      (candidate) => candidate.file === file && candidate.id === sessionId,
    );
    if (catalog === undefined || row === undefined || savedCatalogRequestId === undefined
      || !searchSavedSessions(catalog, sidebar.savedQuery).includes(row)) {
      sidebar.failSavedOpen(requestId, "That saved conversation is no longer available; reopen the list");
      scheduleRedraw();
      return;
    }
    const admission = hostService.admitSavedConversation(catalog, row);
    if (admission.status === "refused") {
      sidebar.failSavedOpen(requestId, savedRefusalNotice(admission.reason));
      scheduleRedraw();
      return;
    }
    const receipt = admission.admission;
    let task!: Promise<void>;
    task = (async () => {
      try {
        // The exact saved header cwd determines the workspace; the manager
        // refuses any conflicting explicit workspace and fences duplicates.
        const outcome = await hostService.startSession({ workspace: receipt.workspace, savedSession: receipt });
        if (outcome.status === "unavailable" || shutdownRequested || !sidebar) return;
        if (outcome.status === "failed" || outcome.status === "duplicate") {
          sidebar.failSavedOpen(requestId,
            outcome.status === "duplicate"
              ? "That saved conversation is already open in this host"
              : GENERIC_CREATE_FAILURE);
          scheduleRedraw();
        } else {
          if (outcome.status === "started") {
            // A successful Saved open activates the restored child as the Main
            // input owner; launch-error rows never reach this success path.
            sidebar.completeSavedOpen(requestId, outcome.id);
          } else {
            sidebar.failSavedOpen(requestId, GENERIC_CREATE_FAILURE);
          }
          syncRosterAndSchedule();
          reconcileLayout(true);
        }
      } catch (error) {
        if (!shutdownRequested && sidebar) {
          sidebar.failSavedOpen(requestId,
            isDuplicateOwnedLaunchFailure(error)
              ? "That saved conversation is already open in this host"
              : GENERIC_CREATE_FAILURE);
          scheduleRedraw();
        }
      } finally {
        savedOpenTasks.delete(task);
      }
    })();
    savedOpenTasks.add(task);
  }

  /** List or refresh one active picker, retaining only its newest branded catalog. */
  function startSavedCatalogList(requestId: number, pickerId: number): void {
    const owner = manager;
    const activeSidebar = sidebar;
    const activePi = pi;
    const agentDir = sessionSetup?.nativeAgentDir;
    if (!activeSidebar || shutdownRequested) return;
    features.revokeSavedDelete();
    if (!owner || !activePi || !agentDir) {
      activeSidebar.failSavedList(requestId, SAVED_UNAVAILABLE);
      scheduleRedraw();
      return;
    }

    for (const controller of savedListControllers.values()) {
      try { controller.abort(); } catch { /* best-effort cancellation of the exact old listing */ }
    }
    savedListControllers.clear();
    savedCatalog = undefined;
    savedCatalogPickerId = undefined;
    savedCatalogRequestId = requestId;
    invalidateMouseAuthorization();

    const controller = new AbortController();
    savedListControllers.set(requestId, controller);
    let listing: Promise<SavedSessionCatalog>;
    try {
      listing = dependencies.listSavedCatalog({
        agentDir,
        piExecutable: activePi.file,
        expectedPiVersion: activePi.version,
        signal: controller.signal,
      });
    } catch (error) {
      listing = Promise.reject(error);
    }
    void Promise.resolve(listing).then(
      (catalog) => {
        savedListControllers.delete(requestId);
        if (controller.signal.aborted || shutdownRequested || manager !== owner || sidebar !== activeSidebar
          || activeSidebar.savedPickerRequestId !== pickerId) return;
        const filtered = searchSavedSessions(catalog, activeSidebar.savedQuery);
        const accepted = activeSidebar.completeSavedList(
          requestId,
          savedPickerRows(filtered),
          catalog.issueCount,
          pickerId,
        );
        if (accepted) {
          savedCatalog = catalog;
          savedCatalogPickerId = pickerId;
          savedCatalogRequestId = requestId;
          invalidateMouseAuthorization();
        }
        scheduleRedraw();
      },
      () => {
        savedListControllers.delete(requestId);
        if (controller.signal.aborted || shutdownRequested || manager !== owner || sidebar !== activeSidebar
          || activeSidebar.savedPickerRequestId !== pickerId) return;
        activeSidebar.failSavedList(requestId, SAVED_UNAVAILABLE);
        invalidateMouseAuthorization();
        scheduleRedraw();
      },
    );
  }

  /**
   * Manager onChange fan-out: wake only the readiness waiters for the changed
   * row (each re-reads current state), then run the ordinary roster
   * synchronization. A wake only resolves a promise, so it cannot reenter
   * this path or the manager callback.
   */
  function noteManagerChanged(id: string | undefined): void {
    if (id !== undefined) {
      // #1060: a continued conversation clears its own callback line without
      // waiting for its next managed tool call. #1337: restore notices that waited
      // for this row's sender go out here too.
      nativeManagedLane?.recheckCallbackDelivery?.(id);
      messaging.changed(id);
      const waiters = rowReadinessWaiters.get(id);
      if (waiters !== undefined) {
        for (const notify of [...waiters]) {
          try { notify(undefined); } catch { /* one readiness waiter never disturbs the roster */ }
        }
      }
    }
    // A manager change (parsed child output, status, lifecycle) is drawn by the
    // next composition the writer can actually take.
    syncRosterAndSchedule(true);
  }

  /** Forced settlement of every outstanding readiness wait (shutdown only). */
  function settleRowReadinessWaiters(outcome: RowResumeReadiness): void {
    for (const waiters of [...rowReadinessWaiters.values()]) {
      for (const notify of [...waiters]) {
        try { notify(outcome); } catch { /* per-waiter shutdown settlement is best-effort */ }
      }
    }
  }

  /**
   * Event-driven readiness wait for one just-created replacement child. The
   * waiter is published BEFORE the current-state check so a readiness change
   * (even a synchronous one that lands before create() returns) is never lost,
   * and it is woken by the manager's existing onChange callback. Exactly one
   * 60s deadline bounds unknown startup; a UI/listing cancellation never
   * settles it (an already-started child still completes), while shutdown does.
   * The listener and timer are always removed on settlement.
   */
  function awaitRowReadiness(id: string, expectedSessionId: string | undefined,
    read = () => rowResumeReadiness(hostService.readRow(id), expectedSessionId)): Promise<RowResumeReadiness> {
    return new Promise<RowResumeReadiness>((resolve) => {
      let finished = false;
      let timer: NodeJS.Timeout | undefined;
      const waiters = rowReadinessWaiters.get(id) ?? new Set<(forced: RowResumeReadiness | undefined) => void>();
      rowReadinessWaiters.set(id, waiters);
      function finish(outcome: RowResumeReadiness): void {
        if (finished) return;
        finished = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        waiters.delete(notify);
        if (waiters.size === 0) rowReadinessWaiters.delete(id);
        resolve(outcome);
      }
      function notify(forced: RowResumeReadiness | undefined): void {
        if (finished) return;
        if (forced !== undefined) {
          finish(forced);
          return;
        }
        let outcome: RowResumeReadiness;
        try {
          outcome = read();
        } catch {
          // A throwing metadata read is a readiness failure, never a leak: the
          // listener and deadline timer settle through the same path, so no
          // waiter outlives a failed/aborted evaluation.
          outcome = "failed";
        }
        if (outcome !== "pending") finish(outcome);
      }
      waiters.add(notify);
      if (shutdownRequested) {
        finish("failed");
        return;
      }
      timer = setTimeout(() => finish("failed"), ROW_RESUME_READY_DEADLINE_MS);
      notify(undefined);
    });
  }

  /**
   * Deliberate Enter on an exited row (resume-row): restart the EXACT current
   * retained conversation of that one exited row, never the launch arguments,
   * the original conversation, or the newest saved file. The old placeholder is
   * replaced only when a new independently owned child actually became ready;
   * cancellation never kills a child that already started.
   */
  function launchRowResume(requestId: number, id: string, retryNative = false, autoDeadline?: number,
    stillAuthorized?: () => boolean): Promise<OwnerRecoverFacts> {
    if (!manager || !sidebar || shutdownRequested) return Promise.resolve({ kind: "refused" });
    const existing = rowResumeTasks.get(id);
    if (existing !== undefined) {
      if (existing.spawned) {
        // An already-started replacement child is never canceled or duplicated.
        sidebar.failRowResume(requestId, ROW_RESUME_DUPLICATE);
        scheduleRedraw();
        return Promise.resolve({ kind: "busy" });
      }
      // Pre-spawn duplicate: cancel the earlier read-only attempt; this newer
      // deliberate request takes over the same old row.
      try { existing.controller.abort(); } catch { /* abort is best-effort */ }
    }
    const controller = new AbortController();
    const record: RowResumeAttempt = { controller, automatic: autoDeadline !== undefined, spawned: false };
    // Register the duplicate fence and the cancellation mapping BEFORE the
    // task body can call any dependency, so even a synchronously throwing
    // adapter cannot start a second attempt.
    rowResumeTasks.set(id, record);
    rowResumeRequests.set(requestId, { oldId: id, controller });
    let outcome: OwnerRecoverFacts = { kind: "unknown" };
    let task!: Promise<void>;
    task = (async () => {
      await Promise.resolve();
      try {
        if (retryNative) outcome = await recoverSlot(record, requestId, id, autoDeadline, stillAuthorized);
        else await runRowResume(record, requestId, id);
      } finally {
        if (rowResumeTasks.get(id) === record) rowResumeTasks.delete(id);
        if (rowResumeRequests.get(requestId)?.controller === controller) rowResumeRequests.delete(requestId);
        rowResumeTaskSet.delete(task);
      }
    })();
    rowResumeTaskSet.add(task);
    return task.then(() => outcome);
  }

  /** One fresh saved-conversation listing for slot recovery, shared by concurrent attempts. */
  function readRecoveryCatalog(): Promise<SavedSessionCatalog | undefined> {
    recoveryCatalogRead ??= (async () => {
      const agentDir = sessionSetup?.nativeAgentDir;
      if (typeof agentDir !== "string" || agentDir === "" || !pi?.file || !pi.version) return undefined;
      try {
        return await dependencies.listSavedCatalog({
          agentDir,
          piExecutable: pi.file,
          expectedPiVersion: pi.version,
          signal: recoveryCatalogAbort.signal,
          freshnessScope: recoveryCatalogScope,
        });
      } catch {
        return undefined;
      }
    })().finally(() => { recoveryCatalogRead = undefined; });
    return recoveryCatalogRead;
  }

  /**
   * Whether another live or still starting row of this host already holds this
   * exact Codex conversation. Pi's saved admission and Claude's own inventory
   * already answer that for theirs.
   */
  function codexConversationOpen(conversationId: string): boolean {
    const owner = manager;
    return owner !== undefined && owner.list().some((view) => view.backend === "codex"
      && (view.hasLiveProcess !== false || view.lifecycle === "starting")
      && owner.readNativeConversationIdentity?.(view.id)?.conversationId === conversationId);
  }

  /**
   * Reopen one slot's exact saved conversation in that same slot: the one core
   * behind Resume, Retry, automatic rechecks, and a paired viewer's request, for
   * every backend (#912, #953, #922). Everything that can refuse is checked while
   * the old row still stands. After that the slot, its saved identity, and a
   * reason are kept whatever happens, so Retry can be offered again.
   */
  async function recoverSlot(
    attempt: RowResumeAttempt, requestId: number, itemId: string,
    autoDeadline?: number, stillAuthorized?: () => boolean,
  ): Promise<OwnerRecoverFacts> {
    const owner = manager;
    const ui = sidebar;
    const slotId = slotIdFromRosterErrorItemId(itemId) ?? rowSlots.get(itemId);
    const slot = slotId === undefined ? undefined : roster.getLocal(slotId);
    if (owner === undefined || ui === undefined || shutdownRequested || attempt.controller.signal.aborted) return { kind: "refused" };
    const fail = (kind: "refused" | "failed" | "unknown", reason: string, keep = true): OwnerRecoverFacts => {
      ui.clearRowReplacement(itemId);
      if (shutdownRequested) return { kind: "unknown" };
      if (keep && slot !== undefined && roster.getLocal(slot.slotId) === slot) {
        slot.recoveryProblem = reason;
        if (slot.rowId === undefined) slot.unavailableReason = reason;
      }
      if (!attempt.controller.signal.aborted) ui.failRowResume(requestId, reason);
      syncRosterAndSchedule();
      return { kind };
    };
    const identity = slot === undefined ? undefined : savedIdentity(slot);
    if (slot === undefined || identity === undefined) {
      ui.failRowResume(requestId, "This session no longer has an exact conversation to reopen");
      scheduleRedraw();
      return { kind: "refused" };
    }
    const backend = isNativeCliBackend(slot.backend) ? slot.backend : undefined;
    const provider = sessionBackendDisplayLabel(backend ?? "pi");
    const oldId = slot.rowId;
    // The exact row this attempt was asked about, still settled, in the same slot.
    const unchanged = (): boolean => {
      if (roster.getLocal(slot.slotId) !== slot || slot.rowId !== oldId || savedIdentity(slot) !== identity) return false;
      if (oldId === undefined) return slotIdFromRosterErrorItemId(itemId) === slot.slotId;
      const view = owner.list().find((entry) => entry.id === oldId);
      return oldId === itemId && view !== undefined && !rowStopTasks.has(oldId)
        && (view.lifecycle === "exited" && view.hasLiveProcess === false || restoredRowUnproved(slot, view));
    };
    // Says nothing about the row that is there now, so it is not kept on it.
    const changed = (): OwnerRecoverFacts =>
      fail("refused", `This ${provider} row has already changed; nothing was restarted`, false);
    if (!unchanged()) return changed();
    const catalog = backend === undefined ? await readRecoveryCatalog() : undefined;
    if (shutdownRequested || manager !== owner || attempt.controller.signal.aborted) return { kind: "refused" };
    if (!unchanged()) return changed();
    const { createOptions, reason } = decideSlotRestore(slot, catalog);
    if (createOptions === undefined) return fail("refused", reason);
    // A viewer's identity and grant are proved again before anything changes.
    if (stillAuthorized !== undefined && !stillAuthorized()) return { kind: "refused" };
    // An automatic attempt rechecks its slot's deadline after these admission reads.
    if (autoDeadline !== undefined && performance.now() >= autoDeadline) return { kind: "refused" };
    // From here a deliberate attempt has taken over this slot: no automatic one follows it.
    if (autoDeadline === undefined) cancelAutoRetry(slot.slotId);
    // Set before the row leaves, so the slot is never without a presentation.
    slot.unavailableReason = `The exact ${provider} conversation could not be reopened; Retry keeps this slot`;
    ui.noteRowReplacement(itemId);
    if (oldId !== undefined) {
      const wasSyncing = rosterSyncInProgress;
      try {
        // Removing a settled failed child must not remove the saved slot in its
        // synchronous onChange. The next launch still adopts this same slot.
        rosterSyncInProgress = true;
        if (!owner.closeExited(oldId) && tryCloseError(owner, oldId, false) !== "closed") {
          return fail("refused", `The previous ${provider} process has not settled; the slot was kept`);
        }
        removedExitedIds.add(oldId);
        rowSlots.delete(oldId);
        slot.rowId = undefined;
        if (requestId < 0 && localActiveId() === oldId) {
          // The removed row stops owning content; its slot stays the remembered active entry.
          contentTarget = undefined;
          contentSelectionGeneration += 1;
          rememberedActiveSlot = slot.slotId;
          localViewerDirty = true;
        }
      } catch {
        return fail("failed", `The previous ${provider} row could not be removed; the slot was kept`);
      } finally {
        rosterSyncInProgress = wasSyncing;
      }
    }
    slot.recoveryProblem = undefined;
    slot.restoreAttempted = true;
    // A background attempt (negative id) moves a highlight still on the replaced row, activating nothing.
    const keepHighlight = requestId < 0 && ui.selectedId === itemId;
    if (autoDeadline !== undefined && performance.now() >= autoDeadline) {
      syncRosterAndSchedule(); // expired during removal: publish the kept slot unavailable, launch nothing
      if (keepHighlight) ui.followRowReplacement(rosterErrorItemId(slot.slotId));
      ui.clearRowReplacement(itemId);
      return { kind: "failed" };
    }
    attempt.spawned = true;
    adoptingSlot = slot.slotId;
    const notReopened = `${provider} could not reopen the saved conversation; the slot was kept`;
    let created: Promise<string>;
    try {
      created = owner.create(createOptions);
    } catch {
      return fail("failed", notReopened);
    } finally {
      adoptingSlot = undefined;
    }
    if (keepHighlight && slot.rowId !== undefined && slot.rowId !== itemId) ui.followRowReplacement(slot.rowId);
    try {
      const id = await created;
      const readiness = (): RowResumeReadiness => {
        const view = owner.list().find((entry) => entry.id === id);
        if (backend === undefined) return rowResumeReadiness(view, identity);
        if (view === undefined || view.lifecycle === "error" || view.lifecycle === "exited") return "failed";
        return view.lifecycle === "alive" && owner.hasProvedNativeConversation?.(id) === true
          && owner.readNativeConversationIdentity?.(id)?.conversationId === identity ? "ready" : "pending";
      };
      if (await awaitRowReadiness(id, undefined, readiness) !== "ready" || readiness() !== "ready") {
        // Still running, for example at a sign-in or trust prompt: neither outcome is known.
        const waiting = owner.list().find((entry) => entry.id === id);
        if (waiting?.hasLiveProcess === true && (waiting.lifecycle === "alive" || waiting.lifecycle === "starting")) {
          return fail("unknown", `${provider} has not confirmed the saved conversation yet; check its card`, false);
        }
        return fail("failed", `${provider} did not reopen the saved conversation; the slot was kept`);
      }
      if (shutdownRequested) return { kind: "unknown" };
      if (!attempt.controller.signal.aborted) ui.completeRowResume(requestId, itemId, id);
      ui.clearRowReplacement(itemId);
      syncRosterAndSchedule(true);
      reconcileLayout(true);
      return { kind: "reopened", rowId: id };
    } catch (error) {
      return fail("failed", isDuplicateOwnedLaunchFailure(error)
        ? "That saved conversation is already open in this host" : notReopened);
    }
  }

  /**
   * The one owner-side recovery provider (#922). A paired viewer names a row; this
   * host re-decides everything and runs the same {@link recoverSlot} a local Resume
   * or Retry does, without moving this host's selection or focus.
   */
  async function recoverOwnedSession(
    request: OwnerRecoverRequest, stillAuthorized: () => boolean,
  ): Promise<OwnerRecoverFacts> {
    if (manager === undefined || shutdownRequested || !negotiationReady) return { kind: "refused" };
    let hostRunId: string | undefined;
    try { hostRunId = hostService.readInventorySnapshot()?.hostRunId; } catch { /* unobservable below */ }
    if (hostRunId === undefined) return { kind: "unknown" };
    if (hostRunId !== request.hostRunId) return { kind: "refused" };
    const slotId = slotIdFromRosterErrorItemId(request.rowId) ?? rowSlots.get(request.rowId);
    if (slotId === undefined || roster.getLocal(slotId) === undefined) return { kind: "refused" };
    const running = rowResumeTasks.get(request.rowId);
    if (rowStopTasks.has(request.rowId) || running !== undefined && (running.spawned || !running.automatic)) {
      return { kind: "busy" };
    }
    return launchRowResume(nextBackgroundRecoveryId--, request.rowId, true, undefined, stillAuthorized);
  }

  /**
   * Recheck one startup slot on the restore-wait cadence until its deadline, while
   * a deliberate Retry could safely attempt it (#953, #922). It ends as soon as the
   * conversation is proved, and never restarts a session a user may have closed.
   */
  function scheduleAutoRetry(slotId: string, identity = savedIdentityOf(slotId),
    deadline = performance.now() + CLAUDE_RESTORE_WAIT_DEADLINE_MS, requestId?: number): void {
    if (identity === undefined) return;
    const timer = setTimeout(() => {
      if (autoRetries.get(slotId) !== timer) return;
      autoRetries.delete(slotId);
      const owner = manager;
      const slot = roster.getLocal(slotId);
      if (owner === undefined || shutdownRequested || slot === undefined
        || savedIdentity(slot) !== identity || performance.now() >= deadline) return;
      // Another slot remembers the same conversation, and may be where a user just closed it.
      if (roster.localRecords().some((other) => other !== slot && other.backend === slot.backend
        && savedIdentity(other) === identity)) return;
      let itemId: string | undefined;
      try {
        const view = slot.rowId === undefined ? undefined : owner.list().find((entry) => entry.id === slot.rowId);
        if (view !== undefined && (rowProvedConversation(view) === true
          || view.claudeRestoreProblem === "inventory-cleanup-unconfirmed")) return;
        const settled = view !== undefined && restoredRowUnproved(slot, view);
        // Ctrl+D or /quit during startup looks like any other early exit, so once
        // someone typed into the row only a deliberate Retry reopens it.
        if (settled && owner.receivedUserInput?.(view.id) === true) return;
        itemId = view !== undefined ? (settled ? view.id : undefined)
          : slot.rowId === undefined && slot.unavailableReason !== undefined ? rosterErrorItemId(slotId) : undefined;
      } catch {
        return;
      }
      if (itemId !== undefined && (requestId === undefined || !rowResumeRequests.has(requestId))
        && !rowResumeTasks.has(itemId) && !rowStopTasks.has(itemId)
        && ![...deferredRowResumes.values()].some((deferred) => deferred.id === itemId)) {
        requestId = nextBackgroundRecoveryId--;
        void launchRowResume(requestId, itemId, true, deadline);
      }
      scheduleAutoRetry(slotId, identity, deadline, requestId);
    }, CLAUDE_RESTORE_WAIT_INTERVAL_MS);
    timer.unref?.(); // a recheck never keeps the process alive; Quit also clears it
    autoRetries.set(slotId, timer);
  }

  function savedIdentityOf(slotId: string): string | undefined {
    const record = roster.getLocal(slotId);
    return record === undefined ? undefined : savedIdentity(record);
  }

  function cancelAutoRetry(slotId: string | undefined): void {
    if (slotId === undefined) return;
    clearTimeout(autoRetries.get(slotId));
    autoRetries.delete(slotId);
  }

  async function runRowResume(
    record: RowResumeAttempt,
    requestId: number,
    oldId: string,
  ): Promise<void> {
    const owner = manager;
    const activeSidebar = sidebar;
    const activePi = pi;
    if (!owner || !activeSidebar || shutdownRequested) return;
    const fail = (message: string): void => {
      if (shutdownRequested || !sidebar) return;
      sidebar.failRowResume(requestId, message);
      scheduleRedraw();
    };
    // A native CLI row has no Pi saved conversation to restart (#277): the
    // request is refused truthfully BEFORE any saved-conversation listing or
    // Pi restart admission runs, and the exited placeholder is left untouched.
    const resumedBackend = hostService.readRow(oldId)?.backend;
    if (isNativeCliBackend(resumedBackend)) {
      fail(`${sessionBackendDisplayLabel(resumedBackend)} rows cannot be resumed; open New to start one`);
      return;
    }
    const controller = record.controller;
    // Capture the exact current exited binding before the read-only listing.
    const before = hostService.readExitedResumeTarget(oldId);
    if (!before) {
      fail(ROW_RESUME_FAILURE);
      return;
    }
    const agentDir = sessionSetup?.nativeAgentDir;
    if (typeof agentDir !== "string" || agentDir === ""
      || !activePi || !activePi.file || !activePi.version) {
      fail(ROW_RESUME_FAILURE);
      return;
    }
    let catalog: SavedSessionCatalog;
    try {
      catalog = await dependencies.listSavedCatalog({
        agentDir,
        piExecutable: activePi.file,
        expectedPiVersion: activePi.version,
        signal: controller.signal,
      });
    } catch {
      // A canceled listing (navigation, hide, or shutdown) never renders a notice.
      if (controller.signal.aborted || shutdownRequested || !sidebar) return;
      sidebar.failRowResume(requestId, ROW_RESUME_FAILURE);
      scheduleRedraw();
      return;
    }
    if (controller.signal.aborted || shutdownRequested || manager !== owner) return;
    // Re-read the exited/current binding immediately before any spawn: a row
    // that rebound or was replaced refuses instead of restarting something else.
    const after = hostService.readExitedResumeTarget(oldId);
    if (!after || after.binding.sessionId !== before.binding.sessionId || after.epoch !== before.epoch) {
      fail(ROW_RESUME_FAILURE);
      return;
    }
    const choice = chooseExitedRestart(after.binding, after.workspace, catalog);
    if (choice.kind === "refused") {
      fail(ROW_RESUME_FAILURE);
      return;
    }
    let createOptions: CreateInstanceOptions;
    let expectedSessionId: string | undefined;
    if (choice.kind === "saved") {
      const admitted = hostService.admitSavedConversation(catalog, choice.row);
      if (admitted.status === "refused") {
        fail(savedRefusalNotice(admitted.reason));
        return;
      }
      // The exact branded admission is passed verbatim; the manager owns the
      // launch-time file revalidation and known-owned duplicate fence. The
      // replacement must report exactly this saved conversation to qualify.
      expectedSessionId = admitted.admission.sessionId;
      createOptions = { workspace: admitted.admission.workspace, savedSession: admitted.admission };
    } else {
      // Positive known-unsaved binding plus an issue-free, safely absent
      // catalog: a fresh child in the SAME exited owned workspace.
      createOptions = { workspace: choice.cwd };
    }
    if (controller.signal.aborted || shutdownRequested || manager !== owner) return;
    // The spawn starts here: the per-row map now fences duplicates, and any
    // later UI/listing cancel must never discard this already-started child.
    record.spawned = true;
    let createdId: string;
    // The replacement is a NEW, independently remembered slot until it actually
    // replaces the old placeholder: adopting it into the old slot before
    // readiness succeeds would collapse two visible rows into one persisted
    // entry and lose a retained row without any explicit removal. The stable
    // slot moves only when the old placeholder is removed below.
    try {
      createdId = await owner.create(createOptions);
    } catch (error) {
      if (shutdownRequested || !sidebar) return;
      sidebar.failRowResume(requestId,
        isDuplicateOwnedLaunchFailure(error)
          ? "That saved conversation is already open in this host"
          : ROW_RESUME_FAILURE);
      syncRosterAndSchedule();
      return;
    }
    // PTY spawn alone is not readiness: the replacement must independently own
    // a live process AND report a genuine authenticated CURRENT conversation
    // (exactly the requested saved id for a saved restart) before the old
    // exited placeholder may be replaced. This wait is event-driven through the
    // manager's existing onChange callback, bounded by one deadline, and is not
    // settled by a UI/listing cancellation.
    const readiness = await awaitRowReadiness(createdId, expectedSessionId);
    if (readiness !== "ready") {
      if (shutdownRequested || !sidebar) return;
      sidebar.failRowResume(requestId, ROW_RESUME_FAILURE);
      syncRosterAndSchedule();
      return;
    }
    // Only the actual ready success replaces the old exited placeholder. The
    // replacement completes independently of any UI/listing abort, but the
    // FULL readiness predicate is revalidated at this final fence: synchronous
    // status frames can clear or change the current binding (or the saved id)
    // after the waiter resolved but before this continuation ran.
    if (shutdownRequested || !sidebar) return;
    let createdView: NativeInstanceView | undefined;
    try {
      createdView = owner.list().find((candidate) => candidate.id === createdId);
    } catch {
      createdView = undefined;
    }
    let finalReadiness: RowResumeReadiness;
    try {
      finalReadiness = rowResumeReadiness(createdView, expectedSessionId);
    } catch {
      finalReadiness = "failed";
    }
    if (finalReadiness !== "ready") {
      sidebar.failRowResume(requestId, ROW_RESUME_FAILURE);
      syncRosterAndSchedule();
      return;
    }
    // Complete the UI before the old placeholder is removed so the synchronous
    // roster notification cannot invalidate a still-current deliberate intent.
    syncRosterAndSchedule();
    // Roster synchronization can synchronously initiate shutdown on a listing
    // or metadata failure; that fail-closed path must retain the recovery
    // placeholder instead of completing the restart mid-shutdown.
    if (shutdownRequested || !sidebar) return;
    sidebar.completeRowResume(requestId, oldId, createdId);
    removeExitedRow(oldId, { replaced: true, replacementId: createdId });
    reconcileLayout(true);
  }

  /**
   * What one {@link removeExitedRow} call established about THIS host's removal
   * authority. Only `"removed"` claims anything: `"retained"` is the manager
   * refusing to settle the row (so the row and whatever it still owns, possibly
   * a live PTY, stand untouched), and `"failed"` is a manager authority that
   * threw, leaving its effect unobservable.
   */
  type RowRemovalOutcome = "removed" | "retained" | "failed";

  /**
   * Remove one row, optionally completing a confirmed deliberate replacement.
   *
   * A successful replacement transfers its stable roster slot into the old
   * placeholder's position: the slot id, its remembered position, and its
   * active-slot mapping all follow the replaced row, so restarting A in an A,B
   * roster never reorders it to B,A. The transfer happens only after the old
   * row's removal is confirmed, and synchronous roster synchronization is
   * suppressed across that confirmation so the old slot cannot be dropped
   * before the transfer runs.
   *
   * Returns what this host's removal authority established, so the shared close
   * core can report truthful facts instead of a notice: only `"removed"` is a
   * positive claim, `"retained"` is an authority refusal (nothing was settled),
   * and `"failed"` is a thrown authority whose effect is unobservable.
   * `notify: false` is for the owner-side Close provider: it holds back only
   * this host's own removal notices. Every other effect — the ghost set, the
   * roster slot and remembered record, the replacement slot transfer, the
   * remembered active row, the displayed local content target, the roster
   * redraw, the roster persist, and the layout reconcile — is unchanged for
   * every caller.
   */
  function removeExitedRow(
    id: string,
    options?: { readonly replaced?: boolean; readonly replacementId?: string; readonly notify?: boolean },
  ): RowRemovalOutcome {
    if (!manager || !sidebar) return "retained";
    const replacing = options?.replaced === true;
    const notify = options?.notify !== false;
    const replacementId = options?.replacementId;
    const oldSlot = rowSlots.get(id);
    const replacementSlot = replacementId === undefined ? undefined : rowSlots.get(replacementId);
    const replacementRecord = replacementSlot === undefined ? undefined : roster.getLocal(replacementSlot);
    const transferable = replacing && replacementId !== undefined && oldSlot !== undefined
      && replacementSlot !== undefined && replacementSlot !== oldSlot
      && replacementRecord !== undefined && roster.getLocal(oldSlot) !== undefined;
    const wasSyncing = rosterSyncInProgress;
    if (replacing) sidebar.noteRowReplacement(id);
    let removed = false;
    try {
      if (replacing) rosterSyncInProgress = true;
      // Closing the old row publishes the inventory. The replacement already names
      // the old slot there, or a paired viewer would see the session disappear and
      // drop its place (#1292).
      if (transferable) rowSlots.set(replacementId, oldSlot);
      removed = manager.closeExited(id);
    }
    catch {
      if (replacing) sidebar.clearRowReplacement(id);
      else if (notify) { sidebar.showError(REMOVE_FAILURE_MESSAGE); scheduleRedraw(); }
      return "failed";
    } finally {
      if (transferable && !removed) rowSlots.set(replacementId, replacementSlot);
      rosterSyncInProgress = wasSyncing;
    }
    if (!removed && !replacing) {
      // A settled error row without an owned PTY exit is closed only through
      // the manager's own closeError authority. Resume replacements never get
      // this fallback: they remain closeExited-only.
      const outcome = tryCloseError(manager, id, notify);
      if (outcome === "closed") removed = true;
      else if (outcome === "failure") return "failed"; // generic failure already shown
    }
    if (!removed) {
      // An already-removed placeholder is tolerated; nothing else is touched.
      if (replacing) sidebar.clearRowReplacement(id);
      else if (notify) { sidebar.showError(REMOVE_REFUSED_MESSAGE); scheduleRedraw(); }
      return "retained";
    }
    removedExitedIds.add(id);
    let slotTransferred = false;
    if (transferable) {
      // Updating an existing canonical entry keeps its original remembered
      // position; the replacement's own appended slot is dropped at the same
      // moment, and no remote entry moves.
      roster.setLocal({ ...replacementRecord, slotId: oldSlot, rowId: replacementId });
      roster.deleteLocal(replacementSlot);
      rowSlots.delete(id);
      if (rememberedActiveSlot === replacementSlot) rememberedActiveSlot = oldSlot;
      slotTransferred = true;
    }
    if (contentTarget?.kind === "local" && contentTarget.id === id) {
      contentTarget = undefined;
      contentSelectionGeneration += 1;
    }
    // Authoritatively settled removal never activates a sibling or loses its owner.
    syncRosterAndSchedule();
    if (slotTransferred) {
      // The transferred record is a fact of THIS host's roster authority, not of
      // the manager, and the manager change that already published the rows
      // happened before the transfer. Ask the owning-host service for one more
      // guarded observation so a live inventory watcher never keeps facts of the
      // replaced record. No slot state is copied or cached here;
      // the service re-reads the same authority through the same accessor.
      hostService.notifyRosterAuthorityChange();
    }
    reconcileLayout(true);
    return "removed";
  }

  /**
   * Deliberate-removal fallback for an error row whose closeExited refused:
   * call the optional manager closeError only when the exact current manager
   * row is still in "error" lifecycle. A missing method or a refusal leaves
   * the decision to the caller; a thrown closeError reports the generic
   * failure and keeps the row. No signal, sibling, or other fallback.
   */
  function tryCloseError(owner: OwningHostManager, id: string, notify: boolean): "closed" | "not-applicable" | "failure" {
    const closeError = owner.closeError;
    if (typeof closeError !== "function") return "not-applicable";
    if (hostService.readRow(id)?.lifecycle !== "error") return "not-applicable";
    try {
      return closeError.call(owner, id) === true ? "closed" : "not-applicable";
    } catch {
      if (notify) { sidebar?.showError(REMOVE_FAILURE_MESSAGE); scheduleRedraw(); }
      return "failure";
    }
  }

  /**
   * The host's ONE row close: stop one owned row, then remove its row only
   * after the manager POSITIVELY reports the exit.
   *
   * The local `d`/Delete route drives this with `notify: true` and gets exactly
   * the notices it always got; the owner-side Close provider drives it with
   * `notify: false` and reads the returned facts instead of writing anything to
   * this host's screen. Both routes share one per-row `rowStopTasks` fence (so
   * one row has one stop ladder and a duplicate request never re-signals or
   * queues a second one), the same authority re-check before the manager is
   * addressed and after its await, the same {@link removeExitedRow} bookkeeping
   * (ghost set, roster slot and remembered record, remembered active row,
   * displayed local content target, roster redraw, roster persist, layout
   * reconcile), and the same shutdown barrier: teardown already awaits every task
   * in `rowStopTasks`, so a close accepted here joins it with no second registry
   * and no new unbounded await.
   *
   * The facts say only what this host observed. `confirmed` runs the manager's
   * existing bounded ladder (graceful request, then TERM, then the owned-handle
   * kill) and adds no force of its own; nothing here signals a sibling, cancels
   * an in-flight restart or resume, reports a sent signal or an acknowledgement as
   * an exit, or deletes a saved conversation. An outcome this host did not
   * positively settle stays `unknown` instead of becoming a claim that nothing was
   * submitted.
   */
  function startRowClose(
    owner: OwningHostManager,
    id: string,
    confirmed: boolean,
    notify: boolean,
  ): Promise<OwnerCloseFacts> {
    const task = (async (): Promise<OwnerCloseFacts> => {
      // Publish duplicate fencing before even a synchronously throwing adapter.
      await Promise.resolve();
      try {
        // That yield is the only window in which this row's close is registered and
        // the adapter has not been addressed. Teardown may have begun or the run
        // replaced inside it, and the captured manager must not be written to
        // afterwards, so the host's authority is re-read here rather than after a
        // stop this host no longer owns. This close signalled nothing, and the row's
        // fate from here is unobservable, so the same conservative fact as the
        // post-stop fence applies.
        if (shutdownRequested || manager !== owner) return { kind: "unknown" };
        const stop = owner.stop;
        if (typeof stop !== "function") {
          // A manager that cannot stop refuses honestly: no signal, no startup
          // failure, and the local route keeps its existing bounded notice. This is
          // a positive pre-call proof that nothing was submitted.
          if (notify && !shutdownRequested && sidebar) { sidebar.showError(REMOVE_FAILURE_MESSAGE); scheduleRedraw(); }
          return { kind: "refused" };
        }
        const slotId = rowSlots.get(id);
        // A submitted Stop ends automatic restarts unless it only asks to confirm (or throws, below).
        if (confirmed) cancelAutoRetry(slotId);
        const result = await stop.call(owner, id, { confirmed: confirmed === true });
        if (!confirmed && result.status !== "confirmation-required") cancelAutoRetry(slotId);
        // Teardown began, or this is no longer the host's manager run: what
        // happened to the child is unknown, and nothing may be re-sent or
        // re-signalled on its behalf, so no exit or removal is claimed.
        if (shutdownRequested || manager !== owner) return { kind: "unknown" };
        if (result.status === "exited") {
          // Removal follows a positive exit and nothing else, through the one
          // path that owns this host's roster bookkeeping. The exit itself was
          // observed, so a clean refusal to remove truthfully reports a stopped row
          // this host kept; a removal authority that threw leaves even the row's
          // presence unobservable.
          const removal = removeExitedRow(id, { notify });
          return removal === "removed" ? { kind: "removed" }
            : removal === "failed" ? { kind: "unknown" }
              : { kind: "stopped-retained" };
        }
        // Every non-exited outcome keeps the row, its registration, this host's
        // surface, and its ownership exactly as they were; the local route keeps
        // the notice and the roster restatement it always produced.
        if (notify && sidebar) {
          sidebar.showError(result.status === "confirmation-required"
            ? ROW_STOP_CONFIRMATION_MESSAGE
            : REMOVE_REFUSED_MESSAGE);
          syncRosterAndSchedule();
        }
        // `unconfirmed` is this manager's own report that its bounded ladder ended
        // without an exit. `unavailable` is ambiguous: the manager can report it
        // AFTER accepting the shutdown request, when its record or the manager
        // itself went away during the await, and another adapter build can report a
        // status this host does not recognize. Neither proves that nothing was
        // submitted, so both stay unknown instead of becoming a refusal.
        return result.status === "confirmation-required"
          ? { kind: "confirmation-required" }
          : result.status === "unconfirmed"
            ? { kind: "unconfirmed" }
            : { kind: "unknown" };
      } catch {
        cancelAutoRetry(rowSlots.get(id));
        // The manager threw, so whether it signalled anything is unknown. The
        // local route keeps its existing bounded failure notice; no exit,
        // removal, or cleanup is ever claimed for either route.
        if (notify && !shutdownRequested && sidebar) { sidebar.showError(REMOVE_FAILURE_MESSAGE); scheduleRedraw(); }
        return { kind: "unknown" };
      } finally {
        rowStopTasks.delete(id);
      }
    })();
    rowStopTasks.set(id, task);
    return task;
  }

  /**
   * The local `d`/Delete route: the shared close core with this host's notices.
   * Its preconditions and duplicate handling are exactly what they were before
   * the core existed — a row with an in-flight close is simply ignored.
   */
  function launchRowStop(id: string, confirmed: boolean): void {
    if (!manager || !sidebar || rowStopTasks.has(id)) return;
    void startRowClose(manager, id, confirmed, true);
  }

  /**
   * The ONE owner-side Close provider. It closes one row of THIS host by reusing
   * {@link startRowClose} — the exact stop-and-exit-only-removal core the local
   * route uses, with the same per-row fence and roster bookkeeping — and answers
   * with fixed facts only.
   *
   * Nothing is enabled by this phase: no capability is advertised, no frame
   * carries a close, and no coordinator code calls this handler. Only a future
   * owner endpoint behind the current TLS-proved peer key and the current
   * directional receiving grant can reach it, and that endpoint must reauthorize
   * before writing any reply.
   *
   * The request is resolved ONLY against this owner's authoritative inventory,
   * never against a viewer's local manager, and it needs no native conversation
   * tuple, no displayed or selected row, no viewer, no controller lease, and no
   * local popup or setting. It is notice-free toward this host's operator (the
   * requester gets the facts instead) while the shared core still performs its
   * normal roster redraw, status, and persistence-warning paths.
   *
   * The facts never overstate what this host saw. `removed` is the manager's own
   * confirmed removal — after an exit this host actually observed (a row already in
   * `exited` lifecycle, or a stop that reported one) or under its settled
   * launch-error removal authority — while `stopped-retained` requires an exit this
   * host actually observed. An `error` row takes the same route the local
   * `d`/Delete route takes for that same row: the manager's real stop when it
   * reports the child live, its own settled-removal authority when it reports the
   * child settled. A refusal is reserved for authority this host positively
   * established before any call; an ambiguous result after a stop was addressed,
   * and any thrown authority, reports `unknown`, which claims neither removal nor
   * retention.
   */
  async function closeOwnedSession(request: OwnerCloseRequest): Promise<OwnerCloseFacts> {
    // Fence teardown and the one manager run before anything is read or written.
    const owner = manager;
    if (owner === undefined || shutdownRequested) return { kind: "refused" };
    // An inventory that cannot be observed is unknown; a different owner run or
    // a row this run does not have is refused. None of these reads writes,
    // signals, stops, or removes anything.
    let inventory: OwningHostInventorySnapshot | undefined;
    try {
      inventory = hostService.readInventorySnapshot();
    } catch {
      inventory = undefined;
    }
    if (inventory === undefined) return { kind: "unknown" };
    if (inventory.hostRunId !== request.hostRunId) return { kind: "refused" };
    const unavailableSlot = slotIdFromRosterErrorItemId(request.rowId);
    if (unavailableSlot !== undefined) {
      // A listed session with no process (#922) has nothing to stop: Close forgets
      // the slot exactly as local Delete does, unless it is being reopened.
      const record = roster.getLocal(unavailableSlot);
      if (record === undefined || record.rowId !== undefined) return { kind: "refused" };
      if (rowResumeTasks.has(request.rowId)) return { kind: "busy" };
      removeRosterEntry(unavailableSlot);
      return { kind: "removed" };
    }
    const row = inventory.rows.find((candidate) => candidate.id === request.rowId);
    if (row === undefined) return { kind: "refused" };
    // One close per row: an in-flight close already owns this row's stop ladder,
    // and a second request never re-signals or queues behind it.
    if (rowStopTasks.has(request.rowId)) return { kind: "busy" };
    // An already exited row is REMOVED, never blindly stopped: it may own no
    // PTY at all, and only the manager's own removal authority may settle it.
    // This is the same route local d/Delete takes, and it takes no await, so no
    // stale authority is possible here. Its lifecycle IS a positive exit, so a
    // clean refusal still reports the observed stop honestly; a thrown authority
    // leaves even the row's presence unobservable.
    if (row.lifecycle === "exited") {
      const outcome = removeExitedRow(request.rowId, { notify: false });
      if (outcome === "removed") return { kind: "removed" };
      return outcome === "failed" ? { kind: "unknown" } : { kind: "stopped-retained" };
    }
    // An error lifecycle is NOT a settlement: the manager can keep a live PTY
    // behind a fatal display or setup error, so the error badge alone is neither
    // exit nor removal authority. The owner close follows the manager's own read of
    // the child, exactly like the local `d`/Delete route for that row: a child the
    // manager reports LIVE goes through the shared core's real idle preflight and
    // existing bounded ladder (`confirmed` authorizes that ladder only), and only
    // an exit it then reports may lead to removal. A child the manager reports
    // SETTLED is removed by the manager's own authorities (`closeExited`, then the
    // lifecycle-gated `closeError`) and never blindly stopped; a refusal settled
    // nothing and a thrown authority is unobservable, and neither claims an exit.
    // Anything else — a live state this host cannot read — is refused without
    // signalling anything, because no inference from a badge is authority.
    if (row.lifecycle === "error") {
      if (row.hasLiveProcess === true) return startRowClose(owner, request.rowId, request.confirmed, false);
      if (row.hasLiveProcess !== false) return { kind: "refused" };
      const outcome = removeExitedRow(request.rowId, { notify: false });
      if (outcome === "removed") return { kind: "removed" };
      return outcome === "failed" ? { kind: "unknown" } : { kind: "refused" };
    }
    // A live row goes through the shared core with the manager's real idle
    // preflight. `confirmed` authorizes only the existing bounded ladder, never
    // a force, and the core re-checks teardown and manager identity before the
    // stop and after its await before removing anything.
    return startRowClose(owner, request.rowId, request.confirmed, false);
  }

  /**
   * The ONE owner-side rowless Create provider. It creates one blank child in THIS
   * host's exact current run by reusing the very seam the local New action uses —
   * {@link OwningHostService.startNewSession} with the submitted workspace — and
   * answers with fixed facts only.
   *
   * No workspace deduplication, cwd substitution, trimming, form bookkeeping,
   * selection, or focus change. The owner alone checks the submitted workspace.
   * The request's run is resolved against this owner's authoritative inventory, which is
   * read before the create for the exact run and after it for the row that actually
   * came up, and it needs no native conversation tuple, displayed or selected row,
   * viewer, controller lease, or local popup or setting. It is notice-free toward
   * this host's operator (the requester gets the facts instead) while the service's
   * normal roster redraw and persistence-warning paths still run.
   *
   * The facts never overstate what this host saw. `started` requires the row to be
   * alive with a live process in THIS run's own post-create inventory. `unconfirmed`
   * is an addressed create that produced nothing usable (a not-ready or failed
   * create may have left an error row, which this fact neither removes nor
   * describes). `workspace-missing` is a definite pre-row refusal from New's
   * missing-workspace check. `refused` is reserved for authority or identity this
   * host positively established before any create was invoked, including the minimal
   * re-proof checked immediately before that invocation. A throwing manager, an
   * interrupted run, an unexpected duplicate, or an unrecognized status is
   * `unknown` and claims neither a child nor its absence.
   */
  async function createOwnedSession(
    request: OwnerCreateRequest,
    stillAuthorized: () => boolean,
  ): Promise<OwnerCreateFacts> {
    const creation = ownerCreationOptions(request);
    if (!creation) return { kind: "refused" };
    // A blank create has no saved-conversation duplicate fence: the canonical form
    // text is forwarded verbatim and the manager applies its own existing launch
    // semantics.
    return startOwnedCreate(request.hostRunId, stillAuthorized, {
      workspace: request.workspace,
      // Opt-in creation of THIS owner's workspace inside the same one create, after
      // every admission above and in startOwnedCreate; absent keeps the exact options.
      ...creation,
    });
  }

  /**
   * The ONE owner-side create core behind every owner create provider — blank
   * Create, native Create, and prompted SessionSpawn — so none keeps its own copy
   * of the run fence, the final re-proof, or the facts classification.
   *
   * Order is the contract: teardown and the one manager run are fenced first; the
   * inventory read before the create must name the EXACT requested run (another
   * run is refused, an unreadable one unknown); the caller's own `admit` check
   * (for example the owner's own native catalog) runs next; the transport's
   * minimal re-proof is checked IMMEDIATELY before the create is invoked — after
   * every callout above — so a Revoke, a replaced grant, or a retired channel that
   * landed after admission never starts a child. The create itself is the very
   * {@link OwningHostService.startNewSession} seam the local New action uses for
   * blank and native New, or the ordinary start for prompted SessionSpawn.
   * Neither selects, activates, or focuses anything.
   *
   * The facts never overstate what this host saw. `started` requires the row to be
   * alive with a live process in THIS run's own post-create inventory. `unconfirmed`
   * is an addressed create that produced nothing usable (a not-ready or failed
   * create may have left an error row, which this fact neither removes nor
   * describes). `workspace-missing` is New's definite pre-row refusal. `refused`
   * is reserved for authority or identity established before any create was invoked.
   * A throwing manager, an
   * interrupted run, an unexpected duplicate, or an unrecognized status is
   * `unknown` and claims neither a child nor its absence.
   */
  async function startOwnedCreate(
    hostRunId: string,
    stillAuthorized: () => boolean,
    createOptions: CreateInstanceOptions,
    admit: () => boolean = () => true,
  ): Promise<OwnerCreateFacts> {
    // Fence teardown and the one manager run before anything is read or written.
    if (manager === undefined || shutdownRequested) return { kind: "refused" };
    // An inventory that cannot be observed is unknown, and another owner run is
    // refused. Neither read starts, writes, selects, activates, or focuses anything.
    let before: OwningHostInventorySnapshot | undefined;
    try {
      before = hostService.readInventorySnapshot();
    } catch {
      before = undefined;
    }
    if (before === undefined) return { kind: "unknown" };
    if (before.hostRunId !== hostRunId) return { kind: "refused" };
    let admitted = false;
    try {
      admitted = admit() === true;
    } catch {
      admitted = false;
    }
    if (!admitted) return { kind: "refused" };
    let authorized = false;
    try {
      authorized = stillAuthorized() === true;
    } catch {
      authorized = false;
    }
    if (!authorized || shutdownRequested) return { kind: "refused" };
    let outcome: StartedNewSessionOutcome;
    try {
      const proof = isWorkspaceClone(createOptions.createWorkspace)
        ? () => !shutdownRequested && hostService.readInventorySnapshot()?.hostRunId === hostRunId
          && admit() === true && stillAuthorized() === true
        : undefined;
      outcome = await (createOptions.initialRequest === undefined
        ? hostService.startNewSession(createOptions, proof)
        : hostService.startSession(createOptions, proof));
    } catch {
      return { kind: "unknown" };
    }
    if (outcome.status === "missing-workspace") return { kind: "workspace-missing" };
    if (outcome.status === "clone-failed") return { kind: "clone-failed", reason: outcome.reason };
    // Not-ready and failed are addressed operations that produced nothing usable.
    if (outcome.status === "not-ready" || outcome.status === "failed") {
      return { kind: "unconfirmed" };
    }
    // `duplicate` is never a saved-duplicate refusal here, because no owner create
    // has a duplicate fence at all; an interrupted run and any unrecognized status
    // are equally unobservable.
    if (outcome.status !== "started") return { kind: "unknown" };
    // `started` requires this exact run's own post-create inventory to report the
    // row alive with a live process. An unreadable inventory, or one belonging to a
    // different run, cannot establish that nothing usable came up: a live child may
    // already exist and merely be unobservable, so both stay `unknown`. Only an
    // observable row that is absent, starting, errored, or exited is `unconfirmed`.
    let after: OwningHostInventorySnapshot | undefined;
    try {
      after = hostService.readInventorySnapshot();
    } catch {
      after = undefined;
    }
    if (after === undefined) return { kind: "unknown" };
    if (after.hostRunId !== hostRunId) return { kind: "unknown" };
    const row = after.rows.find((candidate) => candidate.id === outcome.id);
    if (row === undefined || row.lifecycle !== "alive" || row.hasLiveProcess !== true) {
      return { kind: "unconfirmed" };
    }
    if (createOptions.initialRequest) void messaging.launch(outcome.id);
    return { kind: "started", hostRunId: after.hostRunId, rowId: outcome.id };
  }

  /**
   * This host's native session DEFINITIONS (#493): the native session view of
   * the ONE already-resolved configuration list — exactly the Claude and Codex
   * default targets, never a named external worker profile. It is a static
   * definition, not an availability observation: it says which targets this
   * host's launcher was built for, never that their executables exist right now.
   *
   * It is what remembered-row restoration maps onto (the actual launcher still
   * resolves the executable at that launch), what the fresh probe below probes,
   * and the synchronous last-instant definition re-proof of an owner create. A
   * host with no real native launch support, no manager, or a teardown in
   * progress defines nothing, which every caller treats as "nothing may be
   * launched" rather than as a default.
   */
  function definedNativeCliTargets(): readonly RemoteNativeCliTarget[] {
    if (nativeCliLaunch === undefined || shutdownRequested || manager === undefined) return [];
    return projectNativeCliNewSessionTargets(nativeCliTargets);
  }

  /**
   * The ONE fresh read-only native launch probe of this host (#493).
   *
   * For each defined native session target it asks the ACTUAL configured
   * launcher — the very function the manager calls for a native row — to
   * prepare that target's pure launch descriptor against this host's startup
   * working directory and a clone of the normal child environment, with no
   * status hook, no startup request, and no restoration: the launcher's own
   * command resolution, canonicalization, and argument/platform guards decide.
   * Such a descriptor stages nothing (no hook artifact, no owned backend, no
   * child), so the probe creates no process, file, setting, or registry entry;
   * the descriptor is discarded. A target whose preparation throws (most often
   * an executable that is not installed) is simply not available now.
   *
   * There is no second command detector, no version check, no cache, and no
   * timer: every caller gets a fresh answer, and the answer is an observation
   * for this moment only. Each actual launch re-resolves its executable against
   * its own workspace again, so the probe never authorizes a launch by itself.
   * A host whose manager is gone or whose teardown began reports nothing.
   *
   * This one function feeds the owner's advertised catalog and native create
   * admission (through the coordinator), the owner's prompted native spawn,
   * this host's own routed native SessionSpawn, SessionHosts `ownKinds`, and the
   * local New form's native choices.
   */
  async function probeNativeCliTargets(): Promise<readonly RemoteNativeCliTarget[]> {
    const launch = nativeCliLaunch;
    const definitions = definedNativeCliTargets();
    if (launch === undefined || definitions.length === 0) return Object.freeze([]);
    const probed = await Promise.all(definitions.map(async (target) => {
      try {
        await launch(target.backend, {
          workspace: snapshot.startupCwd,
          env: { ...snapshot.env },
          targetId: target.id,
        });
        return target;
      } catch {
        return undefined;
      }
    }));
    // Teardown that began during the probe withdraws every answer.
    if (shutdownRequested || manager === undefined || nativeCliLaunch !== launch) return Object.freeze([]);
    return Object.freeze(probed.filter((target): target is RemoteNativeCliTarget => target !== undefined));
  }

  /** True only when one fresh probe finds this backend's default target launchable now. */
  async function nativeKindAvailableNow(kind: NativeCliBackend): Promise<boolean> {
    try {
      const probed = await probeNativeCliTargets();
      return findRemoteNativeCliTarget(probed, kind, NATIVE_CLI_DEFAULT_TARGET_IDS[kind]) !== null;
    } catch {
      return false;
    }
  }

  /**
   * The ONE owner-side rowless NATIVE create provider.
   *
   * It is the native sibling of {@link createOwnedSession} and reuses the same
   * seams and the same fixed facts: the very {@link OwningHostService.startNewSession}
   * call the local New action uses, now with the operator-chosen backend and
   * target id, plus the same pre-create run fence and the same authoritative
   * post-create live-row observation. Nothing else about the local New route
   * happens here: no duplicate fence, no path resolution or cwd substitution, no
   * trimming, no form bookkeeping, no row selection, and no activation or focus
   * change — the owner's launch path validates the workspace here and is
   * focus-free by construction.
   *
   * The requested backend and target id are resolved ONLY against this owner's own
   * current advertised catalog, immediately and again immediately before the
   * launch: a requester's configured id, a label match, a backend-only match, or a
   * withdrawn target is a refusal, never a default, never the other backend, and
   * never a Pi create. No arbitrary command, argument, environment, executable
   * path, or credential is expressible in the request, so none can reach the
   * launcher; this host's own configured launcher owns discovery, argv, and
   * environment exactly as it does for a local native New.
   */
  async function createNativeOwnedSession(
    request: OwnerNativeCreateRequest,
    stillAuthorized: () => boolean,
  ): Promise<OwnerCreateFacts> {
    // Fence real native launch support before anything is read.
    if (nativeCliLaunch === undefined) return { kind: "refused" };
    const creation = ownerCreationOptions(request);
    if (!creation) return { kind: "refused" };
    // This owner's OWN current catalog is the only thing that can authorize the
    // target. A miss is a positive pre-invocation establishment, so `refused`. The
    // canonical form text is forwarded verbatim: the owner's own launcher applies
    // its existing home/cwd resolution for ITS machine.
    return startOwnedCreate(request.hostRunId, stillAuthorized, {
      workspace: request.workspace,
      backend: request.backend,
      nativeCliTarget: request.targetId,
      ...creation,
    }, () => findRemoteNativeCliTarget(definedNativeCliTargets(), request.backend, request.targetId) !== null);
  }

  /**
   * The ONE owner-side prompted SessionSpawn provider (issue #493): a paired
   * requester asked THIS host to launch one `pi`, `claude`, or `codex` child with
   * an exact workspace, title, and initial prompt in this exact run.
   *
   * It uses the same owner admission core, {@link startOwnedCreate}, with the
   * existing prompted start path and its one initial-request option. `pi` is the
   * ordinary Pi startup request. A native kind maps ONLY to this owner's own
   * default target for that backend, and only while this owner's own catalog
   * advertises it; anything else is refused before a create, never served by
   * another backend, a configured worker profile, or a Pi fallback. The workspace
   * is interpreted and validated HERE by this host's own launch path; nothing
   * about the requester's filesystem is consulted. Background only: nothing is
   * selected, activated, or focused, and a `started` fact is a launch, never
   * prompt completion.
   */
  async function spawnOwnedSession(
    request: OwnerSessionSpawnRequest,
    stillAuthorized: () => boolean,
  ): Promise<OwnerCreateFacts> {
    const kind = request.kind;
    const initialRequest = { title: request.title, prompt: request.prompt };
    // Opt-in creation of THIS owner's workspace, performed only inside the one
    // admitted create below; the requester never touched this host's filesystem.
    const createWorkspace = ownerCreationOptions(request);
    if (!createWorkspace) return { kind: "refused" };
    if (kind === "pi") {
      return startOwnedCreate(request.hostRunId, stillAuthorized, {
        workspace: request.workspace,
        initialRequest,
        ...createWorkspace,
      });
    }
    if (!isNativeCliBackend(kind) || nativeCliLaunch === undefined) return { kind: "refused" };
    const targetId = NATIVE_CLI_DEFAULT_TARGET_IDS[kind];
    // The prompted lane has no catalog read in the transport, so the one fresh
    // probe is consulted here: a kind whose default target is not launchable now
    // is refused before any create, never served by another backend or Pi.
    if (!await nativeKindAvailableNow(kind)) return { kind: "refused" };
    return startOwnedCreate(request.hostRunId, stillAuthorized, {
      workspace: request.workspace,
      backend: kind,
      nativeCliTarget: targetId,
      initialRequest,
      ...createWorkspace,
    }, () => findRemoteNativeCliTarget(definedNativeCliTargets(), kind, targetId) !== null);
  }

  // --- Requester-side routed SessionSpawn (issue #493). ---

  /**
   * The ONE routed SessionSpawn handler for a child of THIS host. The broker
   * delivers only routed requests here (`host` and/or `kind` present); the legacy
   * three-field request keeps its unchanged own-host Pi route.
   *
   * An omitted `host` means the requesting child's OWN host — this one — whatever
   * any viewer currently displays; the `kind` then goes through the same local
   * spawn admission as the legacy request. A present `host` names exactly one
   * existing paired destination by its saved-destination id; there is no local
   * alias, name or label lookup, default, or substitution, and an unknown,
   * unavailable, unsupported, or unauthorized destination settles without any
   * local launch, connection, pairing, grant, or retry.
   *
   * On the own-host route the parent proof travels into the one local create
   * (`OwningHostService.spawnRequestedChild`), which re-reads it as its last
   * admission in the same synchronous stretch as the manager create. That is
   * what lets a native MCP lane's exact per-call proof, not only a Pi
   * registration's, gate this host's own create: a lane that fell or a request
   * cancelled before that moment admits nothing, and a child admitted before it
   * is never rolled back.
   */
  async function routeSpawnRequest(
    parentInstanceId: string,
    request: SessionSpawnInput,
    parentStillCurrent: () => boolean,
  ): Promise<SessionSpawnOutcome> {
    if (shutdownRequested) return "failed";
    if (request.host === undefined) {
      // An own-host native kind is admitted only while the one fresh probe finds
      // that backend's default target launchable; otherwise nothing is created
      // (the launch itself still re-resolves the executable). Pi is unchanged.
      if (isNativeCliBackend(request.kind)) {
        if (!await nativeKindAvailableNow(request.kind)) return "failed";
        if (shutdownRequested || !proveCurrent(parentStillCurrent)) return "failed";
      }
      return hostService.spawnRequestedChild(
        parentInstanceId,
        request,
        () => !shutdownRequested && proveCurrent(parentStillCurrent),
      );
    }
    return spawnOnPairedHost(request.host, request, parentStillCurrent);
  }

  /** Contained re-read of one manager-supplied parent proof. */
  function proveCurrent(proof: () => boolean): boolean {
    try {
      return proof() === true;
    } catch {
      return false;
    }
  }

  /**
   * Submit one routed SessionSpawn to an existing paired owner through the ONE
   * coordinator's Create controller. The destination's current owner run is
   * resolved once, from this host's own current observation of that exact
   * destination id, and the coordinator re-proves it, the pin, the identity, and
   * the negotiated capability at its write boundary. The parent registration is
   * re-proved inside that same boundary, so a parent that exited, was stopped, or
   * lost its registration never submits. Nothing is retried; a throw after the
   * handoff is `unknown`.
   */
  async function spawnOnPairedHost(
    hostId: string,
    request: SessionSpawnInput,
    parentStillCurrent: () => boolean,
  ): Promise<SessionSpawnOutcome> {
    const controller = ownerCreateController();
    if (controller === undefined || typeof controller.spawnSession !== "function") return "failed";
    let supported = false;
    try {
      supported = controller.supportsSessionSpawn?.(hostId) === true;
    } catch {
      supported = false;
    }
    if (!supported) return "failed";
    // Creation intent goes only to a destination that negotiated it; it is never
    // dropped, and this requester never stats or creates the remote path itself.
    const creation = ownerCreationOptions(request);
    if (!creation || (creation.createWorkspace && !peerSupportsCreation(controller, hostId, creation.createWorkspace))) {
      return "failed";
    }
    const destination = peerUiSnapshot?.hosts?.find((candidate) => candidate.id === hostId);
    const hostRunId = destination?.roster.hostRunId;
    if (destination === undefined || typeof hostRunId !== "string" || hostRunId.length === 0) return "failed";
    const stillCurrent = (): boolean => {
      if (shutdownRequested) return false;
      try {
        return parentStillCurrent() === true;
      } catch {
        return false;
      }
    };
    if (!stillCurrent()) return "failed";
    let result: PeerCreateResult;
    const network = peerCoordinator?.readSessionMessaging?.();
    const destinationId = network?.destination(hostId);
    try {
      result = await controller.spawnSession({
        hostId,
        hostRunId,
        kind: request.kind ?? "pi",
        workspace: request.workspace,
        title: request.title,
        prompt: request.prompt,
        ...creation,
      }, { stillCurrent });
    } catch {
      return "unknown";
    }
    const outcome = sessionSpawnOutcomeOfPeerResult(result);
    if (outcome === "started" && network && destinationId && stillCurrent()
      && result.kind === "owner-result" && result.facts.kind === "started" && result.facts.hostRunId === hostRunId) {
      const address = await messaging.remoteLaunch(network, destinationId, hostRunId, result.facts.rowId);
      if (address && stillCurrent()) return { outcome, address };
    }
    return outcome;
  }

  // --- Requester-side read-only SessionHosts discovery (issue #493). ---

  /** One inspection that cannot complete: the broker reports it as unavailable, never as an empty listing. */
  function sessionHostsUnavailable(): Error {
    return new Error("session-host: SessionHosts inspection is unavailable");
  }

  /** Settle with `operation`, or reject as soon as the broker stops waiting. */
  function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(sessionHostsUnavailable());
    return new Promise<T>((resolve, reject) => {
      const abort = (): void => reject(sessionHostsUnavailable());
      signal.addEventListener("abort", abort, { once: true });
      operation.then(
        (value) => { signal.removeEventListener("abort", abort); resolve(value); },
        (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); },
      );
    });
  }

  /** Canonical closed kind list in display order. */
  function canonicalSessionKinds(kinds: ReadonlySet<SessionBackend>): readonly SessionBackend[] {
    return Object.freeze(SESSION_BACKENDS.filter((kind) => kinds.has(kind)));
  }

  /**
   * The ONE read-only SessionHosts answer for a child of THIS host.
   *
   * `ownKinds` describes the caller's OWN host — this one, whatever any viewer
   * currently displays — and comes from the same facts its own SessionSpawn uses:
   * Pi while this host's one manager is open and not tearing down, plus each
   * native backend whose default target the one fresh launch probe finds
   * launchable now. `hosts` lists the existing paired destination ids a routed
   * SessionSpawn could currently address (negotiated SessionSpawn on a connected
   * destination with a current owner run), each with the kinds observed for it:
   * Pi from that negotiated support, and native kinds ONLY from a fresh owner
   * probe — the destination's existing bounded catalog refresh, then its current
   * probed projection. A legacy or non-probing owner contributes no native kind.
   *
   * Ids are the raw saved-destination ids, unchanged, and each label is that
   * destination's existing saved friendly label from the same projection —
   * display metadata only, never identity, a selector, or authority. Nothing
   * here connects, pairs, regrants, retries, spawns, selects, focuses, or
   * changes visibility, and nothing about the requester's workspace is
   * consulted. A parent that is
   * no longer current, a teardown, an unreadable network state, a busy or failed
   * owner refresh, or a broker that stopped waiting makes the WHOLE inspection
   * unavailable: a partial answer is never reported as complete, and a refresh
   * that could not run is never reported as fresh availability or as absence.
   * A destination that is positively no longer addressable is simply not listed.
   * The snapshot is descriptive only; every spawn is revalidated at its
   * destination.
   */
  async function inspectSessionHosts(
    _parentInstanceId: string,
    context: SessionHostsRequestContext,
    parentStillCurrent: () => boolean,
  ): Promise<SessionHostsSnapshot> {
    const signal = context.signal;
    const stillCurrent = (): boolean => !shutdownRequested && !signal.aborted && proveCurrent(parentStillCurrent);
    if (!stillCurrent()) throw sessionHostsUnavailable();
    const [ownKinds, observations, own] = await untilAborted(Promise.all([
      ownSessionKinds(), pairedSessionHosts(), dependencies.hostObservation(),
    ]), signal);
    if (!stillCurrent()) throw sessionHostsUnavailable();
    // The final boundary: every paired observation is re-proved synchronously
    // against the CURRENT coordinator view, after all waiting is over and with no
    // await before the return, so a destination that disconnected, changed run,
    // or changed its native description while another wait was pending is never
    // reported with its earlier kinds. Each label is read from that same current
    // projection; a label change alone is display metadata, not a refusal.
    const hosts = confirmPairedObservations(observations);
    const ownHostId = peerCoordinator?.readSessionMessaging?.()?.hostId;
    return Object.freeze({
      ownKinds, hosts, ownHostName: machineLabel(), ...(ownHostId ? { ownHostId } : {}),
      ...(own.platform ? { ownPlatform: own.platform } : {}),
      ...(own.arch ? { ownArch: own.arch } : {}),
      ...(own.resources ? { ownResources: own.resources } : {}),
    });
  }

  /**
   * One paired destination's observation, with the facts it was derived from so
   * the final boundary can re-prove them.
   */
  interface PairedHostObservation {
    readonly entry: SessionHostsEntry;
    readonly hostRunId: string;
    readonly nativeIdentity: string;
  }

  /** Identity of everything the reported kinds depend on in one destination's native description. */
  function pairedNativeIdentity(host: PeerUiHost | undefined): string {
    const native = host?.nativeCli;
    return JSON.stringify([
      native?.supported ?? null,
      native?.availability ?? null,
      projectNativeCliNewSessionTargets(native?.targets ?? []).map((target) => [target.backend, target.id]),
    ]);
  }

  /**
   * Re-prove every observation against the current view: a destination that is
   * positively no longer addressable is omitted; one still addressable whose run
   * or native description moved makes the whole inspection unavailable.
   */
  function confirmPairedObservations(observations: readonly PairedHostObservation[]): readonly SessionHostsEntry[] {
    if (observations.length === 0) return Object.freeze([]);
    const coordinator = peerCoordinator;
    const controller = ownerCreateController();
    if (coordinator === undefined || controller === undefined) throw sessionHostsUnavailable();
    const current = readPeerSnapshotForDiscovery(coordinator);
    const confirmed: SessionHostsEntry[] = [];
    for (const observation of observations) {
      const host = (current.hosts ?? []).find((candidate) => candidate.id === observation.entry.id);
      if (host?.discoveryRefreshing && host.roster.state !== "current") throw sessionHostsUnavailable();
      if (host === undefined || !sessionSpawnHostAddressable(controller, host)) continue;
      if (host.roster.hostRunId !== observation.hostRunId
        || pairedNativeIdentity(host) !== observation.nativeIdentity) throw sessionHostsUnavailable();
      // The CURRENT saved label for the same id. A malformed label fails the
      // shared snapshot validator downstream (unavailable), never a substitute.
      const hostId = coordinator.readSessionMessaging?.()?.destination(observation.entry.id);
      confirmed.push(Object.freeze({
        id: observation.entry.id, label: host.label, kinds: observation.entry.kinds, ...(hostId ? { hostId } : {}),
        ...(host.hostObservation?.platform ? { platform: host.hostObservation.platform } : {}),
        ...(host.hostObservation?.arch ? { arch: host.hostObservation.arch } : {}),
        ...(host.hostObservation?.resources ? { resources: host.hostObservation.resources } : {}),
      }));
    }
    return Object.freeze(confirmed);
  }

  /** The caller's own host: Pi from the open manager, native kinds from one fresh probe. */
  async function ownSessionKinds(): Promise<readonly SessionBackend[]> {
    if (manager === undefined || shutdownRequested) throw sessionHostsUnavailable();
    const probed = await probeNativeCliTargets();
    if (manager === undefined || shutdownRequested) throw sessionHostsUnavailable();
    const kinds = new Set<SessionBackend>(["pi"]);
    for (const target of probed) {
      if (isNativeCliNewSessionTarget(target.backend, target.id)) kinds.add(target.backend);
    }
    return canonicalSessionKinds(kinds);
  }

  /** True while one destination is addressable by a routed SessionSpawn right now. */
  function sessionSpawnHostAddressable(controller: PeerCreateController, host: PeerUiHost | undefined): boolean {
    if (host === undefined || host.state !== "connected" || host.roster.state !== "current") return false;
    const hostRunId = host.roster.hostRunId;
    if (typeof hostRunId !== "string" || hostRunId.length === 0) return false;
    try {
      return typeof controller.spawnSession === "function" && controller.supportsSessionSpawn?.(host.id) === true;
    } catch {
      return false;
    }
  }

  /** The live coordinator view; an unreadable view is an unavailable inspection. */
  function readPeerSnapshotForDiscovery(coordinator: MainPeerCoordinator): PeerUiSnapshot {
    try {
      return coordinator.read();
    } catch {
      throw sessionHostsUnavailable();
    }
  }

  /** Every addressable paired destination with its freshly observed kinds. */
  async function pairedSessionHosts(): Promise<readonly PairedHostObservation[]> {
    const coordinator = peerCoordinator;
    const controller = ownerCreateController();
    // A host with no paired network, or one whose coordinator has no prompted
    // spawn lane, has no destination a routed SessionSpawn could address.
    if (coordinator === undefined || controller === undefined || typeof controller.spawnSession !== "function") {
      return Object.freeze([]);
    }
    const current = readPeerSnapshotForDiscovery(coordinator);
    if (current.status === "loading") throw sessionHostsUnavailable();
    const addressable = (current.hosts ?? []).filter((host) => sessionSpawnHostAddressable(controller, host)
      || (host.state === "connected" && host.discoveryRefreshing && host.roster.state !== "current"));
    const entries = await Promise.all(addressable.map((host) => pairedHostKinds(coordinator, controller, host.id)));
    return Object.freeze(entries.filter((entry): entry is PairedHostObservation => entry !== undefined));
  }

  /**
   * One destination's kinds, or undefined when it is positively no longer
   * addressable. Throws (unavailable) whenever a fresh observation could not be
   * established for a destination that may still be addressable.
   */
  async function pairedHostKinds(
    coordinator: MainPeerCoordinator,
    controller: PeerCreateController,
    hostId: string,
  ): Promise<PairedHostObservation | undefined> {
    const findHost = (): PeerUiHost | undefined =>
      (readPeerSnapshotForDiscovery(coordinator).hosts ?? []).find((candidate) => candidate.id === hostId);
    const before = findHost();
    // A concurrent inspection may have retired the old subscription. Join its
    // resync rather than treating this temporary stale state as a gone host.
    const joining = before?.discoveryRefreshing && before.roster.state !== "current";
    if (!joining && !sessionSpawnHostAddressable(controller, before)) return undefined;
    const kinds = new Set<SessionBackend>(["pi"]);
    let observed: PeerUiHost | undefined = before;
    const native = before?.nativeCli;
    // Only an owner that negotiated native AVAILABILITY can describe launchable
    // native kinds; a configuration-only (legacy) catalog stays unverified and is
    // never listed as available.
    const probesNative = native?.supported === true && native.availability === "probed";
    if (joining || probesNative || before?.hostObservation !== undefined) {
      if (typeof controller.refreshNativeTargets !== "function") throw sessionHostsUnavailable();
      let refreshed: Awaited<ReturnType<NonNullable<PeerCreateController["refreshNativeTargets"]>>>;
      try {
        refreshed = await controller.refreshNativeTargets(hostId);
      } catch {
        throw sessionHostsUnavailable();
      }
      if (refreshed.kind === "not-sent" && refreshed.reason === "target-unavailable") return undefined;
      if (refreshed.kind !== "refreshed") throw sessionHostsUnavailable();
      const after = findHost();
      if (after?.discoveryRefreshing && after.roster.state !== "current") throw sessionHostsUnavailable();
      if (!sessionSpawnHostAddressable(controller, after)) return undefined;
      if (after?.roster.hostRunId !== refreshed.hostRunId) throw sessionHostsUnavailable();
      const fresh = after.nativeCli;
      if (probesNative && (fresh?.supported !== true || fresh.availability !== "probed")) throw sessionHostsUnavailable();
      if (fresh?.supported && fresh.availability === "probed") {
        for (const target of projectNativeCliNewSessionTargets(fresh.targets)) kinds.add(target.backend);
      }
      observed = after;
    }
    const hostRunId = observed?.roster.hostRunId;
    if (observed === undefined || typeof hostRunId !== "string" || hostRunId.length === 0) return undefined;
    return Object.freeze({
      entry: Object.freeze({ id: hostId, label: observed.label, kinds: canonicalSessionKinds(kinds) }),
      hostRunId,
      nativeIdentity: pairedNativeIdentity(observed),
    });
  }

  /**
   * The bounded SessionSpawn outcome of one paired result. Only a positive
   * owner `started` is `started`. Only proof that nothing was created is
   * `failed`: a positively not-sent request, or an owner refusal established
   * before any create. Everything else — an owner `unconfirmed` (a starting or
   * errored row may still run), an owner `unknown`, an unrecognized fact, or an
   * unobservable transport result — is `unknown`, never a claim of no effect.
   */
  function sessionSpawnOutcomeOfPeerResult(result: unknown): SessionSpawnOutcome {
    if (typeof result !== "object" || result === null) return "unknown";
    const settled = result as PeerCreateResult;
    if (settled.kind === "not-sent") return "failed";
    if (settled.kind !== "owner-result") return "unknown";
    const facts = isOwnerCreateFacts(settled.facts) ? settled.facts : undefined;
    if (facts?.kind === "started") return "started";
    if (facts?.kind === "refused") return "failed";
    if (facts?.kind === "clone-failed") return { outcome: "failed", cloneFailure: facts.reason };
    return "unknown";
  }

  /** Peer and local Codex Edit share the owner's exact, single-use provider admission. */
  async function renameCodexOwnedSession(
    request: OwnerCodexRenameRequest,
    stillAuthorized: () => boolean,
  ): Promise<OwnerCodexRenameFacts> {
    const owner = manager;
    if (typeof owner?.openOwnedCodexNameEdit !== "function"
      || typeof owner.submitOwnedCodexNameEdit !== "function"
      || !isOwnerCodexRenameRequest(request)) return { kind: "refused" };
    const ownerCurrent = (): boolean => !shutdownRequested && manager === owner;
    const authorized = (): boolean => {
      try { return ownerCurrent() && stillAuthorized() === true && ownerCurrent(); }
      catch { return false; }
    };
    if (!authorized()) return { kind: "refused" };
    const selectionCurrent = (snapshot: OwningHostInventorySnapshot): boolean =>
      snapshot.hostRunId === request.hostRunId
      && isOwnerCodexRenameRowStillCurrent(snapshot.rows.find((row) => row.id === request.rowId), request);
    let admission: NativeCodexNameEdit | undefined;
    try {
      const snapshot = hostService.readInventorySnapshot();
      if (snapshot === undefined) return { kind: "unknown" };
      if (!selectionCurrent(snapshot) || !authorized()) return { kind: "refused" };
      admission = owner.openOwnedCodexNameEdit(request.rowId, request.nativeNameSelection);
    } catch { return { kind: "refused" }; } // No provider mutation has been invoked.
    if (admission === undefined || !authorized()) return { kind: "refused" };
    try {
      // The manager re-proves its own selection and calls this live peer guard
      // at the actual provider write edge, not just on entry to Main.
      const result = await owner.submitOwnedCodexNameEdit(admission, request.name, authorized);
      const settledAuthorized = authorized();
      if (result === "refused") return { kind: "refused" }; // Positively not sent.
      if (!settledAuthorized || result !== "renamed") return { kind: "unknown" };
      const after = hostService.readInventorySnapshot();
      return after !== undefined && selectionCurrent(after) && authorized()
        ? { kind: "renamed" } : { kind: "unknown" };
    } catch {
      return { kind: "unknown" };
    }
  }

  /** Rename only this run's exact native conversation through the local seam. */
  async function renameOwnedSession(
    request: OwnerRenameRequest,
    stillAuthorized: () => boolean,
  ): Promise<OwnerRenameFacts> {
    const owner = manager;
    if (owner === undefined || shutdownRequested) return { kind: "refused" };
    let before: OwningHostInventorySnapshot | undefined;
    try { before = hostService.readInventorySnapshot(); } catch { return { kind: "unknown" }; }
    if (before === undefined) return { kind: "unknown" };
    if (before.hostRunId !== request.hostRunId) return { kind: "refused" };
    const row = before.rows.find((candidate) => candidate.id === request.rowId);
    if (row === undefined) return { kind: "refused" };
    if (row.nativeSession?.sessionId !== request.expectedSessionId
      || row.nativeSession.epoch !== request.expectedSessionEpoch) return { kind: "stale-session" };
    let authorized = false;
    try { authorized = stillAuthorized() === true; } catch { /* No admission authority. */ }
    if (!authorized || shutdownRequested || manager !== owner) return { kind: "refused" };
    try {
      // The manager repeats the native tuple and registration fences before and
      // after the authenticated broker/reporter round trip. No name is written here.
      const result = await owner.rename(request.rowId, {
        expectedSessionId: request.expectedSessionId,
        expectedSessionEpoch: request.expectedSessionEpoch,
        name: request.name,
      });
      if (shutdownRequested || manager !== owner) return { kind: "unknown" };
      if (result.status === "renamed") return { kind: "renamed" };
      if (result.status === "busy") return { kind: "busy" };
      // A stale tuple, timeout, setter failure, or disconnect AFTER invocation
      // cannot prove the name was left unchanged. Do not invite automatic replay.
      return { kind: "unknown" };
    } catch {
      return { kind: "unknown" };
    }
  }

  // --- Requester-side remote Close (the owner's row, asked over roster metadata) ---

  /**
   * The optional Close controller of the ONE existing coordinator. It is read
   * only here, feature-detected every time, and never used to connect, pair,
   * grant, pin, or advertise anything: an older coordinator or fake simply has
   * no `ownerClose`, and this host then reports a truthful unsupported notice.
   */
  function ownerCloseController(): PeerCloseController | undefined {
    const coordinator = peerCoordinator as (Partial<PeerCoordinatorWithClose> | undefined);
    if (coordinator === undefined) return undefined;
    try {
      const candidate = coordinator.ownerClose;
      if (candidate === undefined || typeof candidate.closeSession !== "function") return undefined;
      return candidate;
    } catch {
      return undefined;
    }
  }

  /**
   * The ONE written-highlight gate for a remote Close. It proves, by value, that
   * the frame the writer actually committed drew this exact owner row as its
   * complete left-roster highlight, that no newer composition has moved or
   * changed that highlight, and that the terminal is still at the written
   * geometry. A held/queued write, a moved highlight, a reordered or clipped
   * row, a replaced run, or a resize therefore requests nothing at all.
   */
  function writtenRemoteCloseRow(
    target: { readonly hostId: string; readonly hostRunId: string | null; readonly rowId: string },
  ): SidebarRemoteCloseRow | undefined {
    if (shutdownRequested || externalEditorActive || !terminal || !terminalStarted || !sidebar) return undefined;
    if (target.hostRunId === null || target.hostRunId.length === 0) return undefined;
    if (sidebar.focus !== "sidebar" || !sidebar.visible) return undefined;
    if (layout === undefined) return undefined;
    const { written: shown, latest } = pointer.evidence();
    if (shown === undefined || latest === undefined) return undefined;
    // The written receipt must belong to the CURRENT geometry epoch: a reflow
    // revokes highlight authority until a replacement frame is actually written.
    if (shown.remoteCloseEpoch !== remoteCloseHighlightEpoch
      || latest.remoteCloseEpoch !== remoteCloseHighlightEpoch) return undefined;
    const drawn = shown.sidebar.remoteClose;
    if (drawn === undefined || !sameRemoteCloseRow(drawn, latest.sidebar.remoteClose)) return undefined;
    if (drawn.focus !== "sidebar" || drawn.hostRunId === null) return undefined;
    // The terminal geometry must still be the geometry that was written.
    const cols = clampDimension(terminal.columns, 80);
    const rows = clampDimension(terminal.rows, 24);
    if (shown.layout.cols !== cols || shown.layout.rows !== rows) return undefined;
    if (shown.layout.sidebar === undefined
      || shown.layout.sidebar.cols !== drawn.cols || shown.layout.sidebar.rows !== drawn.rows) return undefined;
    // The request names exactly the written row: no retarget, no local id
    // collision, no selection-driven substitution.
    if (drawn.hostId !== target.hostId || drawn.hostRunId !== target.hostRunId
      || drawn.rowId !== target.rowId) return undefined;
    return drawn;
  }

  /**
   * Revalidate ONLY the minimal frozen target against the coordinator's current
   * roster observation: the same destination, the same owner run, and a row that
   * is still present. Nothing else is read — no native conversation tuple, no
   * epoch, no viewer, no selection, and no display facts — so a stale-but-present
   * row is still eligible and a same-target native-epoch change is not a denial.
   *
   * `absent` is reserved for positive observations (a complete roster without
   * that destination, run, or row). `unknown` is no complete observation at all
   * and is never treated as disappearance; the owner host revalidates anyway.
   */
  function remoteCloseTargetPresence(
    target: { readonly hostId: string; readonly hostRunId: string; readonly rowId: string },
  ): "present" | "absent" | "unknown" {
    const hosts = peerUiSnapshot?.hosts;
    if (hosts === null || hosts === undefined) return "unknown";
    const host = hosts.find((candidate) => candidate.id === target.hostId);
    if (host === undefined) return "absent";
    // The owner-run fence comes FIRST: a reconnect resets the production roster
    // to `rows: null, hostRunId: null`, and an unavailable row observation must
    // never carry an obsolete run past this check. A CLEARED run is therefore
    // `absent` (not "no observation"), while a same-run unavailable row stays
    // `unknown` and is left to the owner's own revalidation.
    if ((host.roster.hostRunId ?? null) !== target.hostRunId) return "absent";
    const rows = host.roster.rows;
    if (rows === null) return "unknown";
    return rows.some((row) => row.id === target.rowId) ? "present" : "absent";
  }

  /**
   * Drop a pending remote-close dialog whose frozen target this host can
   * positively see is gone (row removed or owner run replaced). It sends
   * nothing, confirms nothing, and leaves every other surface untouched.
   */
  function abandonVanishedRemoteCloseTarget(): void {
    if (!features.revokeRemoteCloseIf((target) => remoteCloseTargetPresence(target) === "absent")) return;
    sidebar?.abandonRemoteCloseConfirmation();
    sidebar?.showError(REMOTE_CLOSE_TARGET_GONE_MESSAGE);
    reconcileLayout(true);
    scheduleRedraw();
  }

  /**
   * This side's condensed preflight over the SAME drawn card, matching the local
   * `d`/Delete route: a confirmed exit or a settled error row is an owner
   * removal, a row without an owned process is refused, and a live row is
   * requested directly only when complete idleness was positively drawn. The
   * owner host always revalidates its own row; this only decides whether the
   * operator must confirm first.
   */
  function remoteClosePreflight(
    drawn: SidebarRemoteCloseRow,
  ): "direct" | "confirmation" | "refuse" {
    if (drawn.hostRunId === null || drawn.hostRunId.length === 0) return "refuse";
    if (drawn.lifecycle === "exited") return "direct";
    if (drawn.lifecycle === "error" && drawn.hasLiveProcess === false) return "direct";
    if (drawn.hasLiveProcess !== true) return "refuse";
    if (!drawn.idle) return "confirmation";
    // The owner already told this host that this exact row was not idle after an
    // unconfirmed request this host believed idle, so the cached idle projection
    // is not enough: the next deliberate request is confirmed on a written dialog.
    if (remoteCloseTracker.needsConfirmation({
      hostId: drawn.hostId,
      hostRunId: drawn.hostRunId,
      rowId: drawn.rowId,
    })) return "confirmation";
    return "direct";
  }

  /**
   * Sends exactly one request to the owner's existing Close controller for one
   * frozen attempt, then reports the one fixed result. Nothing is retried,
   * replayed, cancelled, or retargeted, and a throw after the handoff is an
   * unknown outcome rather than a not-sent or cancelled claim.
   */
  function startRemoteClose(attempt: RemoteCloseAttempt, controller: PeerCloseController): void {
    const key = remoteCloseTracker.begin(attempt);
    if (key === undefined) {
      sidebar?.showError(REMOTE_CLOSE_BUSY_MESSAGE);
      scheduleRedraw();
      return;
    }
    void (async () => {
      let result: PeerCloseResult;
      try {
        result = await controller.closeSession({
          hostId: attempt.hostId,
          hostRunId: attempt.hostRunId,
          rowId: attempt.rowId,
          confirmed: attempt.confirmed,
        });
        if (typeof result !== "object" || result === null
          || (result.kind !== "owner-result" && result.kind !== "not-sent" && result.kind !== "unknown")) {
          result = { kind: "unknown" };
        }
      } catch {
        result = { kind: "unknown" };
      }
      remoteCloseTracker.end(key);
      if (shutdownRequested) return;
      const notice = remoteCloseTracker.recordResult(attempt, result);
      sidebar?.showError(notice);
      reconcileLayout(true);
      scheduleRedraw();
    })();
  }

  /** The one deliberately confirmed remote Close, rechecked synchronously. */
  function confirmRemoteClose(action: RemoteCloseTarget & {
    readonly generation: number;
    readonly renderToken: number;
  }): void {
    const activeSidebar = sidebar;
    if (!activeSidebar) return;
    // The receipt is one-shot and is consumed BEFORE dispatch, so this same
    // generation can never be confirmed twice.
    const proof = features.consumeRemoteClose(action);
    if (proof === "none") {
      activeSidebar.showError(REMOTE_CLOSE_DIALOG_CHANGED_MESSAGE);
      scheduleRedraw();
      return;
    }
    if (proof === "stale") {
      // A forged, stale, superseded, resized, queued, held, or unwritten DTO can
      // never confirm anything: the exact written frame is the only authority.
      activeSidebar.showError(REMOTE_CLOSE_DIALOG_CHANGED_MESSAGE);
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    const target = proof.target;
    if (remoteCloseTargetPresence(target) === "absent") {
      // The written dialog can outlive its row or its owner run. Submission
      // revalidates that minimal target, so an obsolete one is never sent.
      features.revokeRemoteClose();
      activeSidebar.showError(REMOTE_CLOSE_TARGET_GONE_MESSAGE);
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    const controller = ownerCloseController();
    if (controller === undefined) {
      activeSidebar.showError(REMOTE_CLOSE_UNSUPPORTED_MESSAGE);
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    remoteCloseTracker.clearConfirmation(target);
    startRemoteClose({
      hostId: target.hostId,
      hostRunId: target.hostRunId,
      rowId: target.rowId,
      title: proof.title,
      confirmed: true,
      cachedIdle: false,
    }, controller);
    reconcileLayout(true);
    scheduleRedraw();
  }

  /** The one deliberate `d`/Delete on a written remote highlight. */
  function requestRemoteClose(action: {
    readonly hostId: string;
    readonly hostRunId: string | null;
    readonly rowId: string;
  }): void {
    const activeSidebar = sidebar;
    if (!activeSidebar) return;
    if (action.hostRunId === null || action.hostRunId.length === 0) {
      activeSidebar.showError(REMOTE_CLOSE_NO_RUN_MESSAGE);
      scheduleRedraw();
      return;
    }
    if (remoteCloseTargetPresence({ hostId: action.hostId, hostRunId: action.hostRunId, rowId: action.rowId })
      === "absent") {
      // Positively gone or replaced, even if the last drawn frame still shows it:
      // nothing is requested for a target the owner no longer lists.
      activeSidebar.showError(REMOTE_CLOSE_TARGET_GONE_MESSAGE);
      scheduleRedraw();
      return;
    }
    const drawn = writtenRemoteCloseRow(action);
    if (drawn === undefined) {
      // Not the actually written highlight: request nothing, open nothing.
      activeSidebar.showError(REMOTE_CLOSE_NOT_DRAWN_MESSAGE);
      scheduleRedraw();
      return;
    }
    const plan = remoteClosePreflight(drawn);
    if (plan === "refuse") {
      activeSidebar.showError(REMOTE_CLOSE_NO_PROCESS_MESSAGE);
      scheduleRedraw();
      return;
    }
    const controller = ownerCloseController();
    if (controller === undefined) {
      activeSidebar.showError(REMOTE_CLOSE_UNSUPPORTED_MESSAGE);
      scheduleRedraw();
      return;
    }
    const target = { hostId: drawn.hostId, hostRunId: action.hostRunId, rowId: drawn.rowId };
    if (remoteCloseTracker.isInFlight(target)) {
      activeSidebar.showError(REMOTE_CLOSE_BUSY_MESSAGE);
      scheduleRedraw();
      return;
    }
    const prepared = activeSidebar.prepareRemoteClose(target, { direct: plan === "direct" });
    if (prepared === "refused") {
      activeSidebar.showError(REMOTE_CLOSE_NOT_DRAWN_MESSAGE);
      scheduleRedraw();
      return;
    }
    if (prepared === "confirmation-opened") {
      // Busy or unknown: a written dialog decides. No request is sent yet.
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    startRemoteClose({
      hostId: drawn.hostId,
      hostRunId: action.hostRunId,
      rowId: drawn.rowId,
      title: drawn.title,
      confirmed: false,
      cachedIdle: drawn.idle,
    }, controller);
  }

  // --- Remote Resume and Retry (#922): one owner request, one settlement. ---

  /**
   * Ask a paired owner to reopen the exact row its card offered. Nothing is
   * replayed, and only the owner's own roster changes what is listed here.
   */
  function requestRemoteRecovery(action: Extract<SidebarAction, { type: "recover-remote" }>): void {
    const { requestId, hostId, hostRunId, rowId } = action;
    void (async () => {
      let result: PeerRecoverResult = { kind: "not-sent", reason: "capability-unsupported" };
      try {
        const controller = (peerCoordinator as { readonly ownerRecover?: PeerRecoverController } | undefined)?.ownerRecover;
        if (controller !== undefined) result = await controller.recoverSession({ hostId, hostRunId, rowId });
      } catch {
        result = { kind: "unknown" };
      }
      if (shutdownRequested || sidebar === undefined) return;
      const reopened = result.kind === "owner-result" && result.facts.kind === "reopened" ? result.facts.rowId : undefined;
      sidebar.settleRemoteRecovery(requestId, reopened, remoteRecoveryNotice(result));
      reconcileLayout(true);
      scheduleRedraw();
    })();
    scheduleRedraw();
  }

  function remoteRecoveryNotice(result: PeerRecoverResult): string | undefined {
    if (result.kind === "not-sent") {
      if (result.reason === "capability-unsupported") return "That host cannot reopen sessions for another host";
      return result.reason === "busy" ? "That conversation is already being reopened"
        : "That host or row is no longer available; nothing was requested";
    }
    if (result.kind === "owner-result") {
      switch (result.facts.kind) {
        case "reopened": return undefined;
        case "failed": return "Its host could not reopen the saved conversation; the row was kept";
        case "refused": return "Its host did not start anything; the row was kept";
        case "busy": return "That conversation is already being reopened";
        case "unknown": break;
      }
    }
    return "The result is unknown; check the row before trying again";
  }

  // --- Remote Edit: the written row and the one existing name editor. ---

  function openRemoteNameEdit(action: Extract<SidebarAction, { type: "edit-remote" }>): void {
    if (sidebar === undefined) return;
    const evidence = pointer.evidence();
    const shown = evidence.written?.sidebar.remoteEdit;
    const latest = evidence.latest?.sidebar.remoteEdit;
    if (writtenRemoteCloseRow(action) === undefined || shown === undefined
      || !sameRemoteEditRow(shown, latest)
      || shown.hostId !== action.hostId || shown.hostRunId !== action.hostRunId || shown.rowId !== action.rowId
      || shown.nativeSessionId !== action.nativeSessionId || shown.nativeSessionEpoch !== action.nativeSessionEpoch) {
      sidebar.showError(REMOTE_EDIT_NOT_DRAWN_NOTICE);
      scheduleRedraw();
      return;
    }
    const host = peerUiSnapshot?.hosts?.find((candidate) => candidate.id === action.hostId);
    const row = host?.roster.rows?.find((candidate) => candidate.id === action.rowId);
    if (host?.state !== "connected" || host.renameSupported !== true || host.roster.state !== "current"
      || host.roster.hostRunId !== action.hostRunId || row?.nativeSession?.sessionId !== action.nativeSessionId
      || row.nativeSession.epoch !== action.nativeSessionEpoch
      || !sidebar.openRemoteEdit({ hostId: action.hostId, hostRunId: action.hostRunId, rowId: action.rowId,
        nativeSession: row.nativeSession, currentName: row.nativeSession.name })) {
      sidebar.showError(REMOTE_EDIT_TARGET_CHANGED_NOTICE);
    }
    reconcileLayout(true);
    scheduleRedraw();
  }

  /** Prove the written highlight before opening Codex Edit or read-only Claude Edit. */
  function openRemoteNativeNameEdit(
    action: Extract<SidebarAction, { type: "edit-remote-native" }>,
  ): void {
    if (sidebar === undefined || shutdownRequested || externalEditorActive || !terminal || !terminalStarted) return;
    const { written, latest } = pointer.evidence();
    const shown = written?.sidebar.remoteNativeEdit;
    if (shown === undefined || !sameRemoteNativeEditRow(shown, latest?.sidebar.remoteNativeEdit)
      || written?.remoteCloseEpoch !== remoteCloseHighlightEpoch || latest?.remoteCloseEpoch !== remoteCloseHighlightEpoch
      || written.layout.cols !== clampDimension(terminal.columns, 80)
      || written.layout.rows !== clampDimension(terminal.rows, 24)
      || shown.hostId !== action.hostId || shown.hostRunId !== action.hostRunId
      || shown.rowId !== action.rowId || shown.backend !== action.backend
      || shown.nativeNameSelection !== action.nativeNameSelection) {
      sidebar.showError(REMOTE_NATIVE_NAME_NOT_DRAWN_NOTICE);
      scheduleRedraw();
      return;
    }
    const host = peerUiSnapshot?.hosts?.find((candidate) => candidate.id === action.hostId);
    const row = host?.roster.rows?.find((candidate) => candidate.id === action.rowId);
    if (host?.state !== "connected"
      || host.roster.state !== "current" || host.roster.hostRunId !== action.hostRunId
      || row?.backend !== action.backend
      || (action.backend === "codex" && (host.nativeNameSupported !== true
        || action.nativeNameSelection === undefined
        || !isOwnerCodexRenameRowStillCurrent(row, { backend: action.backend, nativeNameSelection: action.nativeNameSelection })))
      || !sidebar.openRemoteNativeEdit({
        hostId: action.hostId,
        hostRunId: action.hostRunId,
        rowId: action.rowId,
        backend: action.backend,
        ...(shown.nativeNameSelection === undefined ? {} : { nativeNameSelection: shown.nativeNameSelection }),
        currentName: row.label,
      })) {
      sidebar.showError(REMOTE_EDIT_TARGET_CHANGED_NOTICE);
    }
    reconcileLayout(true);
    scheduleRedraw();
  }

  function remoteCodexRenameNotice(result: PeerCodexRenameResult): string {
    if (result.kind === "not-sent") {
      if (result.reason === "capability-unsupported") return REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE;
      if (result.reason === "busy" || result.reason === "limit") {
        return "Remote Codex rename busy or unavailable; nothing sent";
      }
      return "Codex rename not sent; reopen Edit from the current row";
    }
    if (result.kind === "owner-result" && isOwnerCodexRenameFacts(result.facts)) {
      if (result.facts.kind === "refused") return "Owner refused Codex rename; nothing changed for this request";
      if (result.facts.kind === "renamed") return "Codex confirmed the rename; verify the current row";
    }
    return "UNCERTAIN: Codex rename unconfirmed. Check the name before retrying";
  }

  /** Submit once from the written Codex frame; only ordinary observation updates the row. */
  function launchRemoteCodexRename(
    action: Extract<SidebarAction, { type: "rename-codex-remote" }>,
  ): void {
    const activeSidebar = sidebar;
    if (activeSidebar === undefined || shutdownRequested) return;
    const proof = features.consumeEditForm(
      { ...action, kind: "codex" },
      () => activeSidebar.renameCodexOnPeerStillCurrent(action),
    );
    if (proof === "repeated") return; // No duplicate send or draft mutation.
    if (proof === "unproved") {
      activeSidebar.failRename(action.requestId, REMOTE_EDIT_UNWRITTEN_NOTICE);
      scheduleRedraw();
      return;
    }
    let renameCodex: NonNullable<Partial<PeerCoordinatorWithRename>["ownerRename"]>["renameCodexSession"];
    try {
      const controller = (peerCoordinator as Partial<PeerCoordinatorWithRename> | undefined)?.ownerRename;
      const rename = controller?.renameCodexSession;
      if (typeof rename === "function") renameCodex = rename.bind(controller);
    } catch { /* No supported Codex rename controller. */ }
    if (typeof renameCodex !== "function") {
      activeSidebar.failRename(action.requestId, REMOTE_NATIVE_NAME_UNSUPPORTED_NOTICE);
      scheduleRedraw();
      return;
    }
    const stillCurrent = (): boolean => features.editFormIsCurrent(proof) && activeSidebar === sidebar
      && activeSidebar.renameCodexOnPeerStillCurrent(action);
    void (async () => {
      let result: PeerCodexRenameResult;
      try {
        result = await renameCodex({
          hostId: action.hostId,
          hostRunId: action.hostRunId,
          rowId: action.rowId,
          backend: action.backend,
          nativeNameSelection: action.nativeNameSelection,
          name: action.name,
        }, { stillCurrent });
      } catch { result = { kind: "unknown" }; }
      if (shutdownRequested || sidebar !== activeSidebar) return;
      if (result.kind === "owner-result" && isOwnerCodexRenameFacts(result.facts)
        && result.facts.kind === "renamed" && stillCurrent()) {
        activeSidebar.completeRename(action.requestId, "renamed");
      } else {
        // requestId alone owns error delivery; a later form ignores this entirely.
        activeSidebar.failRename(action.requestId, remoteCodexRenameNotice(result));
      }
      reconcileLayout(true);
      scheduleRedraw();
    })();
  }

  function remoteRenameNotice(result: PeerRenameResult): string {
    if (result.kind === "not-sent") {
      if (result.reason === "capability-unsupported") return REMOTE_EDIT_UNSUPPORTED_NOTICE;
      if (result.reason === "busy" || result.reason === "limit") return "A remote rename is already pending or unavailable; nothing was sent";
      return "Remote rename was refused before sending; reopen Edit from the current row";
    }
    if (result.kind === "owner-result" && isOwnerRenameFacts(result.facts)) {
      if (result.facts.kind === "refused") return "The owner refused this rename; no name change was made for this request";
      if (result.facts.kind === "busy") return "The owner is already renaming; this request was not applied";
      if (result.facts.kind === "stale-session") return "The native session changed; the requested name is unconfirmed";
    }
    return "UNCERTAIN: the owner may have renamed the session; verify its current name before retrying";
  }

  function launchRemoteRename(action: Extract<SidebarAction, { type: "rename-remote" }>): void {
    const activeSidebar = sidebar;
    if (activeSidebar === undefined || shutdownRequested) return;
    const proof = features.consumeEditForm(
      { ...action, kind: "pi" },
      () => activeSidebar.renameOnPeerStillCurrent(action),
    );
    if (proof === "repeated") return; // No duplicate send or draft mutation.
    if (proof === "unproved") {
      activeSidebar.failRename(action.requestId, REMOTE_EDIT_UNWRITTEN_NOTICE);
      scheduleRedraw();
      return;
    }
    let controller: Partial<PeerCoordinatorWithRename>["ownerRename"];
    try { controller = (peerCoordinator as Partial<PeerCoordinatorWithRename> | undefined)?.ownerRename; }
    catch { controller = undefined; }
    if (controller === undefined || typeof controller.renameSession !== "function") {
      activeSidebar.failRename(action.requestId, REMOTE_EDIT_UNSUPPORTED_NOTICE);
      scheduleRedraw();
      return;
    }
    const stillCurrent = (): boolean => features.editFormIsCurrent(proof) && activeSidebar === sidebar
      && activeSidebar.renameOnPeerStillCurrent(action);
    void (async () => {
      let result: PeerRenameResult;
      try {
        result = await controller.renameSession({ hostId: action.hostId, hostRunId: action.hostRunId, rowId: action.rowId,
          expectedSessionId: action.nativeSessionId, expectedSessionEpoch: action.nativeSessionEpoch, name: action.name },
        { stillCurrent });
      } catch { result = { kind: "unknown" }; }
      if (shutdownRequested || sidebar !== activeSidebar) return;
      if (result.kind === "owner-result" && isOwnerRenameFacts(result.facts) && result.facts.kind === "renamed"
        && activeSidebar.renameOnPeerStillCurrent(action)) {
        activeSidebar.completeRename(action.requestId, "renamed");
      } else {
        // requestId alone owns error delivery; a later form ignores this entirely.
        activeSidebar.failRename(action.requestId, remoteRenameNotice(result));
      }
      reconcileLayout(true);
      scheduleRedraw();
    })();
  }

  // --- Requester-side remote New (`create-on-peer`). ---

  /**
   * The optional Create controller of the ONE existing coordinator. It is read
   * only here, feature-detected every time exactly like Close, and never used to
   * connect, pair, grant, pin, or advertise anything: an older coordinator or
   * fake simply has no `ownerCreate`, and this host then reports a truthful
   * unsupported notice without falling back to a local create.
   */
  function ownerCreateController(): PeerCreateController | undefined {
    const coordinator = peerCoordinator as (Partial<PeerCoordinatorWithCreate> | undefined);
    if (coordinator === undefined) return undefined;
    try {
      const candidate = coordinator.ownerCreate;
      if (candidate === undefined || typeof candidate.createSession !== "function") return undefined;
      return candidate;
    } catch {
      return undefined;
    }
  }

  /** The fixed notice for one settled owner/not-sent Create result. */
  function createOnPeerResultNotice(result: PeerCreateResult, createWorkspace?: true | WorkspaceClone): string {
    const clone = isWorkspaceClone(createWorkspace);
    const unknown = clone ? CLONE_LAUNCH_UNCONFIRMED : CREATE_ON_PEER_UNKNOWN_MESSAGE;
    if (result.kind === "owner-result") {
      const facts: OwnerCreateFacts | undefined = isOwnerCreateFacts(result.facts) ? result.facts : undefined;
      if (facts === undefined) return unknown;
      switch (facts.kind) {
        case "started":
          // Handled by the caller; a started fact without an exact run never
          // reaches this notice.
          return CREATE_ON_PEER_OTHER_RUN_NOTICE;
        case "unconfirmed":
          return clone ? CLONE_LAUNCH_UNCONFIRMED : CREATE_ON_PEER_UNCONFIRMED_MESSAGE;
        case "workspace-missing":
          return CREATE_MISSING_WORKSPACE_NOTICE;
        case "clone-failed":
          return cloneFailureNotice(facts.reason);
        case "refused":
          return CREATE_ON_PEER_REFUSED_MESSAGE;
        case "unknown":
          return unknown;
      }
    }
    if (result.kind === "not-sent") {
      switch (result.reason) {
        case "capability-unsupported":
          // A creating request is refused by name, never described as a missing
          // create lane the destination may well have.
          if (clone) return CLONE_UNSUPPORTED_MESSAGE;
          return createWorkspace
            ? CREATE_ON_PEER_CREATE_WORKSPACE_UNSUPPORTED_MESSAGE
            : CREATE_ON_PEER_UNSUPPORTED_MESSAGE;
        case "not-ready":
        case "target-unavailable":
          return CREATE_ON_PEER_GONE_MESSAGE;
        case "invalid-request":
          return CREATE_ON_PEER_FORM_CHANGED_MESSAGE;
        case "busy":
        case "limit":
          return CREATE_ON_PEER_BUSY_MESSAGE;
      }
    }
    return unknown;
  }

  /**
   * Record one settled requester-side Create result. The owner's own roster
   * projection is the only thing that can list the new remote row, so nothing
   * local is created, selected, activated, or focused here: an exact `started`
   * fact hands the sidebar the returned run and row (which emits the ordinary
   * remote display selection only while that exact request still owns the form),
   * and every other fact is a bounded notice on the same request.
   */
  function applyCreateOnPeerResult(attempt: CreateOnPeerAttempt, result: PeerCreateResult): void {
    const activeSidebar = sidebar;
    if (activeSidebar === undefined) return;
    const facts = result.kind === "owner-result" && isOwnerCreateFacts(result.facts)
      ? result.facts
      : undefined;
    if (facts !== undefined && facts.kind === "started") {
      // This side's own last-instant ownership proof, re-evaluated at the reply:
      // a request this host already retired (a destination run/connection/identity
      // transition, a newer form, or a dismissal) never selects anything and never
      // installs an awaiting fact — whatever the owner did with the bytes.
      if (!activeSidebar.createOnPeerStillCurrent(attempt)) return;
      // The `started` reply can legitimately arrive before this side's own roster
      // observation of the new row, and an ALREADY observed row must never later be
      // described as awaiting its first observation. Record the exact row only for
      // the submitted run and only while it is genuinely unobserved.
      const rowObserved = peerUiSnapshot?.hosts?.some((host) =>
        host.id === attempt.hostId
        && (host.roster.hostRunId ?? null) === facts.hostRunId
        && host.roster.rows?.some((row) => row.id === facts.rowId) === true) === true;
      pendingCreatedRemote = facts.hostRunId === attempt.hostRunId && !rowObserved
        ? { hostId: attempt.hostId, hostRunId: facts.hostRunId, rowId: facts.rowId }
        : undefined;
      activeSidebar.completeCreateOnPeer(attempt.requestId, {
        hostRunId: facts.hostRunId,
        rowId: facts.rowId,
      });
      return;
    }
    activeSidebar.failCreateOnPeer(attempt.requestId, createOnPeerResultNotice(result, attempt.createWorkspace));
  }

  /**
   * Submit ONE frozen remote New attempt to the coordinator's existing Create
   * controller. Nothing is retried, replayed, cancelled, or retargeted: the
   * caller's `stillCurrent` proof is handed to the backend so it is evaluated
   * again inside the ordered write that actually calls the transport, and a
   * throw after that handoff is an unknown outcome rather than a not-sent claim.
   */
  function startCreateOnPeer(
    attempt: CreateOnPeerAttempt,
    controller: PeerCreateController,
  ): void {
    createOnPeerAttempt = attempt;
    const stillCurrent = (): boolean => {
      if (shutdownRequested || externalEditorActive) return false;
      if (createOnPeerAttempt !== attempt) return false;
      const activeSidebar = sidebar;
      if (activeSidebar === undefined) return false;
      // The geometry epoch, not the dimensions alone: a resize that returned to
      // the submitted size before anything was repainted retires this attempt.
      if (!features.formGeometryIsCurrent(attempt.geometry)) return false;
      return activeSidebar.createOnPeerStillCurrent({
        requestId: attempt.requestId,
        formGeneration: attempt.formGeneration,
        hostId: attempt.hostId,
        hostRunId: attempt.hostRunId,
        workspace: attempt.workspace,
        // The frozen creation intent is re-proved with everything else, so a
        // queued write can never be sent for the other intent.
        ...(attempt.createWorkspace === undefined ? {} : { createWorkspace: attempt.createWorkspace }),
      });
    };
    // Present only when checked; an ordinary request keeps its exact shape.
    const createWorkspace = attempt.createWorkspace === undefined ? {} : { createWorkspace: attempt.createWorkspace };
    void (async () => {
      let result: PeerCreateResult;
      try {
        result = attempt.backend === undefined || attempt.targetId === undefined
          ? await controller.createSession({
            hostId: attempt.hostId,
            hostRunId: attempt.hostRunId,
            workspace: attempt.workspace,
            ...createWorkspace,
          }, { stillCurrent })
          // An explicit native choice goes to the owner's NATIVE lane and nowhere
          // else: the optional method is feature-detected at the call, and its
          // absence is an honest unsupported answer rather than a Pi create.
          : await controller.createNativeSession?.({
            hostId: attempt.hostId,
            hostRunId: attempt.hostRunId,
            workspace: attempt.workspace,
            backend: attempt.backend,
            targetId: attempt.targetId,
            ...createWorkspace,
          }, { stillCurrent }) ?? { kind: "not-sent", reason: "capability-unsupported" };
        if (typeof result !== "object" || result === null
          || (result.kind !== "owner-result" && result.kind !== "not-sent" && result.kind !== "unknown")) {
          result = { kind: "unknown" };
        }
      } catch {
        result = { kind: "unknown" };
      }
      if (createOnPeerAttempt === attempt) createOnPeerAttempt = undefined;
      if (shutdownRequested) return;
      applyCreateOnPeerResult(attempt, result);
      reconcileLayout(true);
      scheduleRedraw();
    })();
  }

  /**
   * One deliberate remote New submission. The sidebar's action DTO carries the
   * host, the exact owner run, the canonical workspace, the form generation, and
   * the drawn-frame token it captured; this side proves that exact frame was the
   * one the writer actually committed, and then freezes it. Nothing is re-derived
   * from a later list, index, label, or selection, and a local `create` takes the
   * completely unchanged path above.
   */
  function launchCreateOnPeer(action: Extract<SidebarAction, { type: "create-on-peer" | "create-native-on-peer" }>): void {
    const activeSidebar = sidebar;
    if (activeSidebar === undefined || shutdownRequested || terminal === undefined) return;
    const native = action.type === "create-native-on-peer";
    // The one-shot receipt is consumed BEFORE dispatch, so this same submission
    // can never be sent twice.
    const proof = features.consumeCreateForm({
      hostKind: "remote",
      hostId: action.hostId,
      hostRunId: action.hostRunId,
      renderToken: action.renderToken,
      formGeneration: action.formGeneration,
      workspace: action.workspace,
      // The drawn Provider line is part of the written form: a native submission
      // must name exactly the owner-advertised target that frame showed.
      providerKey: action.type === "create-native-on-peer" ? `native:${action.targetId}` : "pi",
      createWorkspace: action.createWorkspace,
    });
    if (proof === undefined) {
      // A forged, stale, superseded, resized, queued, held, or unwritten DTO can
      // never send anything: the exact written form is the only authority.
      activeSidebar.failCreateOnPeer(action.requestId, CREATE_ON_PEER_UNWRITTEN_NOTICE);
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    if (createOnPeerAttempt !== undefined) {
      activeSidebar.failCreateOnPeer(action.requestId, CREATE_ON_PEER_BUSY_MESSAGE);
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    const controller = ownerCreateController();
    if (controller === undefined) {
      activeSidebar.failCreateOnPeer(action.requestId, CREATE_ON_PEER_UNSUPPORTED_MESSAGE);
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    if (native && !isNativeCliNewSessionTarget(action.backend, action.targetId)) {
      // A NEW native session names only the owner's backend default target (#493):
      // a named external worker profile an older owner may still advertise is
      // refused here, never sent and never answered by a Pi create.
      activeSidebar.failCreateOnPeer(action.requestId, CREATE_ON_PEER_UNSUPPORTED_MESSAGE);
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    if (native && typeof controller.createNativeSession !== "function") {
      // This side's coordinator never learned the native lane. The request is
      // refused here and NEVER answered by a Pi create on the same destination.
      activeSidebar.failCreateOnPeer(action.requestId, CREATE_ON_PEER_UNSUPPORTED_MESSAGE);
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    if (action.createWorkspace && !peerSupportsCreation(controller, action.hostId, action.createWorkspace)) {
      activeSidebar.failCreateOnPeer(action.requestId,
        action.createWorkspace === true ? CREATE_ON_PEER_CREATE_WORKSPACE_UNSUPPORTED_MESSAGE : CLONE_UNSUPPORTED_MESSAGE);
      reconcileLayout(true);
      scheduleRedraw();
      return;
    }
    startCreateOnPeer({
      requestId: action.requestId,
      hostId: action.hostId,
      hostRunId: action.hostRunId,
      workspace: action.workspace,
      formGeneration: action.formGeneration,
      renderToken: action.renderToken,
      geometry: proof.geometry,
      ...(native
        ? { backend: action.backend, targetId: action.targetId }
        : {}),
      ...(action.createWorkspace ? { createWorkspace: action.createWorkspace } : {}),
    }, controller);
  }

  // --- Remote Saved: the owner provider's native inputs. ---

  /**
   * The owner-side native Saved view's listing inputs, read at every list. They
   * are exactly the inputs the Local picker and the exited-row restart use: the
   * actual native agent directory of this host's session setup, the resolved Pi
   * executable, and its admitted version, and only while this host's one manager
   * is open and teardown has not begun. Anything unknown is `undefined`
   * (unavailable): nothing is repaired, created, or migrated on its behalf.
   */
  function readNativeSavedCatalogOptions(): NativeSavedCatalogReadOptions | undefined {
    if (shutdownRequested || manager === undefined) return undefined;
    const agentDir = sessionSetup?.nativeAgentDir;
    const activePi = pi;
    if (typeof agentDir !== "string" || agentDir === "" || activePi === undefined
      || typeof activePi.file !== "string" || activePi.file === ""
      || typeof activePi.version !== "string" || activePi.version === "") return undefined;
    return { agentDir, piExecutable: activePi.file, expectedPiVersion: activePi.version };
  }

  /**
   * The owner view's listing adapter onto this host's ONE listing dependency. It
   * accepts only the actual native inputs above plus a real abort signal (no
   * injected `listAll` bypass, no other executable or version) and forwards the
   * view's own freshness scope, so an owner catalog never supersedes the Local
   * picker's catalog or the reverse.
   */
  function listNativeSavedCatalog(listOptions: ListSavedSessionsOptions): Promise<SavedSessionCatalog> {
    try {
      const activePi = pi;
      const agentDir = listOptions?.agentDir;
      const piExecutable = listOptions?.piExecutable;
      const expectedPiVersion = listOptions?.expectedPiVersion;
      const signal = listOptions?.signal;
      const freshnessScope = listOptions?.freshnessScope;
      if (shutdownRequested || manager === undefined || activePi === undefined
        || listOptions?.listAll !== undefined
        || typeof agentDir !== "string" || agentDir === "" || agentDir !== sessionSetup?.nativeAgentDir
        || typeof piExecutable !== "string" || piExecutable !== activePi.file
        || typeof expectedPiVersion !== "string" || expectedPiVersion !== activePi.version
        || signal === undefined || signal === null || typeof signal.aborted !== "boolean") {
        return Promise.reject(new Error("saved catalog listing is unavailable"));
      }
      return Promise.resolve(dependencies.listSavedCatalog({
        agentDir,
        piExecutable,
        expectedPiVersion,
        signal,
        ...(freshnessScope === undefined ? {} : { freshnessScope }),
      }));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  // --- Remote Saved: requester-side receipts, admission, and queued fences. ---

  /**
   * The optional Saved controller of the ONE coordinator, feature-detected every
   * time like Close and Create. An older coordinator or fake simply has none, and
   * the picker then reports a fixed notice; nothing ever falls back to Local.
   */
  function ownerSavedController(): PeerSavedController | undefined {
    const coordinator = peerCoordinator as (Partial<PeerCoordinatorWithSaved> | undefined);
    if (coordinator === undefined) return undefined;
    try {
      const candidate = coordinator.ownerSaved;
      if (candidate === undefined || candidate === null
        || typeof candidate.list !== "function"
        || typeof candidate.search !== "function"
        || typeof candidate.window !== "function"
        || typeof candidate.resume !== "function"
        || typeof candidate.remove !== "function") return undefined;
      return candidate;
    } catch {
      return undefined;
    }
  }

  /** A closed, frozen copy of one entry intent: no extra UI field survives. */
  function freezeRemoteSavedEntryIntent<T extends RemoteSavedEntryIntent>(intent: T): T {
    return Object.freeze({
      type: intent.type,
      pickerId: intent.pickerId,
      requestId: intent.requestId,
      revision: intent.revision,
      hostId: intent.hostId,
      hostRunId: intent.hostRunId,
      catalogId: intent.catalogId,
      resultId: intent.resultId,
      entryId: intent.entryId,
      renderToken: intent.renderToken,
    }) as unknown as T;
  }

  /**
   * Synchronous admission of one Resume or Delete-prepare: the picker frame the
   * writer ACTUALLY wrote must be this intent's exact frame (token, picker, query
   * revision, destination, run, catalog, result, and a drawn row holding the
   * entry), still current at the current outer geometry, form-slot pane, focus,
   * visibility, and Main epoch, AND the Sidebar's own strict last-instant check
   * must hold. On success the one-shot receipt is CONSUMED before anything is
   * handed to the coordinator, so a duplicate or held key can never resend.
   */
  function admitRemoteSavedPickerIntent(
    intent: PeerSavedUiResumeIntent | PeerSavedUiDeletePrepareIntent,
    markAdmitted: (requestId: number) => void,
  ): RemoteSavedAdmission | undefined {
    const activeSidebar = sidebar;
    if (activeSidebar === undefined || shutdownRequested || externalEditorActive
      || terminal === undefined || !terminalStarted) return undefined;
    const proof = features.consumeSavedPicker({
      pickerId: intent.pickerId,
      revision: intent.revision,
      hostId: intent.hostId,
      hostRunId: intent.hostRunId,
      catalogId: intent.catalogId,
      resultId: intent.resultId,
      entryId: intent.entryId,
      renderToken: intent.renderToken,
      needsDelete: intent.type === "saved-remote-delete-prepare",
    }, () => activeSidebar.remoteSavedIntentStillCurrent(intent));
    if (proof === undefined) return undefined;
    markAdmitted(intent.requestId);
    return Object.freeze({
      intent: freezeRemoteSavedEntryIntent(intent),
      ...proof.geometry,
    });
  }

  /**
   * Synchronous admission of one confirmed Delete: the ACTUALLY written
   * Local-style confirmation frame must carry the exact remote target Main
   * itself prepared (picker, query revision, destination, run, catalog, result,
   * entry), with this intent's token, at the current geometry, form-slot pane,
   * Main epoch, AND the Sidebar's own strict check must
   * hold. The frame and the preparation are consumed before any dispatch.
   */
  function admitRemoteSavedDeleteIntent(
    intent: PeerSavedUiDeleteIntent,
    markAdmitted: (requestId: number) => void,
  ): RemoteSavedAdmission | undefined {
    const activeSidebar = sidebar;
    if (activeSidebar === undefined || shutdownRequested || externalEditorActive
      || terminal === undefined || !terminalStarted) return undefined;
    const prepared = remoteSavedPrepared;
    if (prepared === undefined
      || prepared.pickerId !== intent.pickerId || prepared.revision !== intent.revision
      || prepared.hostId !== intent.hostId || prepared.hostRunId !== intent.hostRunId
      || prepared.catalogId !== intent.catalogId || prepared.resultId !== intent.resultId
      || prepared.entryId !== intent.entryId) return undefined;
    const proof = features.consumeRemoteDelete(
      { renderToken: intent.renderToken, target: prepared },
      () => activeSidebar.remoteSavedIntentStillCurrent(intent),
    );
    if (proof === undefined) return undefined;
    remoteSavedPrepared = undefined;
    markAdmitted(intent.requestId);
    return Object.freeze({
      intent: freezeRemoteSavedEntryIntent(intent),
      ...proof.geometry,
    });
  }

  /**
   * Main's one-shot admission boundary. The owner supplies the high-water
   * marker so it advances at the same receipt-consumption point as before.
   */
  function admitRemoteSavedEntry(
    intent: RemoteSavedEntryIntent,
    markAdmitted: (requestId: number) => void,
  ): RemoteSavedAdmission | undefined {
    return intent.type === "saved-remote-delete"
      ? admitRemoteSavedDeleteIntent(intent, markAdmitted)
      : admitRemoteSavedPickerIntent(intent, markAdmitted);
  }

  /**
   * The QUEUED-write re-proof of one consumed admission, evaluated by the
   * coordinator at admission and again inside the ordered write that calls the
   * transport. It re-proves that THIS attempt still owns the destination's one
   * in-flight slot, that teardown/editor handoff did not begin, that the outer
   * size and the form-slot pane are exactly the admitted ones and Main's epoch
   * never moved (so a resize, cover, or editor handoff — even one returning to
   * the same geometry — refuses), and that the Sidebar's frozen operation still
   * owns its full semantic context, including current delete exposure. An
   * identical harmless repaint changes none of these facts.
   */
  function remoteSavedAdmissionStillCurrent(
    admission: RemoteSavedAdmission,
    slotCurrent: () => boolean,
  ): boolean {
    if (shutdownRequested || externalEditorActive || terminal === undefined || !terminalStarted) return false;
    const activeSidebar = sidebar;
    if (activeSidebar === undefined) return false;
    if (!slotCurrent()) return false;
    if (!features.savedGeometryIsCurrent(admission)) return false;
    return activeSidebar.remoteSavedAdmittedIntentStillOwned(admission.intent);
  }

  /**
   * Stage an owner-started row before the Sidebar completes the Resume. The
   * returned rollback restores only this attempt's staging, including when the
   * staged value is undefined because the row is already observed.
   */
  function stageRemoteSavedResume(
    intent: PeerSavedUiResumeIntent,
    facts: { readonly hostRunId: string; readonly rowId: string },
  ): () => void {
    const rowObserved = peerUiSnapshot?.hosts?.some((host) =>
      host.id === intent.hostId
      && (host.roster.hostRunId ?? null) === facts.hostRunId
      && host.roster.rows?.some((row) => row.id === facts.rowId) === true) === true;
    const previous = pendingCreatedRemote;
    const staged = rowObserved
      ? undefined
      : Object.freeze({ hostId: intent.hostId, hostRunId: facts.hostRunId, rowId: facts.rowId });
    pendingCreatedRemote = staged;
    return () => {
      if (pendingCreatedRemote === staged) pendingCreatedRemote = previous;
    };
  }

  /** Record Main's exact prepared target while opening its confirmation dialog. */
  function prepareRemoteSavedDelete(
    activeSidebar: RemoteSavedOperationsSidebar,
    intent: PeerSavedUiDeletePrepareIntent,
  ): void {
    // A new object for every preparation, even of the same entry: its identity is
    // what a written confirmation is bound to.
    const prepared: RemoteDeleteTarget = Object.freeze({
      pickerId: intent.pickerId,
      revision: intent.revision,
      hostId: intent.hostId,
      hostRunId: intent.hostRunId,
      catalogId: intent.catalogId,
      resultId: intent.resultId,
      entryId: intent.entryId,
    });
    remoteSavedPrepared = prepared;
    let opened = false;
    try {
      opened = activeSidebar.completeRemoteSavedDeletePrepare(intent.requestId, true);
    } catch {
      opened = false;
    }
    if ((!opened || !activeSidebar.savedDeleteConfirmationActive) && remoteSavedPrepared === prepared) {
      remoteSavedPrepared = undefined;
    }
  }

  function handleSidebarAction(
    action: SidebarAction,
    sourceSidebar: SidebarController | undefined = sidebar,
  ): void {
    if (shutdownRequested) return;
    // A fresh-native refresh is a read-only consequence of opening the New form or
    // changing its Host, not a deliberate action of its own: it never invalidates
    // a pending automatic activation, selects, focuses, or changes visibility.
    if (action.type === "new-form-native-refresh") {
      refreshNewFormNativeTargets(action.refreshId, action.hostId);
      return;
    }
    // Any deliberate user action invalidates a pending automatic activation.
    deliberateActionGeneration += 1;
    switch (action.type) {
      case "host-resources-refresh":
        requestHostResources(action, sourceSidebar);
        reconcileLayout(true);
        scheduleRedraw();
        return;
      case "host-resources-dismiss":
        if (sourceSidebar !== undefined && sourceSidebar === sidebar) {
          retireHostResourcesRequest(action.requestId, sourceSidebar);
        }
        reconcileLayout(true);
        scheduleRedraw();
        return;
      case "peer-open":
        sidebar?.openPeerMenu();
        reconcileLayout(true);
        scheduleRedraw();
        return;
      case "peer-consent": {
        if (features.provePeerConsent(action) === undefined) {
          sidebar?.showError("Pairing confirmation changed or is not yet displayed; review it again");
          scheduleRedraw();
          return;
        }
        let confirmed = false;
        try { confirmed = peerCoordinator?.decideConsent(action.consentId, action.decision) === true; } catch { /* fixed UI status below */ }
        if (!confirmed) {
          sidebar?.showError("The pairing decision was not confirmed; check the host status");
          scheduleRedraw();
        }
        return;
      }
      case "peer-storage-repair": {
        // A distinct entry point, never the ordinary command path: Main proves its
        // own actual-written confirmation frame for the frozen generation first.
        if (features.consumePeerRepair(action) === undefined) {
          sidebar?.showError("The repair confirmation changed or is not yet displayed; review it again");
          scheduleRedraw();
          return;
        }
        const coordinator = peerCoordinator;
        const repair = coordinator?.repairStorageProtection;
        if (!coordinator || typeof repair !== "function") {
          sidebar?.showError("The permission repair is unavailable in this host; nothing was changed");
          scheduleRedraw();
          return;
        }
        void Promise.resolve().then(async () => {
          if (shutdownRequested) return "not-run" as const;
          return await repair.call(coordinator, action.generation);
        }).then((admission) => {
          if (!shutdownRequested && admission === "not-run") {
            sidebar?.showError("The permission repair did not run; nothing was changed");
          }
        }).catch(() => {
          if (!shutdownRequested) sidebar?.showError("The permission repair outcome is unknown; restart Pi before using Network");
        }).finally(() => {
          if (!shutdownRequested) { reconcileLayout(true); scheduleRedraw(); }
        });
        return;
      }
      case "peer-listener":
      case "peer-auto-reconnect":
      case "peer-bell":
      // Viewer remote input/copy and the owner history-deletion policy are saved
      // settings like the bell: Main forwards the drawn intent and the coordinator
      // persists it. Neither restarts, disconnects, or reconnects anything here.
      case "peer-viewer-native-input":
      case "peer-remote-history-delete":
      // The owner-side remote Review-settings opt-in is saved the same way and
      // likewise changes no connection, grant, host permission, or other setting.
      case "peer-remote-review-settings":
      // The three Network opt-ins (#788) are saved settings forwarded the same way;
      // the coordinator owns their persistence and any later relay/sync behavior.
      case "peer-bidirectional-sync":
      case "peer-relay-hosts":
      case "peer-inter-session-communication":
      case "peer-allow-host-relay":
      case "peer-add":
      case "peer-edit-host":
      case "peer-connect":
      case "peer-disconnect":
      case "peer-remove":
      case "peer-revoke":
        performPeerCommand(action);
        return;
      case "forward":
        routeForward(action.data);
        return;
      case "select": {
        // This action is emitted only by an explicit roster activation. A
        // remembered-but-unavailable entry has no process to own, so it never
        // becomes the input owner; the refusal is surfaced instead.
        const unavailableSlot = slotIdFromRosterErrorItemId(action.id);
        if (unavailableSlot !== undefined) {
          sidebar?.showError(ROSTER_UNAVAILABLE_MESSAGE);
          scheduleRedraw();
          return;
        }
        // Metadata-only remote rows and stale/malformed UI targets never become
        // a local input owner. The sidebar's local/remote kinds stay separate;
        // this independently refuses a target absent from the local inventory.
        if (!views.some((view) => view.id === action.id) || removedExitedIds.has(action.id)) {
          sidebar?.showError("That local session is no longer available");
          scheduleRedraw();
          return;
        }
        contentTarget = { kind: "local", id: action.id };
        contentSelectionGeneration += 1;
        rememberedActiveSlot = rowSlots.get(action.id);
        // A local (or passive) selection releases the single global remote
        // stream: the one content controller is told nothing is selected, the
        // accepted remote frame and its status are dropped, and the ordinary
        // local view resumes. No remote row is stopped, retried, or notified.
        clearRemoteContentSelection();
        // Selecting is how a session starts being displayed and sized by this
        // terminal; the manager recomputes only this row's geometry (#474).
        localViewerDirty = true;
        syncRosterAndSchedule();
        reconcileLayout(true);
        return;
      }
      case "remote-close-request":
        // A deliberate d/Delete on a remote card. Nothing is sent until this
        // side's own written-highlight gate, the local preflight, and (when the
        // owner row is busy or unknown) a written confirmation all agree.
        requestRemoteClose(action);
        return;
      case "remote-close-confirmed":
        // The one deliberate confirmation of a written dialog frame. It is
        // rechecked and consumed synchronously, before any await.
        confirmRemoteClose(action);
        return;
      case "recover-remote":
        requestRemoteRecovery(action);
        return;
      case "select-remote": {
        // An ordinary Enter/left press on one projected remote roster card. It
        // selects only the DISPLAYED source: never a local select, resume,
        // create, stop, remove, rename, quit, consent, connect, or trust change.
        selectRemoteContent(action.hostId, action.hostRunId, action.rowId);
        return;
      }
      case "reorder-session": {
        // One committed left-roster reorder: the sidebar's transient preview is
        // committed HERE and nowhere else.
        applySessionReorder(action.source, action.target, action.placement);
        return;
      }
      case "detach-view": {
        // Explicit "display nothing" (#474): this sidebar stops displaying,
        // feeding, and sizing one session. Owned processes and their work,
        // status, the roster's remembered entries, saved conversations, and this
        // host's lifetime are untouched; no child (local or remote) is stopped,
        // closed, or replaced, and a later Enter on a row displays it again.
        if (contentTarget === undefined) {
          sidebar?.showError(NO_LOCAL_VIEW_MESSAGE);
          scheduleRedraw();
          return;
        }
        const detachingRemote = contentTarget.kind === "remote";
        contentTarget = undefined;
        contentSelectionGeneration += 1;
        if (detachingRemote) {
          // Releasing a remote display never rewrites the local roster's
          // remembered active entry.
          clearRemoteContentSelection();
        } else {
          rememberedActiveSlot = undefined;
        }
        localViewerDirty = true;
        syncRosterAndSchedule();
        reconcileLayout(true);
        sidebar?.showError(LOCAL_VIEW_DETACHED_MESSAGE);
        scheduleRedraw();
        return;
      }
      case "create":
        // Prove both forms of creation against the exact written Local frame
        // before launching or queueing the request.
        if (action.createWorkspace && !proveLocalCreateWorkspaceFrame(action)) {
          reconcileLayout(true);
          scheduleRedraw();
          return;
        }
        if (negotiationReady) launchCreate(action);
        else deferredCreates.set(action.requestId, action);
        reconcileLayout(true);
        scheduleRedraw();
        return;
      case "create-on-peer":
        // A deliberate REMOTE New submission. It is never folded into the local
        // `create` path: this side proves the exact written form first, and the
        // owner host performs the one create in its own run.
        launchCreateOnPeer(action);
        reconcileLayout(true);
        scheduleRedraw();
        return;
      case "create-native-on-peer":
        // A deliberate REMOTE New submission of a NATIVE session on the explicitly
        // selected owner. It shares every written-form, run, and single-in-flight
        // fence of the Pi remote New and adds the drawn-provider proof; it is never
        // answered by a local create or a Pi create.
        launchCreateOnPeer(action);
        reconcileLayout(true);
        scheduleRedraw();
        return;
      case "edit-remote":
        openRemoteNameEdit(action);
        return;
      case "edit-remote-native":
        openRemoteNativeNameEdit(action);
        return;
      case "rename-remote":
        launchRemoteRename(action);
        return;
      case "rename-codex-remote":
        launchRemoteCodexRename(action);
        return;
      case "edit-owned-codex": {
        const owner = manager;
        const editor = sidebar;
        if (!editor) return;
        let admission: NativeCodexNameEdit | undefined;
        if (views.some((row) => row.id === action.id && row.backend === "codex")
          && typeof owner?.openOwnedCodexNameEdit === "function"
          && typeof owner.submitOwnedCodexNameEdit === "function") {
          // Pin the exact provider selection on this E press. Do not reopen or
          // infer it later from the row id, displayed label, or current selection.
          try { admission = owner.openOwnedCodexNameEdit(action.id); } catch { /* unavailable */ }
        }
        if (admission === undefined || !editor.openOwnedCodexEdit(action.id, admission)) {
          editor.showError("Codex name unavailable; nothing was sent");
        }
        reconcileLayout(true);
        return;
      }
      case "rename-owned-codex": {
        const owner = manager;
        const editor = sidebar;
        if (!editor) return;
        const admission = editor.takeOwnedCodexNameAdmission(action.requestId);
        if (admission === undefined) return; // Not this form's first handoff.
        const settle = (result: NativeCodexNameEditResult): void => {
          if (shutdownRequested || sidebar !== editor) return;
          // Only the ordinary manager onChange path publishes the observed label.
          if (editor.settleOwnedCodexRename(action.requestId, result)) reconcileLayout(true);
        };
        if (typeof owner?.submitOwnedCodexNameEdit !== "function") {
          settle("refused");
          return;
        }
        try {
          void owner.submitOwnedCodexNameEdit(admission, action.name).then(settle, () => settle("unconfirmed"));
        } catch {
          settle("unconfirmed");
        }
        return;
      }
      case "edit": {
        if (!sidebar) return;
        const row = views.find((candidate) => candidate.id === action.id);
        const observed = row?.nativeSession;
        if (!observed || observed.sessionId !== action.nativeSession.sessionId
          || observed.epoch !== action.nativeSession.epoch) {
          sidebar.showError("Session name changed or is unavailable; reopen Edit from the current row");
          scheduleRedraw();
          return;
        }
        const opened = sidebar.openEdit({
          id: row.id,
          nativeSession: action.nativeSession,
          currentName: observed.name,
        });
        if (!opened) sidebar.showError("Session name could not be edited while this row is changing");
        reconcileLayout(true);
        scheduleRedraw();
        return;
      }
      case "rename": {
        if (!manager || !sidebar) return;
        const request = {
          expectedSessionId: action.expectedSessionId,
          expectedSessionEpoch: action.expectedSessionEpoch,
          name: action.name,
        };
        void manager.rename(action.id, request).then(
          (result) => {
            if (shutdownRequested || !sidebar) return;
            sidebar.completeRename(action.requestId, result.status);
            syncRosterAndSchedule();
            reconcileLayout(true);
          },
          () => {
            if (shutdownRequested || !sidebar) return;
            sidebar.failRename(action.requestId, "Pi could not set or verify the new session name; the active session was not changed");
            scheduleRedraw();
          },
        );
        return;
      }
      case "remove": {
        const unavailableSlot = slotIdFromRosterErrorItemId(action.id);
        if (unavailableSlot !== undefined) {
          removeRosterEntry(unavailableSlot);
          return;
        }
        removeExitedRow(action.id);
        return;
      }
      case "resume-row":
        if (negotiationReady) void launchRowResume(action.requestId, action.id);
        else deferredRowResumes.set(action.requestId, { requestId: action.requestId, id: action.id });
        scheduleRedraw();
        return;
      case "retry-native-row":
        if (negotiationReady) void launchRowResume(action.requestId, action.id, true);
        else deferredRowResumes.set(action.requestId, { requestId: action.requestId, id: action.id, retryNative: true });
        scheduleRedraw();
        return;
      case "retry-native-row-cancel":
      case "resume-row-cancel": {
        deferredRowResumes.delete(action.requestId);
        const pending = rowResumeRequests.get(action.requestId);
        if (pending === undefined) return;
        rowResumeRequests.delete(action.requestId);
        try { pending.controller.abort(); } catch { /* abort is best-effort */ }
        const record = rowResumeTasks.get(pending.oldId);
        if (record !== undefined && record.controller === pending.controller && !record.spawned) {
          // Pre-spawn cancellation releases the duplicate fence so a later
          // deliberate retry can start; an already-started child is never canceled.
          rowResumeTasks.delete(pending.oldId);
        }
        return;
      }
      case "stop-remove":
        launchRowStop(action.id, action.confirmed);
        return;
      // Remote Saved picker intents for the selected OWNER host. They never reach
      // the Local catalog, `deleteSavedFile`, or this host's own service: every
      // request names only opaque owner handles plus the exact owner run, and the
      // owner performs its own native listing, search, Resume, and Delete.
      case "saved-remote-list":
      case "saved-remote-search":
      case "saved-remote-window":
        remoteSavedOperations.handleRead(action);
        return;
      case "saved-remote-resume":
      case "saved-remote-delete-prepare":
      case "saved-remote-delete":
        remoteSavedOperations.handleEntry(action);
        return;
      case "saved-remote-dismiss":
        // The picker stopped owning the pane. Only Main's own UNSENT read and
        // private references for it are dropped: accepted owner work is never
        // cancelled or replayed, and a just-staged owner row awaiting its first
        // roster observation (a completing Resume) is deliberately kept.
        remoteSavedOperations.dismiss(action.pickerId);
        if (remoteSavedPrepared?.pickerId === action.pickerId) remoteSavedPrepared = undefined;
        features.savedPickerDismissed(action.pickerId);
        return;
      case "saved-list": {
        if (!sidebar || sidebar.savedPickerRequestId !== action.requestId) return;
        startSavedCatalogList(action.requestId, action.requestId);
        reconcileLayout(true);
        scheduleRedraw();
        return;
      }
      case "saved-refresh":
        if (!sidebar || sidebar.savedPickerRequestId !== action.pickerId) return;
        startSavedCatalogList(action.requestId, action.pickerId);
        scheduleRedraw();
        return;
      case "saved-search": {
        const activeSidebar = sidebar;
        const catalog = savedCatalog;
        if (!activeSidebar || activeSidebar.savedPickerRequestId !== action.pickerId
          || action.revision !== activeSidebar.savedQueryRevisionNumber
          || action.query !== activeSidebar.savedQuery
          || !isSavedSessionCatalog(catalog) || savedCatalogPickerId !== action.pickerId
          || savedCatalogRequestId === undefined) return;
        features.revokeSavedDelete();
        const filtered = searchSavedSessions(catalog, action.query);
        invalidateMouseAuthorization();
        activeSidebar.completeSavedSearch(
          action.pickerId,
          action.revision,
          savedPickerRows(filtered),
        );
        scheduleRedraw();
        return;
      }
      case "saved-dismiss": {
        if (sidebar?.savedPickerRequestId !== action.pickerId) return;
        features.revokeSavedDelete();
        if (savedCatalogPickerId === action.pickerId) {
          savedCatalog = undefined;
          savedCatalogPickerId = undefined;
          savedCatalogRequestId = undefined;
        }
        for (const [requestId, controller] of savedListControllers) {
          try { controller.abort(); } catch { /* exact picker listings are best-effort canceled */ }
          savedListControllers.delete(requestId);
        }
        invalidateMouseAuthorization();
        return;
      }
      case "saved-delete-prepare": {
        features.revokeSavedDelete();
        invalidateMouseAuthorization();
        const activeSidebar = sidebar;
        const owner = manager;
        const catalog = savedCatalog;
        let allowed = false;
        let message = "The saved conversation is no longer available; reopen the picker";
        const currentRequest = activeSidebar?.isSavedDeletePreparationCurrent(
          action.requestId, action.pickerId, action.id, action.file, action.revision,
        ) === true && activeSidebar?.savedPickerRequestId === action.pickerId;
        if (activeSidebar && currentRequest) {
          if (owner && isSavedSessionCatalog(catalog) && savedCatalogPickerId === action.pickerId
            && savedCatalogRequestId !== undefined) {
            const row = catalog.rows.find((candidate) => candidate.id === action.id && candidate.file === action.file);
            if (row !== undefined && searchSavedSessions(catalog, activeSidebar.savedQuery).includes(row)) {
              const refusal = hostService.validateSavedConversationDeletion(catalog, row);
              if (refusal === undefined) {
                allowed = true;
                message = "";
              } else {
                message = savedDeletionRefusalNotice(refusal);
              }
            }
          }
          activeSidebar.completeSavedDeleteCheck(action.requestId, allowed, message);
        }
        scheduleRedraw();
        return;
      }
      case "saved-delete": {
        const activeSidebar = sidebar;
        const owner = manager;
        const catalog = savedCatalog;
        if (!activeSidebar || !owner || !activeSidebar.isSavedDeleteConfirmationCurrent(
          action.requestId, action.pickerId, action.id, action.file, action.revision,
        ) || !features.provesLocalSavedDelete()) return;
        if (!isSavedSessionCatalog(catalog) || savedCatalogPickerId !== action.pickerId
          || savedCatalogRequestId === undefined) {
          activeSidebar.completeSavedDelete(action.requestId, "The saved list changed; no file was deleted", false);
          scheduleRedraw();
          return;
        }
        const row = catalog.rows.find((candidate) => candidate.id === action.id && candidate.file === action.file);
        if (row === undefined || !searchSavedSessions(catalog, activeSidebar.savedQuery).includes(row)) {
          activeSidebar.completeSavedDelete(action.requestId, "The selected saved conversation is no longer in this query; no file was deleted", false);
          scheduleRedraw();
          return;
        }
        const expectedCatalogRequestId = savedCatalogRequestId;
        const validate = (): string | undefined => {
          if (shutdownRequested || manager !== owner || sidebar !== activeSidebar
            || activeSidebar.savedPickerRequestId !== action.pickerId
            || !activeSidebar.isSavedDeleteConfirmationCurrent(
              action.requestId, action.pickerId, action.id, action.file, action.revision,
            ) || !features.provesLocalSavedDelete()
            || savedCatalog !== catalog || savedCatalogPickerId !== action.pickerId
            || savedCatalogRequestId !== expectedCatalogRequestId
            || !searchSavedSessions(catalog, activeSidebar.savedQuery).includes(row)) {
            return "stale-catalog";
          }
          return hostService.validateSavedConversationDeletion(catalog, row);
        };
        let result: SavedSessionDeletionResult;
        try {
          result = dependencies.deleteSavedFile(row.file, { validate });
        } catch {
          result = { ok: false, method: "unlink", error: "saved conversation could not be deleted" };
        }
        const message = result.ok
          ? result.method === "trash" ? "Saved conversation moved to trash" : "Saved conversation permanently deleted"
          : savedDeletionFailureMessage(result);
        activeSidebar.completeSavedDelete(action.requestId, message, result.ok);
        scheduleRedraw();
        return;
      }
      case "saved-cancel": {
        const controller = savedListControllers.get(action.requestId);
        if (controller !== undefined) {
          savedListControllers.delete(action.requestId);
          try {
            controller.abort();
          } catch { /* abort is best-effort */ }
        }
        return;
      }
      case "logging-save": {
        if (!sidebar) return;
        if (!hostShortcutAgentDir) {
          sidebar.failLoggingSave(action.requestId, "Host settings are unavailable");
          scheduleRedraw();
          return;
        }
        const agentDir = hostShortcutAgentDir;
        saveSettings("logging", action.requestId, { write: () => {
          dependencies.writeHostLoggingConfig(agentDir, action.logging);
        }, apply: () => {
          configuredLogging = action.logging;
          const correcting = loggingWarning !== undefined;
          loggingWarning = undefined;
          applicationLog?.configure({ ...configuredLogging, ...logOverrides });
          if (sidebar?.completeLoggingSave(action.requestId, configuredLogging) && correcting && shortcutWarning) {
            sidebar.openShortcutSettings(shortcutWarning);
          }
        }, message: () => "Logging settings could not be saved; previous settings remain active",
          fail: (message) => sidebar?.failLoggingSave(action.requestId, message),
        });
        return;
      }
      case "host-shortcuts-save": {
        if (!sidebar) return;
        if (hostShortcutAgentDir === undefined) {
          sidebar.failHostShortcutSave(action.requestId, "The native Pi agent directory is unavailable; settings were not saved");
          scheduleRedraw();
          return;
        }
        const agentDir = hostShortcutAgentDir;
        saveSettings("shortcuts", action.requestId, { write: () => {
          const proposed = normalizeHostShortcutBindings(action.bindings);
          const effectiveToggle = legacyToggleOverride ? effectiveHostShortcuts.toggle : proposed.toggle;
          assertHostShortcutsDistinct(effectiveToggle, proposed.returnToMain);
          const saved = dependencies.writeHostShortcutConfig(
            agentDir,
            proposed,
            legacyToggleOverride ? effectiveToggle : undefined,
          );
          return { saved, effectiveToggle };
        }, apply: ({ saved, effectiveToggle }) => {
          const effective = {
            toggle: legacyToggleOverride ? effectiveToggle : saved.toggle,
            returnToMain: saved.returnToMain,
          };
          assertHostShortcutsDistinct(effective.toggle, effective.returnToMain);
          configuredHostShortcuts = saved;
          shortcutWarning = undefined;
          effectiveHostShortcuts = effective;
          sidebar?.completeHostShortcutSave(action.requestId, saved);
          reconcileLayout(true);
        }, message: (error) => settingsSaveMessage(error,
          "Host shortcut settings could not be saved; previous bindings remain active"),
          fail: (message) => sidebar?.failHostShortcutSave(action.requestId, message),
        });
        return;
      }
      case "theme-save": {
        if (!sidebar) return;
        if (hostShortcutAgentDir === undefined) {
          sidebar.failThemeSave(action.requestId,
            "The native Pi agent directory is unavailable; appearance was not saved");
          scheduleRedraw();
          return;
        }
        const agentDir = hostShortcutAgentDir;
        saveSettings("theme", action.requestId, { write: () =>
          dependencies.writeAppearanceConfig(agentDir, { theme: action.theme }), apply: (saved) => {
          configuredAppearance = saved;
          appearanceNotice = undefined;
          // Persistence succeeded, so the new palette goes live immediately in
          // this host's own panes: no restart, and nothing is written to a
          // child, to a native Pi theme, or to Pi's configuration.
          sidebar?.completeThemeSave(action.requestId, saved.theme);
        },
        // A refused write keeps the previously saved appearance active and
        // leaves the existing settings file exactly as it was.
        message: (error) => settingsSaveMessage(error,
          "Appearance settings could not be saved; the previous appearance remains active"),
          fail: (message) => sidebar?.failThemeSave(action.requestId, message),
        });
        return;
      }
      case "saved-open": {
        if (!manager || !sidebar) return;
        if (negotiationReady) launchSavedOpen(action.requestId, action.file, action.sessionId);
        else deferredSavedOpens.set(action.requestId, { file: action.file, sessionId: action.sessionId });
        scheduleRedraw();
        return;
      }
      case "visibility":
        // Showing or hiding the pane is a genuine visibility change for every
        // remote Saved receipt and admitted-but-unsent remote Saved intent.
        features.visibilityChanged();
        reconcileLayout(true);
        pointer.syncCapture();
        scheduleRedraw();
        return;
      case "terminal-diagnostics-clear":
        // Clears only the warning the user saw; the private log is never
        // deleted, rotated, or reset, and focus/ownership are unchanged.
        if (diagnosticsWarning.clear(action.throughCount, action.failureShown)) publishDiagnosticsWarning();
        else scheduleRedraw();
        return;
      case "quit":
        // SidebarController emits this only after its required confirmation.
        requestShutdown(false);
        return;
    }
  }

  function beginShutdown(): void {
    if (shutdownPromise) return;
    // Reserve teardown before invoking any owned component; shutdown() marks
    // manager admission closed synchronously, before a pending create can
    // advance through its next native-launch checkpoint.
    shutdownPromise = Promise.resolve();
    shutdownRequested = true;
    // Teardown ends every held button and the edge-hold timer at once; no reorder,
    // activation, or preview is committed on the way out. The reporting modes,
    // including a drag's temporary upgrade, are disabled below.
    pointer.dispose();
    savedCatalog = undefined;
    savedCatalogPickerId = undefined;
    savedCatalogRequestId = undefined;
    // No drawn dialog, form, or picker receipt survives teardown, and nothing
    // admitted from one but still unsent can be sent. An already-handed remote
    // create is not cancelled or re-sent here.
    features.dispose();
    pendingCreatedRemote = undefined;
    sidebar?.discardOwnedCodexNameAdmission();
    // An open LOCAL review settings never survives teardown: its unsaved draft
    // is discarded and its outstanding screens/edits settle as cancels (#653).
    try { sidebar?.cancelReviewSettings(); } catch { /* teardown continues */ }
    // Ephemeral per-target reminders never outlive this host run. An in-flight
    // close already handed to the owner is never re-sent or cancelled here.
    remoteCloseTracker.clear();
    // Remote Saved: the preparation and every unsent read are dropped. A request
    // already handed to the coordinator is never cancelled, re-sent, or claimed
    // stopped here.
    remoteSavedPrepared = undefined;
    remoteSavedOperations.dispose();
    sidebar?.disposeSavedPicker();
    invalidateMouseAuthorization();
    // Display facts only. The coordinator's own bounded close stays the single
    // resource barrier (no extra Main await), and its content callback is fenced
    // above, so no observation can paint or resurrect anything after teardown.
    remoteContentView = undefined;
    remoteContentStatus = undefined;
    contentStreamRequested = false;
    deferredCreates.clear();
    createWorkspaceFrameProofs.clear();
    deferredSavedOpens.clear();
    deferredRowResumes.clear();
    for (const slotId of [...autoRetries.keys()]) cancelAutoRetry(slotId);
    // Abort an in-flight startup roster restoration; nothing it has not already
    // started is spawned, and an already-started child stays owned.
    try { restoreAbort?.abort(); } catch { /* abort is best-effort */ }
    retireHostResourcesRequest();
    recoveryCatalogAbort.abort();
    // Abort every outstanding restart listing; a started child is never killed.
    for (const record of rowResumeTasks.values()) {
      try { record.controller.abort(); } catch { /* abort is best-effort */ }
    }
    for (const pending of rowResumeRequests.values()) {
      try { pending.controller.abort(); } catch { /* abort is best-effort */ }
    }
    // Abort every outstanding saved-conversation listing; late completions of
    // an aborted query never contribute to the UI.
    for (const controller of savedListControllers.values()) {
      try {
        controller.abort();
      } catch { /* abort is best-effort */ }
    }
    savedListControllers.clear();
    let peerShutdownTask: Promise<boolean> | undefined;
    if (peerCoordinator) {
      try {
        // Close latches network admission synchronously, independently of the
        // one local manager's child settlement. Neither path stops remote work.
        peerShutdownTask = Promise.resolve(peerCoordinator.close()).then(() => true, () => false);
      } catch {
        cleanupFailure = true;
        peerNetworkSettled = false;
      }
    }
    // #682: close native managed admissions at once and retire every owner
    // hold; each held execution manager hands off through its canonical
    // shutdown and detach. Awaited below before ownership can be released.
    if (nativeManagedLane !== undefined && nativeManagedDrain === undefined) {
      try {
        nativeManagedDrain = nativeManagedLane.drain();
      } catch {
        nativeManagedDrain = Promise.resolve({ status: "failed", failures: [] });
      }
    }
    let shutdownTask: Promise<{ result?: ShutdownResult; failed: boolean }> | undefined;
    if (manager) {
      try {
        shutdownTask = Promise.resolve(manager.shutdown()).then(
          (result) => ({ result, failed: false }),
          () => ({ failed: true }),
        );
      } catch {
        cleanupFailure = true;
      }
    }

    shutdownPromise = Promise.resolve().then(async () => {
      let shutdownResult: ShutdownResult | undefined;

      const editorTask = externalEditorTask;
      if (editorTask) await Promise.allSettled([editorTask]);

      // Stop only mouse modes this host enabled. Unknown pre-existing modes
      // and foreign listeners are never guessed at or reset.
      if (terminalStarted && !pointer.releaseCapture("attempt-all")) cleanupFailure = true;

      if (observerListenerAttached && passiveInputListener) {
        try {
          dependencies.stdin.removeListener("data", passiveInputListener);
        } catch {
          cleanupFailure = true;
        }
        observerListenerAttached = false;
      }
      try {
        observer?.dispose();
      } catch {
        cleanupFailure = true;
      }
      if (terminalStartAttempted && terminal && !externalEditorActive) {
        try {
          await terminal.drainInput(INPUT_DRAIN_MAX_MS, INPUT_DRAIN_IDLE_MS);
        } catch {
          cleanupFailure = true;
        }
        try {
          terminal.stop();
        } catch {
          cleanupFailure = true;
        }
        terminalStarted = false;
      }

      try {
        const flushed = await writer?.close();
        if (flushed === false) cleanupFailure = true;
      } catch {
        cleanupFailure = true;
      }

      if (manager) {
        if (shutdownTask) {
          try {
            const outcome = await shutdownTask;
            if (outcome.failed) cleanupFailure = true;
            else if (outcome.result) {
              shutdownResult = outcome.result;
              forcedCount = shutdownResult.forcedIds.length;
              // The manager's own settled shutdown result is positive evidence.
              ownedStateSettled = true;
            }
          } catch {
            // The startup-time rejection handler above keeps this defensive.
            cleanupFailure = true;
          }
        }
        // Native readiness waits are settled before the restart tasks are
        // awaited: shutdown must never hang for the readiness deadline, and a
        // pending replacement child is left owned and untouched.
        settleRowReadinessWaiters("failed");
        await Promise.allSettled([...createTasks, ...savedOpenTasks, ...rowStopTasks.values(), ...rowResumeTaskSet]);
      }

      if (manager) {
        try {
          await manager.dispose();
        } catch {
          cleanupFailure = true;
        }
      }
      // A native managed owner whose handoff did not complete may still write
      // under this host's state root: keep exclusive ownership (fail closed).
      let nativeManagedSettled = true;
      if (nativeManagedDrain) {
        let outcome: NativeManagedOwnerCustodyDrainResult | undefined;
        try {
          outcome = await nativeManagedDrain;
        } catch {
          // A drain promise that rejects carries no verdict at all: the failure
          // is real, only its cause is unobservable.
          outcome = undefined;
        }
        // Every read of the verdict happens inside the report's own containment,
        // so a malformed verdict still retains ownership and still lets cleanup
        // reach the diagnostics log and the broker.
        const report = nativeManagedDrainReport(outcome);
        if (report !== undefined) {
          nativeManagedSettled = false;
          cleanupFailure = true;
          safeReport(dependencies, report);
        }
      }
      if (peerShutdownTask) {
        peerNetworkSettled = await peerShutdownTask;
        if (!peerNetworkSettled) cleanupFailure = true;
      }
      // The one coordinator owns accepted network operations and its bounded
      // close is their settlement barrier. UI/start wrappers already handle
      // rejection and ignore shutdown callbacks; they own no other resources.
      // Never turn an unconfirmed barrier into an unbounded second wait for
      // abandoned work. Retain ownership and report the failed barrier below.
      if (!peerNetworkSettled) {
        safeReport(dependencies, "Network cleanup did not settle; agent-directory ownership is retained.");
      }
      // Owned-child settlement evidence comes from the one authoritative
      // manager through the owning-host service: a query that actually answered
      // is positive evidence, and unknown child state keeps exclusive ownership
      // held fail closed instead of releasing it.
      const settlement = hostService.observeOwnedChildSettlement(shutdownResult?.remainingIds.length);
      remainingCount = settlement.remaining;
      if (settlement.settled) ownedStateSettled = true;
      else cleanupFailure = true;
      // Settled rows' surfaces were disposed above (each flushes its pending
      // diagnostics first). Settle the private log's owned IO before
      // reporting; anything an unsettled child emits after this is not
      // persisted (the log no longer accepts records once closing). Pending
      // host clipboard routing diagnostics are handed over first, the same way.
      clipboardDiagnostics.flushNow();
      clipboardDiagnostics.dispose();
      if (diagnosticsLog) {
        try {
          const closed = await diagnosticsLog.close();
          // An unsettled close or a failed final flush (including a rejected
          // data sync) is a cleanup failure, never reported as success.
          if (!closed.settled || !closed.flushed) cleanupFailure = true;
        } catch {
          cleanupFailure = true;
        }
      }
      if (broker) {
        try {
          await broker.dispose();
        } catch {
          cleanupFailure = true;
        }
      }

      let failed = runtimeFailure || cleanupFailure || forcedCount > 0 || remainingCount > 0;
      // Exclusive agent-directory ownership is released only when owned shutdown
      // settled: a positively settled manager result or live-state answer, and no
      // owned process still unconfirmed. Unknown or absent child state (every
      // query unavailable) keeps ownership held (fail closed) so a later host
      // refuses instead of racing children that may still be running.
      // Saves still waiting to be tried again finish, within their bound, before
      // another host can take ownership.
      while (refusedRosterSave !== undefined || settingsSaves.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, REPLACE_RETRY_MS));
      }
      if (settingsLostAtExit) safeReport(dependencies, "Session host: the last settings change could not be saved; the previous settings remain");
      if (applicationLog) {
        // The last observable boundary precedes the writer flush and ownership release.
        logApplicationEvent({ event: "host.stop", outcome: failed ? "failed" : "started",
          level: failed ? "error" : "info", reason: runtimeFailure ? "runtime" : "shutdown", count: remainingCount });
        const closed = await applicationLog.close();
        if (!closed.settled) {
          ownedStateSettled = false;
          failed = true;
        }
      }
      if (hostState !== undefined) {
        if (remainingCount === 0 && ownedStateSettled && peerNetworkSettled && nativeManagedSettled) {
          let released = false;
          try {
            released = hostState.release();
          } catch {
            released = false;
          }
          if (!released) {
            cleanupFailure = true;
            failed = true;
            safeReport(dependencies, ROSTER_OWNERSHIP_MESSAGE);
          }
        } else {
          safeReport(dependencies, ROSTER_RETAINED_MESSAGE);
        }
      }
      // Keep repeated shutdown signals handled until the last owned IO and
      // directory release have settled. Listener cleanup can itself fail.
      removeOuterListeners();
      failed ||= runtimeFailure || cleanupFailure;
      if (failed && !shortcutStartupDiagnosticReported) {
        const details = forcedCount > 0 || remainingCount > 0
          ? `Session host shutdown: ${forcedCount} owned process(es) required forced termination; ${remainingCount} remain unconfirmed.`
          : GENERIC_FAILURE_MESSAGE;
        safeReport(dependencies, details);
      }
      finishRun(failed ? 1 : 0);
    }).catch(() => {
      // A final controller-level guard: no rejected teardown promise escapes.
      void applicationLog?.close().catch(() => undefined);
      cleanupFailure = true;
      removeOuterListeners();
      if (!shortcutStartupDiagnosticReported) safeReport(dependencies, GENERIC_FAILURE_MESSAGE);
      finishRun(1);
    });
  }

  try {
    addOuterListeners();
    if (dependencies.stdin.readableEnded) {
      requestShutdown(false);
      startupComplete = true;
      beginShutdown();
      return await runFinished;
    }

    let probeFailed = false;
    try {
      pi = dependencies.resolvePi({ executable: snapshot.piExecutable, env: snapshot.env });
    } catch {
      probeFailed = true;
    }
    // Let queued external signals run after the synchronous, bounded probe
    // before opening the broker or constructing any interactive resource.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (shutdownRequested) {
      startupComplete = true;
      beginShutdown();
      return await runFinished;
    }
    if (probeFailed || !pi || !pi.file || !pi.version) {
      throw new MainFailure("preflight");
    }

    broker = await dependencies.createBroker(snapshot.stateRoot === undefined
      ? undefined
      : { socketRoot: snapshot.stateRoot });
    if (shutdownRequested) {
      startupComplete = true;
      beginShutdown();
      return await runFinished;
    }

    observer = dependencies.createObserver({
      onChange: (flags) => {
        observedFlags = flags & 7;
        pointer.syncCapture();
        scheduleRedraw();
      },
    });
    terminal = dependencies.createTerminal();
    const initialCols = clampDimension(terminal.columns, 80);
    const initialRows = clampDimension(terminal.rows, 24);
    sessionSetup = dependencies.createSessionSetup({ env: snapshot.env });
    hostGraphicsEnabled = sessionSetup.nativeSetup && supportsSessionHostKittyGraphics(snapshot.env);
    if (typeof sessionSetup.nativeAgentDir === "string" && sessionSetup.nativeAgentDir !== "") {
      hostShortcutAgentDir = sessionSetup.nativeAgentDir;
      let readResult: HostShortcutConfigReadResult;
      try {
        readResult = dependencies.readHostShortcutConfig(hostShortcutAgentDir);
      } catch {
        throw new HostShortcutStartupFailure(
          "Session host refused: host shortcut settings could not be safely read. Fix or move the file before restarting.",
        );
      }
      if (readResult.status === "unavailable") throw new HostShortcutStartupFailure(readResult.message);
      configuredHostShortcuts = normalizeHostShortcutBindings(readResult.bindings);
      shortcutWarning = readResult.shortcutWarning;
      const logging = readLoggingSettings(readResult.logging, logOverrides);
      configuredLogging = logging.draft;
      loggingWarning = logging.warning;
      // The host's own appearance (#613) lives in the same per-agent
      // session-host scope. Absence selects the documented default without
      // creating a file. Unlike keybindings, an unreadable appearance file
      // cannot break input ownership, so it refuses NOTHING at startup: the
      // default stays active, the file is left untouched, and the bounded
      // refusal is shown inside the Theme pane where the operator can act.
      let appearanceResult: AppearanceConfigReadResult;
      try {
        appearanceResult = dependencies.readAppearanceConfig(hostShortcutAgentDir);
      } catch {
        appearanceResult = {
          status: "unavailable",
          message: "Session host refused: appearance settings could not be safely read. The file was left untouched; fix or move it before restarting.",
        };
      }
      if (appearanceResult.status === "loaded") configuredAppearance = appearanceResult.appearance;
      else if (appearanceResult.status === "unavailable") appearanceNotice = appearanceResult.message;
    }
    if (typeof sessionSetup.nativeAgentDir === "string" && sessionSetup.nativeAgentDir !== "") {
      // Created lazily on disk: no file exists until a diagnostic is recorded.
      try {
        diagnosticsLog = dependencies.createTerminalDiagnosticsLog({
          agentDir: sessionSetup.nativeAgentDir,
          identity: collectTerminalDiagnosticsIdentity({ packageRoot, piVersion: pi.version }),
          onStatus: (status, failure) => {
            if (diagnosticsWarning.setLogStatus(status, failure)) publishDiagnosticsWarning();
          },
        });
      } catch {
        // Shown with the warning only if a diagnostic actually occurs.
        diagnosticsLog = undefined;
        diagnosticsWarning.setLogStatus("unavailable", "open-failed");
      }
    } else {
      diagnosticsWarning.setLogStatus("unavailable", "agent-dir-unavailable");
    }
    try {
      const effectiveToggle = normalizeHostShortcutKey(
        snapshot.toggleKey ?? configuredHostShortcuts.toggle,
        "toggle",
      );
      const returnToMain = normalizeHostShortcutKey(configuredHostShortcuts.returnToMain, "returnToMain");
      assertHostShortcutsDistinct(effectiveToggle, returnToMain);
      effectiveHostShortcuts = { toggle: effectiveToggle, returnToMain };
    } catch {
      // A valid override can collide with a saved chord. Never let one key
      // own two actions; keep the editor reachable with a known-good pair.
      shortcutWarning = "Host shortcuts conflict with --sidebar-key; using defaults. Correct and save.";
      effectiveHostShortcuts = DEFAULT_HOST_SHORTCUTS;
      legacyToggleOverride = false;
    }
    // Global roster and single-host ownership (issue 331): acquire exclusive
    // ownership of the canonical Pi agent directory and read the persisted
    // roster BEFORE any roster entry, manager row, or child exists. A host that
    // shares the same agent directory refuses here with an actionable message
    // and starts nothing. Ownership is claimed inside the same per-agent
    // coordination entry that destructive cache cleanup takes (and, for the
    // launcher's coordinated handoff, inside the hold that already protected the
    // prepared selection), so no reclamation can delete this host's runtime while
    // it becomes the owner.
    if (sessionSetup.nativeSetup === true
      && typeof sessionSetup.nativeAgentDir === "string" && sessionSetup.nativeAgentDir !== "") {
      const opened = dependencies.openHostState({ agentDir: sessionSetup.nativeAgentDir, hostId: randomUUID() });
      if (opened.status === "refused") {
        safeReport(dependencies, opened.message);
        runtimeFailure = true;
        shutdownRequested = true;
        startupComplete = true;
        beginShutdown();
        return await runFinished;
      }
      hostState = opened.state;
      applicationLog = new HostApplicationLog(hostState.agentDir, () => {
        const message = "Session host application log unavailable; events may be missing.";
        if (sidebar && !shutdownRequested) { sidebar.showError(message); scheduleRedraw(); }
        else safeReport(dependencies, message);
      });
      if (!loggingWarning) applicationLog.configure({ ...configuredLogging, ...logOverrides });
      logApplicationEvent({ event: "host.start", outcome: "started", correlationId: hostState.hostId });
      logApplicationEvent({ event: "roster.restore", correlationId: hostState.hostId,
        ...(hostState.problem !== undefined ? { level: "error", outcome: "failed", reason: "read-failed" } as const
          : hostState.roster ? { outcome: "succeeded", entries: hostState.roster.entries.length } as const
          : { outcome: "empty", reason: "missing" } as const) });
      initializeRosterRecords(opened.state.roster);
      if (opened.state.roster !== undefined && opened.state.problem === undefined) {
        pruneCommittedRosterAssociations();
      }
    }
    const activeSessionSetup = sessionSetup;
    const createTextField = (options: SidebarFieldFactoryOptions) => {
      if (!activeSessionSetup.nativeAgentDir) {
        throw new Error("native Pi agent directory is unavailable for session-host fields");
      }
      const keybindings = loadNativeFieldKeybindings(activeSessionSetup.nativeAgentDir);
      const common = {
        initialText: options.initialText,
        keybindings: keybindings.manager,
        actionBindings: {
          clear: "app.clear",
          submit: "tui.input.submit",
          cancel: "app.interrupt",
          externalEditor: "app.editor.external",
        },
        onInvalidate: options.onInvalidate,
        onSubmit: options.onSubmit,
        onCancel: options.onCancel,
        onReject: options.onReject,
        onChange: options.onChange,
        onExternalEditor: startExternalEditor,
      };
      // `plain` is a REMOTE New form's workspace: canonical owner text with the
      // ordinary workspace bound and NO local filesystem completion at all.
      const field = options.kind === "path"
        ? createSessionHostTextField({
          ...common,
          kind: "path",
          workspaceBasePath: snapshot.startupCwd,
        })
        : options.kind === "plain"
          ? createPlainOwnerWorkspaceField({
            ...common,
            workspaceBasePath: snapshot.startupCwd,
          })
          // A generic settings value (#653): the shared field's own bound, and
          // multi-line only when asked; Ctrl+G reports both to the editor call.
          : options.kind === "text"
            ? createSessionHostTextField({
              ...common, kind: "text", multiline: options.multiline === true,
              maxTextBytes: options.purpose === "cloneUrl" ? CLONE_URL_MAX_BYTES : options.purpose === "cloneBranch" ? CLONE_BRANCH_MAX_BYTES : undefined,
            })
            : createSessionHostTextField({ ...common, kind: "name" });
      return {
        field,
        ...resolveSessionHostFieldBindings(keybindings.manager),
        ...(keybindings.notice ? { notice: keybindings.notice } : {}),
      };
    };
    // The shared editor starts on Local on every open. Remote options come only
    // from the coordinator's current owner-run policy descriptions. No selected
    // session row participates; the owner re-proves policy for both operations.
    const reviewSettingsAgentDir = activeSessionSetup.nativeAgentDir;
    const reviewSettingsPiExecutable = pi.file;
    const reviewSettings: SidebarReviewSettingsHost | undefined =
      typeof reviewSettingsAgentDir === "string" && reviewSettingsAgentDir !== ""
        ? {
          open: (ui, signal) => {
            if (shutdownRequested || signal?.aborted) return Promise.resolve();
            const localInput: LocalReviewSettingsInput = {
              env: snapshot.env,
              agentDir: reviewSettingsAgentDir,
              piExecutable: reviewSettingsPiExecutable,
              args: snapshot.args,
              cwd: snapshot.startupCwd,
              ui,
            };
            const catalog = {
              nativeReviewHooks: () => manager?.nativeReviewHooks?.(),
              loadChoices: dependencies.loadReviewSettingsChoices,
              onPrimaryEvidenceMethodSaved: handlePrimaryEvidenceMethodSaved,
            };
            // Existing injected Local-only opener is a test seam, not an owner route.
            if (dependencies.openLocalReviewSettings !== undefined) {
              return dependencies.openLocalReviewSettings(localInput);
            }
            const coordinator = peerCoordinator;
            if (signal === undefined || coordinator === undefined
              || coordinator.loadRemoteReviewSettings === undefined || coordinator.saveRemoteReviewSettings === undefined) {
              return openLocalReviewSettings(localInput, catalog);
            }
            const load = coordinator.loadRemoteReviewSettings.bind(coordinator);
            const save = coordinator.saveRemoteReviewSettings.bind(coordinator);
            const current = () => !shutdownRequested && !signal.aborted && coordinator === peerCoordinator;
            const readHosts = () => current() ? coordinator.read().hosts ?? [] : [];
            const remoteTargets = (): ReviewSettingsRemoteTarget[] => readHosts().flatMap((host) => {
              const hostRunId = host.roster.hostRunId;
              if (host.state !== "connected" || host.roster.state !== "current" || !hostRunId
                || host.reviewSettings?.supported !== true || host.reviewSettings.enabled !== true) return [];
              return [{ hostId: host.id, hostRunId, label: host.label }];
            });
            return runTargetedReviewSettings({
              ui,
              signal,
              remoteTargets,
              openLocal: ({ targetControl }) => openLocalReviewSettingsForTarget(localInput, targetControl, catalog),
              openRemote: ({ hostId, hostRunId, label }) => ({ ui: menuUi, targetControl, signal: openSignal }) => {
                const target = { hostId, hostRunId };
                const stillCurrent = () => current() && !openSignal.aborted;
                return openRemoteReviewSettings({
                  label,
                  ui: menuUi,
                  targetControl,
                  signal: openSignal,
                  load: () => load(target, { stillCurrent, signal: openSignal }),
                  save: (payload) => save({ ...target, payload }, {
                    stillCurrent, signal: openSignal, waitForReconnectMs: PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS,
                  }),
                  disconnected: () => !readHosts().some((host) => host.id === hostId && host.state === "connected"),
                });
              },
            });
          },
          // The same safe native keybindings reader the host forms use, fresh per
          // open; the manager is only scoped around each component operation.
          loadKeybindings: () => {
            const loaded = loadNativeFieldKeybindings(reviewSettingsAgentDir);
            return {
              manager: loaded.manager,
              run: <T>(operation: () => T): T => withNativeFieldKeybindings(loaded.manager, operation),
              ...(loaded.notice === undefined ? {} : { notice: loaded.notice }),
            };
          },
        }
        : undefined;
    let actionSidebar: SidebarController | undefined;
    const createdSidebar = dependencies.createSidebar({
      toggleKey: effectiveHostShortcuts.toggle,
      returnToMainKey: effectiveHostShortcuts.returnToMain,
      configuredShortcuts: configuredHostShortcuts,
      legacyToggleOverride,
      settingsAvailable: hostShortcutAgentDir !== undefined,
      hostResourcesAvailable: true,
      logging: hostShortcutAgentDir === undefined ? undefined : configuredLogging,
      loggingOverrides: logOverrides,
      // The host's own palette; never Pi's saved theme and never a child's.
      theme: configuredAppearance.theme,
      ...(appearanceNotice === undefined ? {} : { themeNotice: appearanceNotice }),
      workspaceBasePath: snapshot.startupCwd,
      createTextField,
      createSavedQueryInput: () => {
        if (!activeSessionSetup.nativeAgentDir) throw new Error("native Pi agent directory is unavailable");
        return createNativeSavedQueryInput(activeSessionSetup.nativeAgentDir);
      },
      initialVisible: true,
      // No static native choice is handed over (#493): every New form starts with
      // none and asks for a fresh observation — this host's one launch probe for
      // Local, or an owner refresh for a remote destination — so the Provider line
      // only ever offers what was found launchable for that form's Host choice.
      freshNativeTargets: true,
      cloneWorkspaceSupported: true,
      onAction: (action) => handleSidebarAction(action, actionSidebar),
      // The sidebar's read-only view of this host's ONE canonical mixed order
      // (#477): the current runtime identities of the cards it is drawing, in
      // the sequence the canonical roster holds. The sidebar stores nothing from
      // it and owns no order of its own; a committed move comes back to Main as
      // one reorder action and is revalidated here.
      getSessionOrder: currentSessionOrderView,
      ...(reviewSettings === undefined ? {} : { reviewSettings }),
      onInvalidate: () => {
        // A gesture the Sidebar no longer holds must not leave this host's
        // temporary drag claim raised (#723): the reconciliation is independent
        // of frame delivery, so a blocked or throttled writer cannot keep the
        // outer capture in drag reporting after the press was retired.
        pointer.sidebarInvalidated();
        features.sidebarInvalidated();
        scheduleRedraw();
      },
    });
    actionSidebar = createdSidebar;
    sidebar = createdSidebar;
    layout = currentHostLayout(initialCols, initialRows);
    lastNativeCols = layout.native.cols;
    lastNativeRows = layout.native.rows;

    // The native hook registrar is this host's ONE existing broker, never a
    // second listener, socket, or registry: the same local broker the Pi
    // reporters already use issues each launch's fresh native bootstrap. A
    // Pi-only broker facade carries no native hook family, and such a host keeps
    // launching native rows with the honest unknown provider fields it had before
    // this slice - it never gets a half-armed observation path.
    const nativeHookRegistrar = nativeHookRegistrarOf(broker);
    // The observer factory is this host's own: with the owned route on, a Codex run
    // still starts as the exact legacy hook source and only upgrades when the
    // manager hands THAT run its own owned-backend capability. Managed Claude
    // enables the separate statusLine title channel, not transcript titles.
    const nativeStatusObserverFactory = createNativeStatusObserverFactory({
      ownedCodexBackend: OWNED_NATIVE_CODEX_BACKEND,
      claudeStatusLine: true,
      onCountsWithdrawn: (rowId, withdrawal) => diagnosticsLog?.appendDiagnostic(rowId, nativeCountWithdrawalRecord(withdrawal)),
    });
    // The owned backend provider is the composite: the production owned launcher
    // (this host's one exact owned-process authority) fronted by the private TUI
    // relay, so the manager's existing owned-plan path keeps its exact contract.
    const ownedCodexBackendFactory = nativeCliLaunch === undefined || !OWNED_NATIVE_CODEX_BACKEND
      ? undefined
      : createRelayedOwnedCodexBackendFactory({ backend: createOwnedCodexBackendLauncher() });
    // #682: the native managed Start/Inspect lane rides the same native hosting,
    // the same broker, and the same observation pair a lane call is proved by. It
    // is armed only for the agent directory this host exclusively owns (its
    // session-host state root holds the stable server name and each owner's
    // associations) and only when the saved worker settings are supported;
    // otherwise no lane exists and every launch stays exactly as before. Its
    // facts are this host's own: the startup env snapshot and canonical native
    // agent directory the local settings editor reads, and the resolved Pi
    // executable, admitted version, and the exact arguments forwarded to Pi.
    const managedLaneAgentDir = sessionSetup.nativeAgentDir;
    // #682: canonical completion delivery through each managed Claude run's own
    // inbox exists only where an inbox endpoint can be proved: the Linux
    // namespace rule, or on macOS the ACL-aware Darwin proof (with the Darwin
    // version probe), or on Windows only through the ordinary managed launch's
    // seed-bound protected route (the exact-image version receipt, the route's
    // authenticated root hook, and the exact daemon pipe that hook announces,
    // written once by the direct Node sender). A Windows row without that route
    // gets no inbox sender. The manager's opt-in below follows the armed lane,
    // so no other host changes.
    const managedWindowsClaudeCallback = dependencies.platform === WINDOWS_CLAUDE_CALLBACK_PLATFORM;
    const managedClaudeInbox = CLAUDE_INBOX_PROVABLE_PLATFORMS.includes(dependencies.platform)
      || managedWindowsClaudeCallback;
    // #682: canonical completion delivery into each managed owned Codex run's own
    // root thread exists only beside the owned backend factory, and only where a
    // run can prove its exact backend's version: by the bounded `--version` probe
    // receipt (Linux), or on macOS and Windows - where no bounded runner exists -
    // by the owned backend's own verified handshake proof for the run's current relay
    // generation and bound root thread. Every other platform, and a host without
    // the owned factory, keeps every Codex launch unchanged.
    const managedCodexCallbackHandshake = ownedCodexBackendFactory !== undefined
      && CODEX_CALLBACK_HANDSHAKE_PLATFORMS.includes(dependencies.platform);
    const managedCodexCallback = ownedCodexBackendFactory !== undefined
      && (CODEX_CALLBACK_SUPPORTED_PLATFORMS.includes(dependencies.platform) || managedCodexCallbackHandshake);
    // #682: the managed owners' model scope is the offline settings catalog of
    // this host's own Pi facts (its resolved executable at the admitted
    // version, canonical native agent directory, and forwarded arguments): no
    // Pi process and no authenticated availability claim. Only a host that
    // can arm the lane reads it; a failed catalog leaves no scope.
    let managedLaneScopedModels: string[] | undefined;
    if (nativeCliLaunch !== undefined && nativeHookRegistrar !== undefined && hostState !== undefined
      && typeof managedLaneAgentDir === "string" && managedLaneAgentDir !== "" && !shutdownRequested
      && NATIVE_MANAGED_HOST_LANE_SUPPORTED_PLATFORMS.includes(dependencies.platform)) {
      const scopePi = { file: pi.file, version: pi.version };
      try {
        const catalog = await loadReviewSettingsChoices(
          { piExecutable: scopePi.file, agentDir: managedLaneAgentDir, args: snapshot.args },
          { loadSdk: (file) => loadValidatedPiSdkModule(file, scopePi.version) },
        );
        managedLaneScopedModels = catalog.scoped.map((choice) => choice.model);
      } catch {
        managedLaneScopedModels = undefined;
      }
    }
    // Shutdown may have begun while the catalog loaded: the condition below
    // re-reads it, so a stopping host arms no lane.
    if (nativeCliLaunch !== undefined && nativeHookRegistrar !== undefined && hostState !== undefined
      && typeof managedLaneAgentDir === "string" && managedLaneAgentDir !== "" && !shutdownRequested) {
      let resolvedHomeDir: string | undefined;
      try {
        resolvedHomeDir = configResolutionForEnv(snapshot.env).homeDir;
      } catch {
        resolvedHomeDir = undefined;
      }
      try {
        const armed = (dependencies.createNativeManagedHostLane ?? createNativeManagedHostLane)({
          platform: dependencies.platform,
          broker,
          ownedAgentDir: hostState.agentDir,
          // The durable owner key is this host's roster slot, never the
          // per-launch row id: a restart resumes a conversation into its slot
          // under a fresh row id. Only a row the roster currently binds counts.
          resolveSlotId: (rowId) => {
            const slotId = rowSlots.get(rowId);
            return slotId !== undefined && roster.getLocal(slotId)?.rowId === rowId ? slotId : undefined;
          },
          onRestoreNotice: (backend, slotId, message) => {
            if (shutdownRequested) return;
            const report = `${backend === "claude" ? "Claude Code" : "Codex"} row ${printableRosterRow(slotId)}: ${message}`;
            if (sidebar) {
              sidebar.showError(report);
              scheduleRedraw();
            } else safeReport(dependencies, report);
          },
          // #822: a lost callback sender is logged to the private diagnostics log
          // and, when it affects a promised channel, shown on the sidebar. The
          // model's notice rides the lane's own tool results.
          onCallbackDelivery: ({ backend, rowId, report }) => {
            try {
              diagnosticsLog?.appendDiagnostic(rowId, nativeCallbackDiagnosticRecord(backend, report));
            } catch {
              // Diagnostics are best effort.
            }
            // The human sees the episode on the row's own session card (and on
            // every viewer that negotiated it); counts are the episode's own.
            // Uncertain sends and stale-run events change nothing on the card.
            const state = nativeCallbackDeliveryStateOf(report);
            if (state === null || shutdownRequested) return;
            try {
              const current = manager as (OwningHostManager & Partial<Pick<InstanceManager, "setNativeCallbackDelivery">>) | undefined;
              if (typeof current?.setNativeCallbackDelivery === "function") current.setNativeCallbackDelivery(rowId, state);
            } catch {
              // A display fact never escapes into the lane.
            }
          },
          settings: {
            env: snapshot.env,
            agentDir: managedLaneAgentDir,
            ...(resolvedHomeDir === undefined ? {} : { resolvedHomeDir }),
          },
          pi: { executable: pi.file, version: pi.version, launchArgs: snapshot.args },
          ...(managedLaneScopedModels === undefined ? {} : { scopedModels: managedLaneScopedModels }),
          // SessionHosts/SessionSpawn on the same lane. Each proved call resolves
          // through THIS host's manager's own scope with the original lane
          // context it issued; before the manager exists, or for any context it
          // did not issue, there is no scope and neither tool exists. The early
          // metadata uses the same declarations the manager receives below and
          // its title-space snapshot at startup; it grants nothing.
          sessionTools: {
            resolveScope: (context) => {
              const current = manager as (OwningHostManager & Partial<Pick<InstanceManager, "nativeSessionToolScope">>) | undefined;
              return typeof current?.nativeSessionToolScope === "function" ? current.nativeSessionToolScope(context) : undefined;
            },
            startup: {
              titleColumns: sidebarTitleColumnsSnapshot(),
              // The manager receives inspectSessionHosts beside routeSpawnRequest below.
              inspection: true,
              messaging: true,
              createWorkspace: ROUTED_SPAWN_CREATE_WORKSPACE,
              cloneWorkspace: ROUTED_SPAWN_CREATE_WORKSPACE,
            },
          },
          // Canonical completion events of a managed Claude run go to THAT run's
          // own inbox sender, read from this host's manager by the trusted
          // runtime row id at each event; before the manager exists, or for a
          // row without a current sender, nothing is sent.
          ...(managedClaudeInbox ? {
            claudeInbox: {
              senderFor: (rowId: string, conversationId: string) => {
                const current = manager as (OwningHostManager & Partial<Pick<InstanceManager,
                  "nativeManagedClaudeInboxSender" | "nativeClaudeInboxSender">>) | undefined;
                return typeof current?.nativeManagedClaudeInboxSender === "function"
                  ? current.nativeManagedClaudeInboxSender(rowId, conversationId)
                  : current?.nativeClaudeInboxSender?.(rowId);
              },
              waitForSender: async (rowId: string, conversationId: string, signal: AbortSignal) => {
                const current = manager as (OwningHostManager & Partial<Pick<InstanceManager, "waitForManagedClaudeInboxSender">>) | undefined;
                await current?.waitForManagedClaudeInboxSender?.(rowId, conversationId, signal);
              },
              // #822: a diagnostic label for a missing sender; never a fence.
              lossFor: (rowId: string) => {
                const current = manager as (OwningHostManager & Partial<Pick<InstanceManager, "nativeClaudeInboxSenderLoss">>) | undefined;
                return typeof current?.nativeClaudeInboxSenderLoss === "function" ? current.nativeClaudeInboxSenderLoss(rowId) : undefined;
              },
            },
          } : {}),
          // Canonical completion events of a managed owned Codex run go to THAT
          // run's own verified callback sender (its exact owned backend and root
          // thread), read from this host's manager by the trusted runtime row id
          // at each event; otherwise nothing is sent.
          ...(managedCodexCallback ? {
            codexCallback: {
              senderFor: (rowId: string) => {
                const current = manager as (OwningHostManager & Partial<Pick<InstanceManager, "nativeCodexCallbackSender">>) | undefined;
                return typeof current?.nativeCodexCallbackSender === "function" ? current.nativeCodexCallbackSender(rowId) : undefined;
              },
              waitForSender: async (rowId: string, conversationId: string, signal: AbortSignal) => {
                const current = manager as (OwningHostManager & Partial<Pick<InstanceManager, "waitForManagedCodexCallbackSender">>) | undefined;
                await current?.waitForManagedCodexCallbackSender?.(rowId, conversationId, signal);
              },
              // #822: a diagnostic label for a missing sender; never a fence.
              lossFor: (rowId: string) => {
                const current = manager as (OwningHostManager & Partial<Pick<InstanceManager, "nativeCodexCallbackSenderLoss">>) | undefined;
                return typeof current?.nativeCodexCallbackSenderLoss === "function" ? current.nativeCodexCallbackSenderLoss(rowId) : undefined;
              },
            },
          } : {}),
        });
        nativeManagedLane = armed.status === "armed" ? armed.host : undefined;
      } catch {
        nativeManagedLane = undefined;
      }
    }

    // #736: the owner of each hosted row's AUTOMATIC review lane. It is armed in
    // one condition and nowhere else: exactly where the native hook registrar and
    // observer pair is armed (the review family rides that SAME one broker, and a
    // broker facade that does not carry `registerNativeReviewSource` can only ever
    // answer "no lane"), and only on a host that owns its agent directory. What
    // this host supplies is the persisted-settings source its children's own
    // settings file resolves through, and its ONE already-resolved Pi executable
    // — the same admitted `pi.file` fact the managed lanes get, never a second
    // resolution. The owner then decides per row, from a FRESH read of the saved
    // Review settings at that row's arm, so a row whose backend switch (or the
    // master switch) is Off keeps the launch it had before this feature existed.
    if (nativeHookRegistrar !== undefined && hostState !== undefined
      && typeof sessionSetup.nativeAgentDir === "string" && sessionSetup.nativeAgentDir !== "") {
      const reviewCapable: Partial<NativeReviewStatusBroker> = nativeHookRegistrar;
      if (typeof reviewCapable.registerNativeReviewSource === "function") {
        let reviewSettingsHomeDir: string | undefined;
        try {
          reviewSettingsHomeDir = configResolutionForEnv(snapshot.env).homeDir;
        } catch {
          reviewSettingsHomeDir = undefined;
        }
        // The same offline settings catalog the sidebar's reviewer picker and the
        // managed lanes read: no Pi process, no authenticated availability claim.
        // Its Pi-scoped models gate `pi` reviewers exactly as a Pi session's do;
        // an unreadable catalog is an empty scope (no Pi reviewer resolves).
        let nativeReviewScopedModels: string[] = [];
        const reviewScopePi = { file: pi.file, version: pi.version };
        try {
          const catalog = await loadReviewSettingsChoices(
            { piExecutable: reviewScopePi.file, agentDir: sessionSetup.nativeAgentDir, args: snapshot.args },
            { loadSdk: (file) => loadValidatedPiSdkModule(file, reviewScopePi.version) },
          );
          nativeReviewScopedModels = catalog.scoped.map((choice) => choice.model);
        } catch {
          nativeReviewScopedModels = [];
        }
        nativeReviewLane = createNativeReviewLaneOwner({
          settings: {
            env: snapshot.env,
            agentDir: sessionSetup.nativeAgentDir,
            ...(reviewSettingsHomeDir === undefined ? {} : { resolvedHomeDir: reviewSettingsHomeDir }),
          },
          admittedPiCommand: pi.file,
          scopedModels: nativeReviewScopedModels,
        });
      }
    }

    manager = hostService.openManager({
      packageRoot,
      piExecutable: pi.file,
      statusRegistrar: statusRegistrar(broker),
      applicationStatus,
      nativeSetup: sessionSetup.nativeSetup,
      profileRegistry: sessionSetup.profileRegistry,
      args: snapshot.args,
      env: snapshot.env,
      cols: layout.native.cols,
      rows: layout.native.rows,
      getSupportedKeyboardFlags: () => terminal?.kittyProtocolActive ? observedFlags & 7 : 0,
      onChange: (id) => noteManagerChanged(id),
      // A managed Windows Claude launch uses the same durable roster slot as POSIX.
      // Its launcher carries the route in hook arguments rather than the environment.
      ...(hostState === undefined || !managedClaudeInbox ? {} : {
        claudeAttachSlot: (rowId: string) => {
          const slot = rowSlots.get(rowId);
          return slot !== undefined && roster.getLocal(slot)?.rowId === rowId ? slot : undefined;
        },
      }),
      onTerminalDiagnostic: (id, event) => handleTerminalDiagnostic(id, event),
      onNativeClipboard: routeNativeClipboard,
      onNativeCliClipboard: routeNativeCliClipboard,
      // Authenticated background child requests are admitted by the owning-host
      // service. This path never completes a sidebar form and never activates
      // the created row; manager onChange only refreshes the roster.
      onSpawnRequest: (parentInstanceId, request) => hostService.spawnRequestedChild(parentInstanceId, request),
      // Routed requests (`host`/`kind`) go to the one routed handler; installing it
      // is what makes each child's bootstrap advertise routed SessionSpawn.
      onRoutedSpawnRequest: routeSpawnRequest,
      // That routed handler honors SessionSpawn `createWorkspace` on every route it
      // serves (own host and paired hosts that negotiated support), so each child's
      // bootstrap may advertise it. Creation happens only on the destination owner.
      routedSpawnCreateWorkspace: ROUTED_SPAWN_CREATE_WORKSPACE,
      routedSpawnCloneWorkspace: ROUTED_SPAWN_CREATE_WORKSPACE,
      // On its own-host route that handler passes the caller's parent proof into
      // the one local create, which re-reads it as its last admission, after any
      // probe and with no yield before the row exists; this declaration is what
      // lets a native MCP lane use own-host SessionSpawn and own-host kinds (#682).
      routedSpawnOwnHostParentProof: true,
      // Read-only SessionHosts discovery for the same children. Installed beside
      // the routed handler, it is what makes each child's bootstrap advertise the
      // SessionHosts tool; the parent proof is the manager's own registration fact.
      onSessionHostsRequest: inspectSessionHosts,
      sessionMessaging: (id, current) => messaging.client(id, current),
      getSidebarTitleColumns: sidebarTitleColumnsSnapshot,
      // The host-injected native interactive launcher (issue #277). A row whose
      // backend is Claude or Codex launches through it with the provider's own
      // native approvals, and never through the Pi descriptor, registration, or
      // bootstrap path. Absent hosting leaves the manager exactly as
      // before: a native creation is refused before any row exists.
      ...(nativeCliLaunch === undefined ? {} : { nativeCliLaunch }),
      // Native hooks share the existing broker's listener, never Pi reporter
      // authority: the exact broker object this host already registered its Pi
      // rows on issues each launch's fresh bootstrap, and the concrete factory
      // supplies that run's only observer. The pair is issued together, only for
      // a host that offers native provider sessions, and only when that broker
      // actually carries the native hook family.
      ...(nativeCliLaunch === undefined || nativeHookRegistrar === undefined ? {} : {
        nativeHookRegistrar,
        nativeStatusObserverFactory,
        // The optional automatic review lane (#736) requires exactly this pair, and
        // is only ever passed when this host's broker carries the review family and
        // this host owns its agent directory. Absent, every launch — Claude and
        // Codex alike — is the launch it was, with no review hook and no broker
        // review source.
        ...(nativeReviewLane === undefined ? {} : { nativeReviewLane }),
        // The optional native MCP lane (#682) requires exactly this pair.
        ...(nativeManagedLane === undefined ? {} : { nativeMcpLane: {
          ...nativeManagedLane.lane,
          codexContinuity: true as const,
          ...(managedClaudeInbox ? { claudeContinuity: true as const } : {}),
        } }),
        // Each Claude run of the armed lane proves its own inbox sender (#682),
        // scoped to runs whose own managed MCP lane registered and was prepared
        // (no probe and no inbox otherwise); no lane or an unsupported platform
        // keeps every launch unchanged.
        ...(nativeManagedLane === undefined || !managedClaudeInbox
          ? {}
          : { nativeClaudeInbox: true, nativeClaudeInboxRequiresMcpLane: true }),
        // On Windows (#911/#912) that same lane-scoped opt-in is served only by
        // the managed route's announced daemon pipe; every other Windows row
        // keeps the ordinary direct spawn and non-callback tools.
      }),
      // The optional owned-Codex backend factory (issue #277 owning-manager slice).
      // It is consulted ONLY for a launch whose provider attached an owned plan, so a
      // host whose provider composes an ordinary descriptor — and a host with no
      // native hosting at all — is unaffected by its presence or absence.
      ...(ownedCodexBackendFactory === undefined ? {} : { ownedCodexBackendFactory }),
      // Each owned Codex run of the armed lane proves its own callback sender
      // (#682): a version receipt of its exact backend executable beside its own
      // kept managed MCP lane. No lane, no owned factory, or an unsupported
      // platform keeps every launch unchanged.
      ...(nativeManagedLane === undefined || !managedCodexCallback ? {} : { nativeCodexCallback: true }),
      // On macOS and Windows only (#682), a run whose receipt the launcher declined solely
      // for the platform (every other eligibility check passed) may instead be
      // proved by its owned backend's own handshake version for the current relay
      // generation and bound root thread. Until that proof holds, the run has no
      // sender and admits no Watch call; only its unbound pre-proof catalog may
      // already list Watch from the same backend's supported handshake version for
      // the current relay generation, as may a proved listing bound to the candidate
      // thread before its root binds. The Linux probe path never takes this opt-in.
      ...(nativeManagedLane === undefined || !managedCodexCallback || !managedCodexCallbackHandshake
        ? {}
        : { nativeCodexCallbackHandshakeVersion: true }),
    });
    writer = createFrameWriter();

    passiveInputListener = (data): void => {
      if (!externalEditorActive) observer?.feed(data);
    };
    dependencies.stdin.on("data", passiveInputListener);
    observerListenerAttached = true;
    if (shutdownRequested) {
      startupComplete = true;
      beginShutdown();
      return await runFinished;
    }

    writer.start();
    if (shutdownRequested) {
      startupComplete = true;
      beginShutdown();
      return await runFinished;
    }
    terminalStartAttempted = true;
    terminal.start(handleTerminalInput, handleTerminalResize);
    terminalStarted = true;
    if (loggingWarning) sidebar.openLoggingSettings(loggingWarning, shortcutWarning);
    else if (shortcutWarning) sidebar.openShortcutSettings(shortcutWarning);
    syncRosterAndSchedule();
    reconcileLayout(false);
    startupComplete = true;
    if (!shutdownRequested) startPeerNetworking();
    if (shutdownRequested) beginShutdown();
    else {
      await observer.wait();
      observedFlags = observer.flags & 7;
      // Restore the globally persisted roster before any deliberate user action
      // is admitted: restored rows keep their remembered order and the
      // remembered active entry is applied only while no later deliberate
      // activation exists.
      if (!shutdownRequested) await restorePersistedRoster();
      negotiationReady = true;
      if (!shutdownRequested) {
        for (const action of deferredCreates.values()) launchCreate(action);
        deferredCreates.clear();
        for (const [requestId, pending] of deferredSavedOpens) {
          launchSavedOpen(requestId, pending.file, pending.sessionId);
        }
        deferredSavedOpens.clear();
        for (const deferred of deferredRowResumes.values()) {
          void launchRowResume(deferred.requestId, deferred.id, deferred.retryNative === true);
        }
        deferredRowResumes.clear();
        pointer.syncCapture();
        scheduleRedraw();
      }
    }
  } catch (error) {
    if (error instanceof HostShortcutStartupFailure) {
      shortcutStartupDiagnosticReported = true;
      safeReport(dependencies, error.message);
    }
    runtimeFailure = true;
    shutdownRequested = true;
    startupComplete = true;
    beginShutdown();
  }

  if (shutdownRequested && !shutdownPromise) beginShutdown();
  return runFinished;
}

/** Internal-only injection seam for focused controller tests; not an option on the public API or CLI. */
export const __test = Object.freeze({
  /** Production broker-to-manager adapter, exposed only for wiring regressions. */
  statusRegistrar,
  /** Exact production deletion-ownership snapshot wrapper, for wiring regressions. */
  savedDeletionOwnedSessions,
  /** Exact production deletion preflight, including owned binding data. */
  validateOwnedSavedSessionDeletion,
  /** Exact production manager-view to sidebar-item mapping, for wiring regressions. */
  toSidebarItem,
  /** Pure readiness decision exposed for source regressions (no runtime effect). */
  rowResumeReadiness: (
    view: NativeInstanceView | undefined,
    expectedSessionId: string | undefined,
  ): "ready" | "pending" | "failed" => rowResumeReadiness(view, expectedSessionId),
  runWithDependencies(options: SessionHostOptions, overrides: Partial<MainDependencies>): Promise<number> {
    let snapshot: HostSnapshot;
    try {
      snapshot = snapshotOptions(options);
    } catch {
      return Promise.resolve(1);
    }
    return runSessionHostController(snapshot, { ...productionDependencies(), checkHostStorage: () => "ready", ...overrides });
  },
});
