import { Buffer } from "node:buffer";
import { prepareWorkspaceClone } from "./workspace-clone";
import { cloneFailureNotice, parseWorkspaceCreation, type CloneFailureReason, type WorkspaceCreation, type WorkspaceClone } from "./workspace-creation";
import { NATIVE_CALLBACK_USER_INTERRUPTED, readNativeCallbackDelivery, type NativeCallbackDeliveryState } from "./native-callback-delivery-state";
import { spawnSync as nodeSpawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { lstat as lstatAsync, realpath as realpathAsync } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { IPty } from "@lydell/node-pty";
import {
	proveClaudeTranscriptWindowsIdentity,
	readClaudeConversationContinuation,
	type WindowsClaudeTranscriptIdentity,
} from "./native-claude-continuation";
import { logApplicationEvent, type ApplicationEvent } from "./application-events";
import { observeClaudeAttachmentStatus, type ClaudeAttachmentForegroundStatus } from "./native-claude-attachment-status";
import type { NativeClaudeAttachWindowsDaemonInbox } from "./native-claude-attach-routing-store";

import { NativeAgentRegistry, PreparedProfile, ProfilePreparer, isWorkspaceDirectoryMissing, resolveWorkspaceDirectory } from "./profiles";
import {
  NODE_OPTIONS_RESTORE_ENV,
  SESSION_HOST_BOOTSTRAP_ENV,
  NativeLaunchDescriptor,
  composeFreshSessionSpawnArgs,
  prepareNativeLaunch,
} from "./launch";
import {
  MAX_NATIVE_CLI_ARGS,
  PI_SESSION_NAME_UNAVAILABLE_LABEL,
  PI_SESSION_STARTING_LABEL,
  isNativeCliBackend,
  isNativeCliTargetId,
  resolveSessionBackend,
  sessionBackendDisplayLabel,
  type NativeCliBackend,
  type SessionBackend,
} from "./session-backend";
import { createTerminalGraphicsBudget, type TerminalGraphicsBudget } from "./kitty-graphics";
import { TerminalSurface, type TerminalInputModes } from "./terminal-surface";
import type { TerminalDiagnosticEvent } from "./terminal-diagnostics";
import { isNativeCliCopyEncoded, type NativeClipboardEvent } from "./native-clipboard";
import {
	isNativeCategoryUnsupported,
	mergeNativeStatusSupport,
	nativeStatusAccepted,
	nativeStatusRejected,
	readNativeStatusObservation,
	readNativeStatusSupport,
	type NativeStatusObservation,
	type NativeStatusSubmitResult,
	type NativeStatusSupportMap,
} from "./native-status";
import {
	mintNativeViewerScopeToken,
	mintNativeViewerStartupScopeToken,
	mintNativeViewerNativeCliScopeToken,
	verifyNativeViewerScopeToken,
	verifyNativeViewerStartupScopeToken,
	verifyNativeViewerNativeCliScopeToken,
	NATIVE_INPUT_VIEWER_MAX_PAYLOAD_BYTES,
	type NativeViewerScopeFacts,
	type NativeViewerStartupScopeFacts,
	type NativeViewerNativeCliScopeFacts,
} from "./native-input-origin";
import {
	hasCompleteSessionIdle,
	MAX_SESSION_SPAWN_TITLE_BYTES,
	isValidNativeSessionId,
	isValidNativeSessionFile,
	isValidRenameName,
	parseSessionHostsSnapshot,
	parseSessionSpawnOutcome,
	type SessionHostNativeSession,
	type SessionHostsInspection,
	type SessionHostsSnapshot,
	type SessionSpawnInput,
	type SessionSpawnOutcome,
} from "./protocol";
import {
	admitSavedSession,
	isSavedSessionAdmission,
	isSavedSessionCatalog,
	validateSavedSessionDeletion,
	type OwnedLiveSession,
	type SavedSessionAdmission,
	type SavedSessionAdmissionResult,
	type SavedSessionCatalog,
	type SavedSessionDeletionRefusalReason,
	type SavedSessionRefusalReason,
	type SavedSessionRow,
} from "./saved-sessions";
import { deleteSavedSessionFile, type SavedSessionDeletionResult } from "./saved-deletion";
import {
	captureOwnedConptyReader,
	ownedConptyReaderRecord,
	type OwnedConptyReaderSettlement,
} from "./windows-conpty-reader";
import type {
	NativeHookRegistration,
	NativeHookSourceHandlers,
	NativeMcpRegistration,
	SessionHostsRequestContext,
	StatusActivityRefreshResult,
	StatusRenameRequest,
	StatusRenameResult,
	StatusShutdownResult,
} from "./broker";
import type {
	NativeHookArtifactLease,
	NativeHookLaunchOutcome,
} from "./native-hook-launch-prep";
import { NATIVE_HOOK_TIMEOUT_SECONDS } from "./native-hook-launch-prep";
import { nativeHookMonotonicMs } from "./native-hook-protocol";
import type {
	ClaudeStatusLineObservation,
	NativeHookBootstrap,
	NativeHookEvent,
	NativeHookFailure,
} from "./native-hook-protocol";
import type {
	NativeReviewRegistration,
	NativeReviewSourceHandlers,
} from "./broker";
import type {
	NativeReviewBootstrap,
	NativeReviewRequest,
	NativeReviewToolObservation,
	NativeReviewVerdict,
} from "./native-review-hook-protocol";
import { parseNativeReviewBootstrap, restrictClaudeReviewManagedEvidence } from "./native-review-hook-protocol";
import type { NativeReviewCaptureScope } from "./native-review-coordinator";
import type { ParentReviewHost } from "../execution/parent-checkpoint-ledger";
import { attachParentReview } from "./native-parent-review";
import { ManagedReviewContinuations } from "./native-review-continuations";
import type {
	NativeReviewHookArtifactLease,
	NativeReviewHookLaunchOutcome,
} from "./native-review-hook-launch-prep";
import { createSessionHostStateDirectoryAsync, ensureHostStateDir, sessionHostStateDir } from "./roster-store";
import {
	NATIVE_CLI_DEFAULT_TARGET_IDS,
	NATIVE_CODEX_OWNED_PROFILE_UNSUPPORTED_CODE,
	NativeClaudeDaemonRestoreError,
	fenceUnsupportedWindowsMarkedDescriptor,
	type NativeCliNativeMcpOption,
	type NativeCodexOwnedLaunchPlan,
	type NativeCodexOwnedTuiConnection,
} from "./native-cli-launch";
import type { RelayedOwnedCodexBackendLaunchRequest } from "./native-codex-owned-composite";
import {
	isValidNativeMcpServerName,
	type NativeMcpArtifactLease,
	type NativeMcpLaunchOutcome,
} from "./native-mcp-launch-prep";
import { encodeNativeMcpServerFrame, parseNativeMcpBootstrap } from "./native-mcp-protocol";
import {
	CLAUDE_INBOX_SUPPORTED_PLATFORMS,
	claudeInboxEndpointRule,
	createClaudeDarwinInboxSendCapability,
	createClaudeInboxSendCapability,
	createClaudeWindowsBorrowedInboxSendCapability,
	isClaudeInboxSupportedCliVersion,
	proveClaudeInboxDarwinEndpoint,
	sendClaudeInboxMessage,
	type ClaudeInboxEndpointIdentity,
	type ClaudeInboxSendCapability,
} from "./native-claude-inbox-delivery";
import {
	CLAUDE_INBOX_SOCKET_ENV, CLAUDE_INBOX_TOKEN_ENV, readClaudeInboxAnnouncement, selectClaudeInboxAnnouncement,
	type ClaudeInboxAnnouncementCandidate,
} from "./native-claude-inbox-announcement";
import {
	readWindowsClaudeDaemonInboxAnnouncement,
	selectWindowsClaudeDaemonInboxAnnouncement,
	type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "./native-windows-claude-daemon-inbox-announcement";
import { createWindowsClaudeDaemonInboxPipeSend } from "./native-windows-claude-daemon-inbox-pipe-send";
import type { NativeClaudeInboxCompatibilityOutcome } from "./native-claude-version-probe";
import { isStableCliVersionAtLeast } from "./native-cli-version-floor";
import type { NativeSessionToolScope } from "./native-session-tool-delegate";
import {
	createNativeSessionPeerTarget,
	readNativePeerModel,
	METADATA_ONLY_SESSION_PEER_CLIENT,
	SESSION_PEER_MCP_TOOL_NAMES,
	type NativeSessionPeerHumanInput,
	type NativeSessionPeerSender,
} from "./native-session-peer";
import {
	isSessionPeerEnvelope,
	isSessionPeerResult,
	type SessionPeerClient,
	type SessionPeerEnvelope,
	type SessionPeerResult,
	type SessionPeerTarget,
} from "./session-peer";
import type { SessionHostSpawnCapability } from "./spawn-capability";
import { parseSessionSpawnInput } from "./spawn-tool";
import {
	DEFAULT_NATIVE_MCP_STDIO_LIMITS,
	NATIVE_MCP_MAX_REQUEST_ID_BYTES,
	NATIVE_MCP_MAX_TOOL_NAME_LENGTH,
	isValidNativeMcpThreadId,
	isValidNativeMcpToolUseId,
	type NativeMcpCallToolResult,
	type NativeMcpToolDescriptor,
	type NativeMcpToolEndpoint,
} from "./native-mcp-stdio";
import { isNativeConversationId } from "./native-conversation";
import { projectNativeProviderTitleLabel } from "./native-provider-title";
import { prepareNativeInitialPrompt, type NativeInitialPromptLease } from "./native-initial-prompt";
import type {
	OwnedCodexBackendLaunchIdentity,
	OwnedCodexBackendLease,
	OwnedCodexBackendReady,
	OwnedCodexBackendStatus,
} from "./native-codex-backend";
import type { NativeCodexTuiRootCallbackFactsReader, NativeCodexTuiRootFactsSource } from "./native-codex-tui-root-facts";
import type { NativeCodexRootToolEvidenceSink } from "./native-codex-root-item-evidence";
import { deliverNativeCodexManagedCallback, type NativeCodexManagedDeliveryResult } from "./native-codex-managed-delivery";
import { claudeInboxSessionPeerResult, codexCallbackSessionPeerResult } from "./session-peer-handoff";
import { renameNativeCodexThread } from "./native-codex-name-transport";
import type { NativeCodexNameEdit, NativeCodexNameEditResult } from "./native-codex-name-edit";
import { NATIVE_CODEX_RPC_DEFAULT_REQUEST_TIMEOUT_MS } from "./native-codex-rpc";
import type { NativeCodexLiveNameProof } from "./native-codex-rpc-status";
import {
	isCodexCallbackPlatformDeclined,
	isCodexCallbackSupportedCliVersion,
	readCodexBackendDiscoveryVersion,
	readCodexBackendHandshakeVersion,
	readCodexCallbackCompatibilityVersion,
} from "./native-codex-version-probe";
import type { StagedSessionHostPayload } from "./payload";
import {
	SESSION_HOST_STARTUP_REQUEST_ENV,
	SESSION_HOST_TITLE_COLUMNS_ENV,
	stageSessionHostStartupRequest,
} from "./startup-request";

/**
 * Independent owned-PTY process lifecycle for the optional per-instance
 * custom terminal host (#323 alpha, POSIX and source-level Windows ConPTY path).
 *
 * `InstanceManager` owns the full native lifecycle of one or more independent
 * native Pi session-host processes. By default every row uses one shared
 * native Pi agent directory; only explicit legacy test mode uses private
 * profiles. Each row owns, exclusively:
 *
 * - one explicitly selected workspace (canonical cwd of the child);
 * - one prepared native launch descriptor (`prepareNativeLaunch`) applied
 *   verbatim: file/argv/env/cwd are never rewritten by the manager;
 * - one status registration created BEFORE the child is spawned, whose
 *   JSON bootstrap ({@linkcode SESSION_HOST_BOOTSTRAP_ENV}) is injected only
 *   into a fresh clone of the descriptor env at the actual PTY spawn —
 *   never during setup work and never into the caller's
 *   environment, which is never mutated;
 * - one `InstancePty` (real @lydell/node-pty 1.2.0-beta.15, lazy-loaded only
 *   when the default factory actually spawns; never imported eagerly so a
 *   standalone embed can never load the native addon accidentally);
 * - one `TerminalSurface` parsing that PTY's raw output into sanitized
 *   frames, with the surface's query replies written back ONLY to that
 *   same instance's PTY (no raw child bytes ever escape to a real tty) and
 *   with the surface's queued-bytes/count backpressure pausing and resuming
 *   that same PTY;
 * - one bounded, copied, immutable view row (later SidebarItem shape).
 *
 * Safety semantics (fail closed):
 *
 * - Input is written only to the explicitly addressed instance id whose
 *   child is still known alive. There is no implicit selected-instance
 *   fallback and no input translation, no sidebar focus logic, and no
 *   frontend concerns in this module. Stale callbacks (exit/data/status
 *   events from older, released, or disposed records and registrations) are
 *   guarded per instance and can never affect another row.
 * - Every byte this host writes to a child PTY goes through ONE private
 *   per-record seam used by exactly its two existing sources (local user input
 *   and the surface's terminal query replies). Every hosted row — a Pi row and a
 *   hosted provider CLI row alike — receives those bytes RAW, exactly as
 *   standalone Pi does: nothing is encoded, wrapped, or preceded by any host-side
 *   framing, and there is no child-side fence or readiness state to wait for.
 *   Viewer input travels only through the
 *   strict same-manager viewer seam and stays refused by default: an opaque origin
 *   is a classification, never a grant, and every viewer write is fenced on the
 *   manager's own current row, registration, native tuple, geometry, revision, and
 *   input-mode facts. A viewer copy is returned only to that viewer's own bound
 *   sink, never to the owner's local clipboard route.
 * - Exit and disconnect are truthful: the lifecycle badge is the actual
 *   owned child state, the exit code comes only from the owned exit event,
 *   and `busy`/`pendingInput`/owned-work counts collapse to null on exit or
 *   reporter disconnect (never inferred, never "Idle"/zero), keeping the
 *   retained last frame (queued bytes are flushed before the surface freezes).
 * - Shutdown and dispose are bounded and owned-scoped: request graceful exit
 *   through the active authenticated public status registration when
 *   available; on POSIX, fall back to SIGTERM and escalate with SIGKILL on the
 *   same owned PTY handle only. On Windows, force through that handle's
 *   no-argument kill() API; it is never treated as graceful. There are no
 *   global process scans, arbitrary group kills, or daemon/adopted-descendant
 *   cleanup (remaining handles are reported honestly and are released only
 *   when their own exit event fires).
 *   Setup admission is released only after a known child exit or a
 *   failed spawn before any child exists; a kill that never settles never
 *   frees an admission as if it were safely gone.
 * - Resource ownership is recorded before any spawned-child callback can
 *   fire; parser/spawn/read/resize failures are contained per instance with
 *   a truthful bounded public error, never silently losing ownership and
 *   never stopping siblings.
 * - Diagnostics carry at most bounded, single-line public error text: no
 *   arguments, no config contents, no tokens, and no provider environment
 *   values; the bootstrap token is redacted even if it somehow surfaced in
 *   an upstream message.
 * - The host-captured native copy route (#466) is per row and strictly fenced:
 *   each row's surface hands this manager only a parsed, canonical-base64 OSC 52
 *   TEXT payload, and a captured event is forwarded to the host only for the exact
 *   current row whose registration, owned live process, and current native
 *   conversation tuple still match. A released registration, an exited or stopped
 *   row, a replaced row, a sibling's copy, and every encoded payload itself never
 *   reach the host callback, a log, or a frame.
 * - Per-session viewing geometry (issue 474): each row owns its canonical content
 *   geometry, and one or more registered viewers of that row decide it together as
 *   the independent minimum columns and minimum rows across the viewers that
 *   contribute dimensions. A geometry change is always addressed to exactly one
 *   row: siblings and rows nobody is viewing are never resized, a row whose viewer
 *   set becomes empty keeps its last canonical size, and a row never viewed keeps
 *   the initial-sizing rule. Viewer records hold only a viewer's own target and
 *   pane size — never a process, frame, status, or input-lease mirror — and every
 *   viewer's participation in a row ends when that row's child exits, the row is
 *   removed, or the manager is disposed. Viewer ids are never reused and each
 *   accepted change bumps that viewer's revision, so a stale asynchronous writer
 *   can neither resurrect a detached surface nor overwrite a later selection.
 *   Nothing here grants or withholds input: input remains addressed-only and every
 *   existing displayed-owner fence stays where it is.
 *
 * - Per-row backend identity (issue 277 core slice): every row belongs to one
 *   closed backend (src/session-host/session-backend.ts), and an absent backend
 *   means Pi. A native CLI row (Claude or Codex) is an ordinary provider PTY
 *   child: its launch descriptor comes only from the host-injected
 *   {@linkcode InstanceManagerOptions.nativeCliLaunch} provider, it gets NO
 *   status registration, no Pi bootstrap/preload/startup-payload/title
 *   environment, and no Pi native conversation, so every
 *   provider field stays truthfully unknown and only the owned PTY's own exit
 *   settles the row. Its workspace is validated and canonicalized here without
 *   any Pi agent-directory setup. Local input is forwarded raw, exactly as for a
 *   Pi row; the viewer input seam fences it against this manager's own live
 *   ownership of that child rather than a Pi registration. A known native CLI row
 *   owns no Pi
 *   conversation, so it contributes nothing to the saved-conversation censuses,
 *   while an unknown Pi row keeps refusing exactly as before.
 *
 * - Deliberate saved-conversation creation (issue 323) accepts a branded
 *   SavedSessionAdmission, reserves its session id/exact file synchronously
 *   before any await so concurrent deliberate opens cannot spawn duplicates,
 *   and passes the receipt verbatim to prepareNativeLaunch. The reservation
 *   is released only when creation definitively failed before a child exists
 *   or the exact owned PTY actually exited — never on an acknowledgement,
 *   unknown state, or reporter disconnect. Each row also keeps its
 *   last-observed current native conversation id privately (replaced by a
 *   newer observed binding on native /new or /resume) so duplicate fencing
 *   survives status disconnects; exited and removed rows never block
 *   reopening their saved conversation.
 * - Guarded saved-conversation Resume and Delete ({@linkcode InstanceManager.startSavedSession},
 *   {@linkcode InstanceManager.deleteSavedSession}) put the caller's final authorization
 *   immediately before this manager's OWN facts and the protected invocation: the
 *   caller's guard runs, then — with no await and no foreign callback in between —
 *   the manager's private stop/dispose latches, its private census of current
 *   bindings, exact reservations, and historical ids, and the native saved-session
 *   file/header/identity/workspace checks, then the existing native create path
 *   (Resume) or one trash/unlink stage (Delete). No public, overridable, or injected
 *   listing, ownership read, or validation callback runs after that guard. Once a
 *   protected invocation began its effect is reported truthfully (started, deleted,
 *   or unconfirmed), never as a refusal, and nothing is stopped, cancelled, or rolled
 *   back if the caller's authorization is lost afterwards.
 */

export interface StopInstanceResult {
	readonly status: "exited" | "confirmation-required" | "unavailable" | "unconfirmed";
	/** Owned force escalation was attempted on this row's PTY or its owned backend; never exit proof. */
	readonly forced: boolean;
}

/**
 * The caller's final authorization for one guarded saved-conversation mutation.
 * Only an exact `true` return authorizes; `false`, any other value, or a throw
 * refuses before anything is invoked. It may run more than once for one Delete
 * (immediately before each mutation stage), and the manager re-reads its own
 * current facts after every call, so a guard that changes files or bindings is
 * caught rather than trusted.
 */
export type SavedMutationAuthorization = () => boolean;

/**
 * Why a guarded Resume was refused. Every refusal happens strictly BEFORE the
 * native create path was invoked: no row, reservation, registration, or child
 * exists because of the call. Native reasons are the fixed admission reasons.
 */
export type GuardedSavedResumeRefusalReason =
	| SavedSessionRefusalReason
	/** The caller's final guard returned anything but `true`, or threw. */
	| "not-authorized"
	/** No manager/seam, host teardown, or this manager is stopping or disposed. */
	| "unavailable";

/**
 * Outcome of one guarded Resume. Only `refused` precedes the create invocation;
 * every other status means the native create path WAS invoked and owner work may
 * have started, so none of them may be presented as a refusal:
 *
 * - `started`: the exact created row is launch-settled and not errored/starting.
 * - `not-ready`: create resolved but its row is missing, errored, or still starting.
 * - `failed`: the create invocation threw (no claim that a child exists).
 * - `duplicate`: the create path's own synchronous duplicate fence refused it.
 * - `unknown`: the result cannot be observed (teardown, or an unreadable seam);
 *   a child may exist.
 */
export type GuardedSavedResumeResult =
	| { readonly status: "refused"; readonly reason: GuardedSavedResumeRefusalReason }
	| { readonly status: "started"; readonly id: string }
	| { readonly status: "not-ready" }
	| { readonly status: "failed" }
	| { readonly status: "duplicate" }
	| { readonly status: "unknown" };

/** Why a guarded Delete was refused; always before any trash or unlink invocation. */
export type GuardedSavedDeletionRefusalReason =
	| SavedSessionDeletionRefusalReason
	| "not-authorized"
	| "unavailable";

/**
 * Outcome of one guarded Delete.
 *
 * - `refused`: no trash and no unlink handoff was ever invoked.
 * - `deleted`: native success, reported regardless of any later authorization
 *   loss — trash status zero or a gone file (`method: "trash"`), or a returned
 *   permanent unlink fallback (`method: "unlink"`).
 * - `unconfirmed`: at least one mutation handoff MAY have run but success was not
 *   established. `trashInvoked`/`unlinkInvoked` say exactly which handoffs were
 *   invoked. `fallbackRefusal` is the pre-unlink revalidation refusal (for example
 *   a replaced file or lost authorization after trash): the fallback was then never
 *   invoked, but the trash attempt still was, so this is never a no-op claim.
 * - `unknown`: the boundary itself could not be observed (service seam only).
 */
export type GuardedSavedDeletionResult =
	| { readonly status: "refused"; readonly reason: GuardedSavedDeletionRefusalReason }
	| { readonly status: "deleted"; readonly method: "trash" | "unlink" }
	| {
		readonly status: "unconfirmed";
		readonly trashInvoked: boolean;
		readonly unlinkInvoked: boolean;
		readonly fallbackRefusal?: GuardedSavedDeletionRefusalReason;
	}
	| { readonly status: "unknown" };

/**
 * Narrow test-only replacements for the two actual deletion mutation handoffs.
 * Production always uses the native `spawnSync("trash", [file])` and `unlinkSync`.
 * They replace only the protected invocation itself; the manager's guard and
 * revalidation before each stage are never replaceable.
 */
export interface SavedDeletionMutationAdapters {
	readonly spawnSync?: typeof nodeSpawnSync;
	readonly unlink?: (path: string) => void;
}

/** Default terminal geometry for newly created instances. */
export const DEFAULT_INSTANCE_COLS = 80;
export const DEFAULT_INSTANCE_ROWS = 24;

/** Default bounded windows for graceful owned shutdown escalation. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 8000;
export const DEFAULT_SHUTDOWN_KILL_MS = 2000;

/** Internal policy seam for synthetic manager tests; production defaults to the actual host platform. */
let shutdownPlatformForTests: NodeJS.Platform | undefined;

/** Internal mutation-handoff seam for guarded deletion tests; production uses the native imports. */
let savedDeletionAdaptersForTests: SavedDeletionMutationAdapters | undefined;

/** Upper bound for a single-line instance label (UTF-16 code units). */
export const MAX_LABEL_CHARS = 80;

/** Bounds for the copied activity snapshot: two lines, each at most 120 Unicode code points. */
export const MAX_ACTIVITY_ENTRIES = 2;
export const MAX_ACTIVITY_ENTRY_CHARS = 120;
/**
 * Bounded automatic fresh-census attempts per unknown activity episode. A
 * known status or a reconnect starts a new episode; an exhausted episode
 * stops requesting until one of those genuine events, never by polling.
 */
export const MAX_ACTIVITY_REFRESH_ATTEMPTS = 4;

/** Upper bound for the bounded public error text of an errored row. */
export const MAX_INSTANCE_ERROR_CHARS = 240;

/** Lifecycle of one owned instance row; always the process's actual state. */
export type InstanceLifecycle = "starting" | "alive" | "exited" | "error";

/**
 * What one viewing surface contributes to the sessions it displays (#474).
 *
 * A viewer is a display surface, not a controller: registering one takes no
 * input lease, and several viewers of the same row may all provide input.
 * `cols`/`rows` are that surface's own content-pane size; a metadata-only
 * surface reports neither and contributes no dimensions. `revision` increases
 * with every accepted change to this viewer, so a writer holding an older
 * revision is refused instead of overwriting a newer selection.
 */
export interface SessionViewerState {
	readonly viewerId: string;
	/** The live row this viewer displays, or undefined while it displays none. */
	readonly sessionId: string | undefined;
	readonly cols: number | undefined;
	readonly rows: number | undefined;
	readonly revision: number;
}

/**
 * One viewer change. Omitted fields keep their current value; `sessionId: null`
 * is the explicit "displays no session" state (the surface stays registered but
 * contributes neither a target nor a geometry contribution to any row).
 */
export interface SessionViewerUpdate {
	readonly sessionId?: string | null;
	readonly cols?: number;
	readonly rows?: number;
	/** Apply only while this viewer still has exactly this revision. */
	readonly expectedRevision?: number;
}

/** Why one viewer change was refused. None of them is a retry instruction. */
export type SessionViewerRefusal =
	| "disposed"
	| "unknown-viewer"
	| "stale"
	| "unknown-session"
	| "invalid-geometry";

export type SessionViewerUpdateResult =
	| { readonly applied: true; readonly state: SessionViewerState }
	| { readonly applied: false; readonly reason: SessionViewerRefusal };

/** One row's canonical content geometry and the count of applied changes to it. */
export interface SessionGeometry {
	readonly cols: number;
	readonly rows: number;
	readonly revision: number;
}

/** The current native conversation a viewer input scope is admitted against. */
export interface NativeViewerInputTuple {
	readonly sessionId: string;
	readonly epoch: number;
}

/** The row's canonical geometry as recorded in one viewer input source. */
export interface NativeViewerInputGeometry {
	readonly cols: number;
	readonly rows: number;
	readonly revision: number;
}

/**
 * The host's own immutable description of one viewer's input scope at one instant
 * (#481 interactive path). Every field is a fact this manager already owns — the
 * host run that registered the surface, the viewer's identity and revision, the row
 * it displays, the exact registration and generation, the current native
 * conversation tuple, and the row's canonical geometry and its revision — plus the
 * host-minted scope token committing to them.
 *
 * It is an expected-value fence, never an authority: a caller reads it, hands it
 * back unchanged, and the manager compares EVERY field against the current record
 * immediately before writing. Nothing in it selects a row, a viewer, a child, or a
 * copy destination, and terminal TEXT changes are deliberately absent — new output
 * on an unchanged conversation never moves the input owner.
 */
export interface NativeViewerInputSource {
	readonly hostRunId: string;
	readonly viewerId: string;
	readonly viewerRevision: number;
	readonly rowId: string;
	readonly nativeSession: NativeViewerInputTuple;
	readonly geometry: NativeViewerInputGeometry;
	readonly registrationIdentity: string;
	readonly registrationGeneration: string;
	/** Descriptive, echoable host-minted token; never a grant by itself. */
	readonly sourceToken: string;
}

/**
 * The host's own immutable description of one viewer's input scope while its row
 * is in the explicit native STARTUP phase (issue 389): the row's own registration
 * is live, unreleased, and still before its first accepted status, and the manager
 * has never observed a conversation tuple for it.
 *
 * It carries the same run, viewer, row, registration, geometry, and token facts as
 * {@link NativeViewerInputSource}, an explicit `phase: "startup"`, and NO
 * `nativeSession` key at all — never a null, empty, or fabricated tuple, and never
 * a claim that no native conversation exists. Its token lives in a separate
 * commitment domain, so it can never be read or verified as a conversation-copy
 * scope. Input-only: no copy receipt ever carries it.
 */
export interface NativeViewerStartupInputSource {
	readonly hostRunId: string;
	readonly viewerId: string;
	readonly viewerRevision: number;
	readonly rowId: string;
	readonly phase: "startup";
	readonly geometry: NativeViewerInputGeometry;
	readonly registrationIdentity: string;
	readonly registrationGeneration: string;
	/** Descriptive, echoable host-minted `nvst1` token; never a grant by itself. */
	readonly sourceToken: string;
}

/**
 * The host's own immutable description of one viewer's input scope on a NATIVE
 * CLI row (issue 277 native remote-input slice): a hosted provider child this
 * manager owns only as a PTY process, with no Pi status registration, no bootstrap
 * token, and no Pi native conversation.
 *
 * It carries the host run, viewer identity and revision, row, the row's positively
 * recorded provider backend, and the canonical geometry and its revision — and NO
 * `nativeSession`, `registrationIdentity`, or `registrationGeneration` key at all,
 * because inventing any of them would claim a fact the row does not have. The
 * process this scope is bound to is deliberately NOT a public fact: it is carried by
 * an owner-private per-incarnation secret the manager minted when it took ownership
 * of this child's PTY, which appears nowhere here and never crosses a wire.
 *
 * Its token lives in the separate `nvcli1` commitment domain, so it can never be
 * read or verified as a Pi conversation-copy scope or a Pi startup scope. Input
 * only: no copy receipt ever carries it, and a native CLI row has no copy producer.
 * The scope describes terminal-process control and nothing more — it is never a
 * claim about what the provider conversation is doing, and none of its facts are
 * derived from child output or process liveness beyond the manager's own ownership.
 */
export interface NativeViewerNativeCliInputSource {
	readonly hostRunId: string;
	readonly viewerId: string;
	readonly viewerRevision: number;
	readonly rowId: string;
	readonly phase: "native-cli";
	readonly backend: NativeCliBackend;
	readonly geometry: NativeViewerInputGeometry;
	/** Descriptive, echoable host-minted `nvcli1` token; never a grant by itself. */
	readonly sourceToken: string;
}

/** The closed phase marker of a native CLI input source. */
const NATIVE_CLI_INPUT_PHASE = "native-cli" as const;

/**
 * The input-path union: an unchanged Pi conversation source, a Pi startup source,
 * or a hosted native CLI process source.
 */
export type NativeViewerAnyInputSource =
	| NativeViewerInputSource
	| NativeViewerStartupInputSource
	| NativeViewerNativeCliInputSource;

/** True for the startup variant of an input-path source. */
export function isNativeViewerStartupInputSource(
	source: NativeViewerAnyInputSource,
): source is NativeViewerStartupInputSource {
	return (source as { readonly phase?: unknown }).phase === "startup";
}

/** True for the hosted native CLI variant of an input-path source. */
export function isNativeViewerNativeCliInputSource(
	source: NativeViewerAnyInputSource,
): source is NativeViewerNativeCliInputSource {
	return (source as { readonly phase?: unknown }).phase === NATIVE_CLI_INPUT_PHASE;
}

/**
 * Why one viewer input was refused. Every refusal happens strictly BEFORE any PTY
 * write, and none of them is a retry instruction.
 */
export type NativeViewerInputRefusal =
	/** No manager, this host is closing, or the manager offers no viewer input seam. */
	| "unavailable"
	/** This manager is stopping or disposed. */
	| "disposed"
	/** Never registered, retired by closeViewer, or an unknown id. */
	| "unknown-viewer"
	/** Registered without this host's run identity or without a copy sink. */
	| "no-input-source"
	/** Displays no row, or its row is gone, finished, stopping, or unregistered. */
	| "row-unavailable"
	/** Reserved refusal reason in the closed vocabulary; no current host path produces
	 *  it, because raw hosted input has no readiness state to wait for. */
	| "input-unready"
	/** The row's current native conversation is unknown. */
	| "unknown-native-tuple"
	/** Any expected fact differs from the current one, including an ABA change. */
	| "stale-source"
	/** The row's current input modes differ from the modes the bytes were made for. */
	| "stale-input-modes"
	/** The row's input modes cannot be read, so the fence cannot be evaluated. */
	| "modes-unavailable"
	/** Malformed request or no bytes to send. */
	| "invalid-input";

/**
 * Viewer input outcome. `submitted` means the write was invoked and returned; it is
 * never an acknowledgement that the child processed anything. `unknown` means the
 * handoff is genuinely uncertain after the write was invoked. There is no retry,
 * queue, replay, resize, spawn, or stop on any path.
 */
export type NativeViewerInputResult =
	| { readonly status: "submitted" }
	| { readonly status: "refused"; readonly reason: NativeViewerInputRefusal }
	| { readonly status: "unknown" };

/** One strict viewer input request: current facts, current modes, and the bytes. */
export interface NativeViewerInputRequest {
	/**
	 * The exact current source: a Pi conversation source, a Pi startup source, or a
	 * hosted provider CLI process source.
	 */
	readonly expectedSource: NativeViewerAnyInputSource;
	readonly expectedInputModes: TerminalInputModes;
	/**
	 * Native translated bytes; legacy X10 mouse packets must remain byte-oriented.
	 * One dispatch is bounded, in raw bytes (UTF-8 for a string, `length` for a
	 * Buffer), by the row's technical whole-dispatch assembly bound — the agreed
	 * 1 MiB paste body plus its two markers. Larger input is refused as
	 * `invalid-input` before the PTY and is never truncated or partially sent.
	 */
	readonly data: string | Buffer;
}

/**
 * #1219: one live hosted native session's review hook fact, owner-private and for
 * review settings presentation only (see {@linkcode InstanceManager.nativeReviewHooks}).
 * It carries no row id, label, path, or conversation.
 */
export interface NativeReviewHookFact {
	readonly backend: "claude" | "codex";
	/** This run's current lane holds its launch's own backend-specific prepared receipt. */
	readonly prepared: boolean;
	/** Prepared, and this live lane actually received an authenticated review request. */
	readonly observed: boolean;
}

/**
 * One native copy this exact viewer's own input caused. It travels to that viewer's
 * bound sink and to nobody else: never the owner's local clipboard callback, never
 * another viewer, never a broadcast.
 */
export interface NativeViewerClipboardReceipt {
	readonly source: NativeViewerInputSource;
	readonly event: NativeClipboardEvent;
	readonly dispatchId: number;
}

/**
 * One captured TEXT copy from one owned hosted provider child (issue 277 native
 * text-copy slice).
 *
 * It states only what the owner actually observed: a normalized canonical-base64
 * UTF-8 text payload captured inside this row's own PTY, and the row's own
 * positively recorded provider backend. There is deliberately NO `sessionId`,
 * `sessionEpoch`, registration, PID, path, or command field: a hosted provider
 * child has no Pi conversation, and inventing a tuple here would be a fabricated
 * attribution. The child process the copy rode in on is bound only through this
 * row's owner-private per-incarnation key.
 */
export interface NativeCliClipboardEvent {
	readonly kind: "copy";
	readonly encoded: string;
	readonly backend: NativeCliBackend;
}

/**
 * One hosted provider copy routed to the ONE viewer surface this manager last
 * accepted input from on that exact child incarnation. `dispatchId` is the owner's
 * own ordinal of that accepted input: a routing convention frozen when the copy was
 * accepted, never causal proof that the input produced the copy.
 */
export interface NativeViewerNativeCliClipboardReceipt {
	readonly source: NativeViewerNativeCliInputSource;
	readonly event: NativeCliClipboardEvent;
	readonly dispatchId: number;
}

/** True only for the hosted provider variant of a viewer copy receipt. */
export function isNativeViewerNativeCliClipboardReceipt(
	receipt: NativeViewerClipboardReceipt | NativeViewerNativeCliClipboardReceipt,
): receipt is NativeViewerNativeCliClipboardReceipt {
	return (receipt.source as { readonly phase?: unknown }).phase === NATIVE_CLI_INPUT_PHASE;
}

/**
 * One viewer's own copy destination, supplied by the host that owns that surface.
 * It receives either an unchanged Pi conversation copy or a hosted provider TEXT
 * copy; the variant is the surface's own business and is never merged.
 */
export type NativeViewerClipboardSink =
	(receipt: NativeViewerClipboardReceipt | NativeViewerNativeCliClipboardReceipt) => void;

/**
 * Local-only registration options for one viewing surface. Both are immutable for
 * the life of the viewer and stay in the manager's own viewer record: they never
 * enter the public viewer state, a roster, or any second store, and neither grants
 * input. A viewer registered without them keeps every existing behavior and can
 * never be an input source.
 */
export interface ViewerOpenOptions {
	/** The host run that owns this surface, minted by that host, never by a caller. */
	readonly hostRunId?: string;
	/** This surface's own native copy sink; required before it may take input. */
	readonly nativeClipboardSink?: NativeViewerClipboardSink;
}

/**
 * The small structural PTY surface the manager needs — the exact public
 * subset of the pinned `@lydell/node-pty` `IPty` (data/exit events, write,
 * resize, kill, pause/resume), injectable so focused tests never load the
 * native addon. The default factory casts the real pinned implementation to
 * this interface; Windows ConPTY uses node-pty's normal public spawn API,
 * not private bindings or emulated callbacks. Actual Windows behavior still
 * requires the parent-owned native validation harness.
 */
export interface InstancePty {
	readonly pid: number;
	readonly cols: number;
	readonly rows: number;
	onData(listener: (data: string) => void): { dispose(): void };
	onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
	/** Runtime node-pty EventEmitter hooks; the pinned declaration omits these inherited methods. */
	on?(eventName: "error", listener: (error: Error) => void): unknown;
	removeListener?(eventName: "error", listener: (error: Error) => void): unknown;
	write(data: string | Buffer): void;
	resize(columns: number, rows: number): void;
	kill(signal?: string): void;
	pause(): void;
	resume(): void;
}

/** The exact spawn descriptor handed to the PTY factory. */
export interface InstanceSpawnDescriptor {
	file: string;
	args: string[];
	/**
	 * Windows only, for a batch (`.cmd`/`.bat`) child: the invocation in the
	 * pinned implementation's public pre-escaped `CommandLine` form, delivered
	 * verbatim after `file` instead of as an argv array the pinned spawn would
	 * re-escape. Absent for every direct executable child.
	 */
	commandLine?: string;
	env: NodeJS.ProcessEnv;
	cwd: string;
	cols: number;
	rows: number;
}

export type PtyFactory = (descriptor: InstanceSpawnDescriptor) => InstancePty;

/** Status update published by the per-instance status reporter. */
export interface InstanceStatusUpdate {
	busy: boolean | null;
	pendingInput: boolean | null;
	inputSurface: boolean;
	activity: readonly string[];
	/** Optional canonical native conversation metadata; never transcript or status detail. */
	nativeSession?: SessionHostNativeSession | null;
	/**
	 * Optional bounded owned background-work counts. Omitted by an older
	 * registrar; absence, null, or any invalid value normalizes to null
	 * (unknown), never zero. Never a PID/process count.
	 */
	backgroundTasks?: number | null;
	backgroundShells?: number | null;
	/**
	 * Optional bounded ACTIVITY-INTENT counts, independent of ownership. Absent
	 * or invalid normalizes to null (unknown), never zero. Display reads these;
	 * the stop/idle gate keeps reading the ownership pair above.
	 */
	activeTasks?: number | null;
	activeShells?: number | null;
}

export interface InstanceStatusHandlers {
	onStatus(update: InstanceStatusUpdate): void;
	onDisconnect(): void;
	/** A valid hello superseded/reconnected this live registration (never the first connection). */
	onReconnect?(): void;
	/** An authenticated model request routed through this exact child registration. */
	onSpawnRequest?(request: SessionSpawnInput): Promise<SessionSpawnOutcome>;
	/**
	 * An authenticated ROUTED request (`host` and/or `kind` present) on this exact
	 * child registration. Supplied only when the manager was given a routed
	 * handler, so a registration advertises routed support only when it is real.
	 */
	onRoutedSpawnRequest?(request: SessionSpawnInput): Promise<SessionSpawnOutcome>;
	/**
	 * Present (only as `true`, and only beside {@link onRoutedSpawnRequest}) when
	 * that routed handler honors SessionSpawn `createWorkspace`. It is the
	 * registration's declared implementation support behind the bootstrap's
	 * `spawnCreateWorkspace` marker, never a permission.
	 */
	routedSpawnCreateWorkspace?: boolean;
	/** Explicit declaration of the nested clone mode, in addition to directory creation. */
	routedSpawnCloneWorkspace?: boolean;
	/**
	 * An authenticated read-only SessionHosts inspection on this exact child
	 * registration. Supplied only together with {@link onRoutedSpawnRequest} and
	 * only when the manager was given a discovery handler, so a registration
	 * advertises discovery only when it is real. A rejection is an unavailable
	 * inspection, never an empty listing.
	 */
	onSessionHostsRequest?(context: SessionHostsRequestContext): Promise<SessionHostsSnapshot>;
	/**
	 * #1020: the host-owned SessionPeers / SessionSend messaging client of this
	 * exact child registration, present only when the manager was given a
	 * {@linkcode InstanceManagerOptions.sessionMessaging} factory and the host
	 * answered for this row. Its methods re-prove this registration's live
	 * currentness on every use, so a released, replaced, stopped, or exited
	 * registration's client can do nothing. The broker exposes the Pi-side peer
	 * tools only beside it; absence is every existing registration.
	 */
	messaging?: SessionPeerClient;
}

export interface InstanceStatusBootstrap {
	readonly version: 1;
	readonly socketPath: string;
	readonly token: string;
	readonly instanceId: string;
	readonly generation: string;
	/** Private host-owned startup payload namespace; absent withholds long-prompt delivery. */
	readonly payloadDir?: string;
	/**
	 * Closed routed-spawn support marker actually recorded in THIS registration's
	 * bootstrap. Absence means this host routes no SessionSpawn.
	 */
	readonly spawnRouting?: 1;
	/** Read-only SessionHosts discovery marker actually recorded in THIS registration's bootstrap. */
	readonly sessionHosts?: 1;
}

export interface InstanceStatusRegistration {
	readonly bootstrap: InstanceStatusBootstrap;
	/** Authenticated persisted rename when supported by the current registrar. */
	rename?(request: StatusRenameRequest): Promise<StatusRenameResult>;
	/** Authenticated public native shutdown when supported; acceptance is not PTY exit. */
	shutdown?(options?: { readonly requireIdle?: boolean }): Promise<StatusShutdownResult>;
	/** Authenticated fresh activity census from this exact live client. */
	requestActivity?(): Promise<StatusActivityRefreshResult>;
	/**
	 * #1020: the current receiving peer target of this exact live registration,
	 * or `undefined` when the child has none right now. Implemented by the
	 * broker; {@linkcode InstanceManager.sessionPeerTarget} reads it only for
	 * the row's current, live, un-stopped registration and returns a
	 * pass-through that re-proves that fence on every use. Never a view, wire,
	 * status, or log shape, and never exposed to a tool.
	 */
	sessionPeerTarget?(): SessionPeerTarget | undefined;
	release(): void;
}

/** Host-visible outcome of an explicit fresh activity-census request. */
export type InstanceActivityRefreshStatus = StatusActivityRefreshResult["status"] | "unsupported";

/**
 * Structural status registrar contract. The broker owns all authentication,
 * generation, request-fence, and wire checks; this module never duplicates
 * any wire parser.
 */
export interface StatusRegistrar {
	/**
	 * Registers one row before its child is spawned. This manager passes no
	 * per-registration options; a registrar that receives any is free to refuse it.
	 */
	register(
		instanceId: string,
		handlers: InstanceStatusHandlers,
	): InstanceStatusRegistration;
}

/** Immutable, copied view row for one instance (later SidebarItem shape). */
export interface NativeInstanceView {
	readonly id: string;
	/**
	 * The row's display label, in the shape every presentation of this host (and
	 * the roster projection built from it) already transmits. For a native CLI row
	 * this is its EFFECTIVE caption: the operator's caption when they gave one, else
	 * the provider's own actual conversation title when this row's source positively
	 * proved one, else the stable provider label. For a Pi row it is the observed
	 * native conversation name. It is never a provider conversation identity, never
	 * observed child output, and never something the provider was told.
	 */
	readonly label: string;
	readonly workspace: string;
	readonly agentDir: string;
	/**
	 * The backend this row was created with, present only when the creation was
	 * explicit. Absence means Pi, exactly as for every row written before native
	 * CLI hosting. A native CLI row never reports a Pi native conversation.
	 */
	readonly backend?: SessionBackend;
	readonly lifecycle: InstanceLifecycle;
	readonly busy: boolean | null;
	readonly pendingInput: boolean | null;
	readonly inputSurface: boolean;
	/** Last validated native conversation tuple; null means unavailable/unknown. */
	readonly nativeSession: SessionHostNativeSession | null;
	/** Retained current binding for exited-row restart only; never revives live command availability. */
	readonly lastNativeSession?: SessionHostNativeSession;
	/**
	 * #903: this row's CURRENT ephemeral peer selection proof — an opaque token this
	 * host mints for ITSELF for the exact live Codex provider selection its own
	 * visit/read proof positively established, which is the same exact scope the
	 * owner's own Edit admission pins. It carries no provider conversation id, no
	 * name, and nothing a peer can compare against either; it is never persisted and
	 * never remembered into a history a peer could replay. It keeps ONE value while
	 * that exact proved selection remains the row's current scope (so repeated lists
	 * and later title updates of the same row publish the same token), and a new value
	 * is minted for a renewed proof, any selection or run change, or a visit away and
	 * back to the same conversation. It is ABSENT for a Pi row, a Claude row, a Codex
	 * row whose read proof is not currently held, and an exited row — absence states
	 * nothing about whether the row has a conversation. A peer presents the token it
	 * was handed to prove WHICH selection it means; the owner re-proves it against the
	 * current scope and never maps a stale token onto whatever thread runs now.
	 */
	readonly nativeNameSelection?: string;
	/** Observed owned logical background work (tasks + automatic review); null means unknown, never 0. */
	readonly backgroundTasks?: number | null;
	/** Observed owned background shell jobs not yet confirmed settled; null means unknown, never 0. */
	readonly backgroundShells?: number | null;
	/** Observed admitted/running logical work intent; null means unknown, never 0. */
	readonly activeTasks?: number | null;
	/** Observed starting/running background shell intent; null means unknown, never 0. */
	readonly activeShells?: number | null;
	/**
	 * The row's own declared per-category applicability (native status slice), present
	 * only once that row's observer declared something. A Pi row never carries it, so a
	 * Pi view renders exactly as before; on a hosted provider row it is what lets a
	 * category that backend cannot report render as not-applicable instead of unknown,
	 * while a supported-but-unobserved category stays unknown and never becomes 0.
	 */
	readonly statusSupport?: NativeStatusSupportMap;
	/**
	 * #822: present only while this row's managed-subtask callback channel is
	 * degraded or paused (#1060); absence is never a claim that callbacks work.
	 */
	readonly callbackDelivery?: NativeCallbackDeliveryState;
	/** True only while this manager still owns a PTY without a confirmed exit. */
	readonly hasLiveProcess: boolean;
	readonly activity: readonly string[];
	readonly exitCode?: number;
	/** Bounded single-line public failure text; set only on `error` rows. */
	readonly error?: string;
	readonly cloneFailure?: CloneFailureReason;
	readonly claudeRestoreProblem?: NativeClaudeDaemonRestoreError["reason"];
}

export interface CreateInstanceOptions {
	/** Legacy/test-only initial Pi display label. Native rows use only their provider's label and title. */
	label?: string;
	/** Explicit workspace directory for the instance's child process. */
	workspace: string;
	/** Legacy-test-only explicit profile directory; native setup rejects it. */
	profile?: string;
	/**
	 * Deliberate per-child saved-conversation selection: a branded receipt
	 * minted by admitSavedSession (src/session-host/saved-sessions.ts) from the
	 * read-only native saved-conversation catalog. The exact saved header cwd
	 * (`admission.workspace`) determines the child workspace and must equal
	 * `workspace` — the host cwd is never substituted. The receipt is reserved
	 * synchronously before any await for known-owned duplicate fencing and
	 * passed verbatim to prepareNativeLaunch.
	 */
	savedSession?: SavedSessionAdmission;
	/**
	 * Fresh model-request child only: the exact title and prompt to deliver at
	 * session start. A Pi row receives them through its existing staged startup
	 * request. A native CLI row (issue #493) receives the prompt through one owned
	 * file-backed startup instruction (see ./native-initial-prompt) and the title
	 * through Claude's native title option or the owned Codex backend's named
	 * startup. Neither travels through argv or the environment verbatim except
	 * the Claude title option itself.
	 */
	initialRequest?: { readonly title: string; readonly prompt: string };
	/**
	 * Which backend this row belongs to. Absence means `pi` (every existing caller
	 * and every older row). A native CLI backend (`claude`, `codex`) launches the
	 * provider's own interactive CLI through the host-injected
	 * {@linkcode InstanceManagerOptions.nativeCliLaunch} provider instead of the
	 * Pi launch composition, and therefore never receives a status registration,
	 * Pi bootstrap, preload, startup payload, or title token.
	 */
	backend?: SessionBackend;
	/**
	 * Native CLI rows only: the operator's explicit configured launch-target
	 * selection, forwarded unchanged to the launch provider as
	 * {@linkcode NativeCliLaunchRequest.targetId}. This manager never persists,
	 * resolves, or interprets it, and never selects a target itself. Combining it
	 * with a Pi backend is refused before anything is posted.
	 */
	nativeCliTarget?: string;
	/**
	 * INTERNAL owner-only restart restoration intent (issue #277): the exact
	 * provider-issued conversation UUID this native CLI row is asked to resume.
	 * It is validated before any row exists (a native backend only, and an exact
	 * UUID — never a name, alias, or path), and forwarded only through the private
	 * launch request, owned-backend request, and observer context. It is never a Pi
	 * `sessionId`, never a status value, and never part of a public, peer, or
	 * network view. Combining it with a Pi backend is refused before anything is
	 * posted.
	 */
	nativeResumeConversationId?: string;
	/** A saved Claude route reference, supplied only by the owning roster. */
	claudeAttachLaunchId?: string;
	/**
	 * INTERNAL owner-only opt-in (issue #953) to the bounded startup-restore wait.
	 * It is admitted ONLY beside a Claude backend and an exact
	 * {@linkcode CreateInstanceOptions.nativeResumeConversationId}, i.e. only for
	 * ONE automatic roster restoration of one exact remembered Claude conversation,
	 * and it carries nothing but a one-shot `onWaiting` notice the owning host uses
	 * to present that row as waiting. A deliberate start, a manual Retry, a Codex
	 * or Pi row, and any other combination are refused before any row exists.
	 * It grants no launch authority and changes no argv, environment, or route
	 * admission; the launch it may eventually hand back is admitted exactly as
	 * every other launch is.
	 */
	claudeRestoreWait?: { readonly onWaiting: () => void; readonly onConfigBackoff?: () => void };
	/**
	 * A nested clone request prepares a new or empty destination before either
	 * provider path. It never enables the directory-only reuse policy.
	 * Opt-in destination directory creation (issue #493). Only an exact `true`
	 * makes this row's own launch preparation ensure its workspace exists with one
	 * ordinary recursive directory creation (the shared workspace resolver's
	 * `createWorkspace`), on this host, after every existing admission, and before
	 * the same canonical resolution and launch any row gets. The same option means
	 * the same thing for a Pi row and a native CLI row. An existing directory is
	 * reused unchanged; a creation failure is an ordinary launch preparation
	 * failure; created directories remain if a later step fails (no cleanup,
	 * rollback, retry, or permission change). Absent or `false` is exactly the
	 * noncreating launch. It is refused beside a saved conversation or a native
	 * resume, whose workspace is already recorded.
	 */
	createWorkspace?: WorkspaceCreation;
}

/**
 * Caller-scoped create controls that are deliberately NOT part of
 * {@linkcode CreateInstanceOptions}, so no option object that is forwarded,
 * spread, persisted, or routed (SessionSpawn, saved or remembered restore, a
 * peer request) can ever carry them. They are supplied by the owning host.
 */
export interface CreateInstanceControls {
	/**
	 * Issue #919: refuse a noncreating create whose workspace is POSITIVELY
	 * missing before this manager posts its starting row. After every existing
	 * option validation, and only when `createWorkspace` is not `true`, the
	 * workspace is checked with the shared resolver's own expansion and absolute
	 * meanings (`isWorkspaceDirectoryMissing`); an exact `ENOENT` throws a
	 * refusal that {@linkcode isMissingWorkspaceRefusal} recognizes, with no row,
	 * change notification, reservation, directory, registration, or launch.
	 * Every other answer — an existing directory, a regular file, an
	 * inaccessible path, any other failure — continues into the unchanged create,
	 * whose ordinary launch checks still decide (a path that changes after this
	 * preflight is judged by them). A checked creation ignores this control.
	 */
	readonly refuseMissingWorkspace?: boolean;
	/** Owner-only proof to recheck across asynchronous clone preparation. */
	readonly cloneStillAuthorized?: () => boolean;
}

const MISSING_WORKSPACE_REFUSALS = new WeakSet<Error>();

/**
 * True only for the exact refusal a create with
 * {@linkcode CreateInstanceControls.refuseMissingWorkspace} threw before any
 * row existed. Message text never qualifies an error.
 */
export function isMissingWorkspaceRefusal(error: unknown): boolean {
	return error instanceof Error && MISSING_WORKSPACE_REFUSALS.has(error);
}

function missingWorkspaceRefusal(): Error {
	const error = new Error("session-host: the requested workspace does not exist; nothing was started");
	MISSING_WORKSPACE_REFUSALS.add(error);
	return error;
}

/**
 * The OPTIONAL native status hook arming for exactly one launch
 * (issue #277 native status owner slice). It carries ONLY the fresh bootstrap
 * the owner's broker-issued native hook registration handed back for this row
 * before the provider child existed — nothing else. With no such option (every
 * existing call site, and every manager constructed without the optional
 * registrar/observer pair) the provider composes exactly the descriptor it
 * composed before status observation existed: no added argument, no added
 * environment entry, no artifact.
 */
export interface NativeCliNativeHookLaunchOption {
	readonly bootstrap: NativeHookBootstrap;
	/** This run's observer has opted into Claude's ephemeral statusLine producer. */
	readonly claudeStatusLine?: boolean;
}

/**
 * The OPTIONAL native review-lane arming for exactly one launch (#736). Like the
 * observer option it carries ONLY the fresh bootstrap the broker's separate review
 * registration issued for this row before its child existed. With no such option
 * (every existing call site, and every manager built without
 * {@linkcode InstanceManagerOptions.nativeReviewLane}) the provider composes exactly
 * the descriptor it composed before: no added argument, no added environment entry,
 * no artifact.
 */
export interface NativeCliNativeReviewLaunchOption {
	readonly bootstrap: NativeReviewBootstrap;
	/**
	 * Owned Codex only: this host's stable review-hook directory, created by this
	 * manager at arming (private as a best effort) and holding the one shim the
	 * provider writes. Never present for Claude.
	 */
	readonly codexHookDirectory?: string;
}

/**
 * One native CLI launch request from this manager to the host's launch provider.
 * `workspace` is the row's already-validated canonical workspace (the child cwd
 * the manager will spawn with), and `env` is a fresh copy of the manager's
 * environment snapshot that neither the provider nor the manager mutates.
 * `targetId` is the unchanged operator selection when one was given.
 * `nativeHook` is present ONLY for a row this host armed a native status source
 * for, and carries ONLY that registration's bootstrap.
 */
export interface NativeCliLaunchRequest {
	readonly workspace: string;
	readonly env: NodeJS.ProcessEnv;
	readonly targetId?: string;
	readonly nativeHook?: NativeCliNativeHookLaunchOption;
	/**
	 * OPTIONAL native MCP relay arming for exactly this launch (#682): present ONLY
	 * for a row this host armed a native MCP lane for through
	 * {@linkcode InstanceManagerOptions.nativeMcpLane}, carrying ONLY that lane's
	 * fresh broker bootstrap and the owner-injected stable host server name. Absence
	 * is every existing launch, exactly as before.
	 */
	readonly nativeMcp?: NativeCliNativeMcpOption;
	/**
	 * OPTIONAL native review-lane arming for exactly this launch (#736): present ONLY
	 * for a run this host armed a review lane for through
	 * {@linkcode InstanceManagerOptions.nativeReviewLane}, carrying ONLY that lane's
	 * fresh separate-family broker bootstrap. Absence is every existing launch,
	 * exactly as before: the provider adds no hook, and the row has no automatic
	 * review.
	 */
	readonly nativeReview?: NativeCliNativeReviewLaunchOption;
	/**
	 * Owner-private restart restoration intent: the exact admitted conversation
	 * UUID, present only when the row was created with
	 * {@linkcode CreateInstanceOptions.nativeResumeConversationId}. Absence is every
	 * fresh launch, exactly as before.
	 */
	readonly resumeConversationId?: string;
	readonly claudeAttachRouting?: { readonly stateRoot: string; readonly slotId: string; readonly launchId?: string };
	/**
	 * #953: present ONLY for the one automatic roster restoration whose owner
	 * opted into the bounded startup-restore wait, and carrying ONLY the owner's
	 * one-shot waiting notice plus this row's own cancellation signal. Absence is
	 * every other launch, exactly as before.
	 */
	readonly claudeRestoreWait?: { readonly onWaiting: () => void; readonly onConfigBackoff?: () => void; readonly signal: AbortSignal };
	/**
	 * Fresh SessionSpawn launch only (issue #493): the generated one-line startup
	 * instruction that points at this manager's owned staged prompt file, plus the
	 * exact requested native title. The original
	 * prompt is never part of this request. Absence is every other launch, exactly
	 * as before.
	 */
	readonly initialPrompt?: NativeCliInitialPrompt;
	/**
	 * #682: present (and only ever `true`) for a Claude row whose run this manager
	 * armed a native Claude inbox slot for through
	 * {@linkcode InstanceManagerOptions.nativeClaudeInbox}, asking the provider for
	 * its bounded compatibility receipt of THIS launch's exact executable. It never
	 * changes argv or environment. Absence is every other launch, exactly as before.
	 */
	readonly claudeInboxCompatibility?: boolean;
	/**
	 * #682: present (and only ever `true`) beside `claudeInboxCompatibility` for a
	 * manager built with {@linkcode InstanceManagerOptions.nativeClaudeInboxRequiresMcpLane}:
	 * the provider must decline the compatibility receipt, without probing, unless
	 * THIS launch's native MCP option was actually prepared. Absence keeps the
	 * standalone request exactly as before.
	 */
	readonly claudeInboxRequiresNativeMcp?: boolean;
	/**
	 * #682 (Codex callback): present (and only ever `true`) for a Codex row of a
	 * manager built with {@linkcode InstanceManagerOptions.nativeCodexCallback}
	 * whose own native MCP lane registered, asking the provider for its bounded
	 * version receipt of THIS launch's owned backend executable. It never changes
	 * argv or environment. Absence is every other launch, exactly as before.
	 */
	readonly codexCallbackCompatibility?: boolean;
}

/** The provider-facing half of one native startup request; never the prompt text. */
export interface NativeCliInitialPrompt {
	readonly instruction: string;
	/** Exact provider title; for Codex, a named-start requirement, not an argv operand. */
	readonly title?: string;
}

/**
 * What a launch provider hands back: the ordinary interactive descriptor, plus
 * (when the request armed them) the closed outcome of this launch's native status
 * hook preparation. `prepared` transfers ownership of `lease` to this manager,
 * which releases it only after this row's own settlement; `unavailable` means this
 * launch armed nothing, so the run's source and observer are released and its
 * provider status stays unknown. Absence is the legacy shape: nothing was staged,
 * so there is no lease, and the row simply stays unknown until real observations
 * arrive.
 */
export interface NativeCliLaunchDescriptor extends NativeLaunchDescriptor {
	readonly claudeAttachRouting?: NativeClaudeHostedRoute;
	readonly nativeHook?: NativeHookLaunchOutcome;
	/**
	 * Present only when the request armed the native MCP relay. `prepared` transfers
	 * ownership of `lease` to this manager, which releases it under the same
	 * settlement rule as the hook artifacts; anything else (including absence) means
	 * this launch's MCP lane is revoked and its interactive launch is unchanged.
	 */
	readonly nativeMcp?: NativeMcpLaunchOutcome;
	/**
	 * Present only when the request armed the native review lane (#736). `prepared`
	 * transfers ownership of `lease` to this manager, which releases it under the same
	 * settlement rule as the hook and MCP artifacts. `unavailable` — like absence —
	 * means this launch armed no review hook: ONLY this run's review lane is dropped,
	 * and its interactive launch, its status source, and its MCP lane are untouched.
	 */
	readonly nativeReview?: NativeReviewHookLaunchOutcome;
	/**
	 * Present only for a Codex launch a provider prepared in owned backend mode:
	 * the pure rendering plan of THIS launch's one owned app-server backend and the
	 * interactive TUI that attaches to it. It is a plan, not a child and not an
	 * ownership claim — the manager only consumes it (create the backend, render the
	 * TUI from the fulfilled lease) and never reinterprets what it renders.
	 *
	 * Its absence is every existing launch: the ordinary `file`/`args`/`env`/`cwd`
	 * descriptor is spawned exactly as it always was, with no backend, no endpoint,
	 * and no bearer anywhere.
	 */
	readonly ownedCodex?: NativeCodexOwnedLaunchPlan;
	/**
	 * #682: the provider's Claude inbox compatibility receipt, present only when the
	 * request asked for it. Only `verified` with a supported version keeps this run's
	 * inbox slot; anything else (including absence) revokes it, and the interactive
	 * launch is unaffected either way.
	 */
	readonly claudeInboxCompatibility?: NativeClaudeInboxCompatibilityOutcome;
}

/** The local launch adapter's exact private route; never a view or peer fact. */
export interface NativeClaudeHostedRoute {
	readonly launchId: string;
	readonly conversationId: string;
	readonly ownerConversationId?: string;
	readonly attached: boolean;
	readonly reviewPrepared?: true;
	readonly statusLinePrepared?: true;
	readonly transcriptPath?: string;
	readonly inbox?: { readonly socketPath: string; readonly hookToken: string };
	/** Ordinary Windows managed route: the sole Windows Claude callback and continuity route. */
	readonly windowsManaged?: true;
	readonly windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox;
	readonly refresh: (conversationId: string, signal: AbortSignal) => Promise<"idle" | "busy" | "waiting" | undefined>;
	readonly publish: (conversationId: string, transcriptPath?: string,
		inbox?: { readonly socketPath: string; readonly hookToken: string }, ownerConversationId?: string,
		windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox) => Promise<boolean>;
}

/**
 * The host-injected provider that turns one native CLI backend selection into a
 * complete interactive launch descriptor. Provider discovery, argv composition,
 * configured-target resolution, and provider-side environment sanitization all
 * belong to the provider; the manager only validates the returned descriptor,
 * requires its cwd to be this row's selected canonical workspace, and spawns it
 * verbatim. It may be asynchronous. It runs BEFORE the synchronous spawn stretch,
 * and the manager races it against its own shutdown/disposal notification: a
 * provider that never answers can never hold the host away from stopping its
 * existing children, and an answer that arrives later is discarded rather than
 * spawned. A provider must therefore tolerate being abandoned.
 */
export type NativeCliLaunch = (
	backend: NativeCliBackend,
	request: NativeCliLaunchRequest,
) => NativeCliLaunchDescriptor | Promise<NativeCliLaunchDescriptor>;

/**
 * What this manager asks its injected owned-Codex-backend factory for, once per
 * owned run, synchronously, before it awaits anything.
 *
 * The factory owns the process: it must start the one backend child from
 * `plan.renderBackend(…)` (the plan re-renders the SAME resolved target the TUI
 * uses, and the lease hands it the closed control argv), return the exact lease
 * synchronously, and terminate only that captured child. It never selects an
 * endpoint, never adopts another server, and never scans a port.
 */
export interface OwnedCodexBackendLaunchRequest {
	/** The identity this manager minted for exactly this run; the lease must echo it. */
	readonly identity: OwnedCodexBackendLaunchIdentity;
	/** This launch's rendering plan; the factory may only call `renderBackend` on it. */
	readonly plan: NativeCodexOwnedLaunchPlan;
	/**
	 * Aborted when this run is retired (stop, removal, disposal, launch failure).
	 * The manager also calls `requestStop()` on the returned lease, so honoring the
	 * signal is an additional path and never the only one.
	 */
	readonly signal: AbortSignal;
	/**
	 * Owner-private metadata: this row's canonical workspace (the TUI's cwd). It is
	 * descriptive for the factory and changes nothing the plan renders.
	 */
	readonly workspace?: string;
	/**
	 * Owner-private metadata: the exact admitted restart restoration conversation
	 * UUID, present only for a row created with a resume intent. It changes nothing
	 * the plan renders.
	 */
	readonly resumeConversationId?: string;
	/**
	 * Owner-private review-only capability, present ONLY for a live prepared review
	 * lane (#772 phase 1): the sink this row's own factory notes its exact bound
	 * root thread's confirmed tool observations to.
	 *
	 * It is a capability, not data: it carries no payload, opens nothing, and
	 * subscribes to nothing. A factory without a private root-evidence path ignores
	 * it, and a factory with one must confine it to that path — it never enters a
	 * ready value, an observation source, a status or watch snapshot, a callback
	 * product, a roster, a peer or diagnostic surface, a log, or the wire. Absence
	 * is every existing launch and changes nothing.
	 */
	readonly rootToolEvidence?: NativeCodexRootToolEvidenceSink;
}

/**
 * The host-injected owner of one owned Codex backend process. It is called
 * synchronously, and its answer is validated against the identity this manager
 * minted BEFORE anything is awaited; a factory that throws, or that answers with
 * anything that is not a usable lease for that identity, fails the row before any
 * TUI child exists.
 */
export type OwnedCodexBackendFactory = (
	request: OwnedCodexBackendLaunchRequest,
) => OwnedCodexBackendLease;

/**
 * The owner-only, run-private view of one fulfilled owned Codex backend, handed
 * to THIS run's own status observer exactly once.
 *
 * It is the settled next-phase seam for a fresh-session status reader: it carries
 * the identity and endpoint of THIS lease and one private accessor for the
 * observer bearer. It contains no command line, environment, provider arguments,
 * or wire or roster shape. It is never stored on a view, serialized, or logged.
 */
export interface NativeOwnedCodexBackendObservationSource {
	readonly leaseId: string;
	readonly generation: number;
	readonly endpoint: string;
	/** Sensitive: the observer bearer of THIS lease. Never log, store, or publish it. */
	readonly readObserverBearer: () => string;
	/**
	 * Present only when this lease's factory also fronts the backend with the
	 * private native TUI relay: the exact retained fresh-root facts source of
	 * THIS run, forwarded verbatim from the lease's own fulfilled readiness value
	 * (never re-minted, never re-read). Like the rest of this source it is
	 * owner-private: it is not a wire, roster, status, or control shape, it is
	 * never stored on a view, serialized, or logged. The manager reads only whether
	 * it was withdrawn, for the optional native MCP lane fence (#682). A consumer that attaches gets only the current closed state
	 * and an unsubscribe that detaches itself.
	 */
	readonly tuiRootFacts?: NativeCodexTuiRootFactsSource;
	/** Fresh named startup only: the exact initial root to prove, never a saved restore or a proof. */
	readonly namedStartupConversationId?: string;
}

/**
 * The owner-supplied native hook source registrar: structurally exactly
 * `NativeHookStatusBroker.registerNativeHookSource`, so the production broker is
 * passed through without an adapter and this module never becomes a second
 * listener, socket, or token authority. The manager calls it for one hosted
 * provider row, BEFORE that row's child is spawned, and releases the returned
 * registration when that row's run is retired. A registrar that throws, or that
 * hands back a bootstrap for another backend or another row, leaves this row
 * unobserved with its interactive launch unchanged.
 */
export interface NativeHookSourceRegistrar {
	registerNativeHookSource(
		instanceId: string,
		backend: NativeCliBackend,
		handlers: NativeHookSourceHandlers,
	): NativeHookRegistration;
	/**
	 * OPTIONAL separate review-family registration of the SAME broker (#736). It is
	 * present exactly when this host arms {@linkcode
	 * InstanceManagerOptions.nativeReviewLane}, because the production broker
	 * implements both families on one endpoint and this module never becomes a
	 * second listener, socket, or token authority. Its token authenticates only the
	 * blocking review frame; it is never an observer delivery, a Pi reporter, or an
	 * MCP lane, and vice versa.
	 */
	registerNativeReviewSource?(
		instanceId: string,
		backend: NativeCliBackend,
		handlers: NativeReviewSourceHandlers,
	): NativeReviewRegistration;
}

/**
 * The broker's own `registerNativeMcpSource` shape (#682), so the production broker
 * is passed through without an adapter and this module never becomes a second
 * listener, socket, or token authority.
 */
export interface NativeMcpSourceRegistrar {
	registerNativeMcpSource(
		instanceId: string,
		backend: NativeCliBackend,
		endpoint: NativeMcpToolEndpoint,
		options?: { readonly claudeContinuity?: true; readonly codexContinuity?: true },
	): NativeMcpRegistration;
}

/**
 * #736: the owner-injected coordinator handle for ONE exact native run's automatic
 * review lane. This manager owns only its LIFETIME — created before the provider
 * child exists, retired with the run — and adds no review policy, no verdict
 * interpretation, no persistence, and no provider control of its own.
 *
 * - {@linkcode NativeReviewCoordinatorHandle.onReviewRequest} is the ONLY route a
 *   broker-authenticated turn review reaches the host. The manager forwards the
 *   broker's sanitized request verbatim and the coordinator's verdict verbatim; a
 *   rejection or throw is the broker's closed `failed` answer, never a block, and
 *   never a row failure.
 * - {@linkcode NativeReviewCoordinatorHandle.noteToolActivity} is a fire-and-forget
 *   fact about this run's own ROOT tool activity, observed by the existing
 *   observe-only hook lane. It grants nothing and authorizes nothing.
 * - {@linkcode NativeReviewCoordinatorHandle.noteToolObservation} optionally receives
 *   bounded evidence from Claude's authenticated private review lane or the owned Codex
 *   root capture. It is reviewer context, not a second tool activity report or an authority to act.
 * - {@linkcode NativeReviewCoordinatorHandle.noteToolObservationGap} optionally discloses
 *   scoped capture loss without an observation or provider payload.
 * - {@linkcode NativeReviewCoordinatorHandle.dispose} is called exactly once, when
 *   the run retires. Its promise is tracked so manager disposal waits for it.
 */
export interface NativeReviewCoordinatorHandle {
	onReviewRequest(request: NativeReviewRequest, signal: AbortSignal, captureScope?: NativeReviewCaptureScope,
		conflictsWithLiveTurn?: (protectedTurn?: string, pending?: boolean) => boolean): Promise<NativeReviewVerdict>;
	/** #754: any actual root tool activity; never a write classification. */
	noteToolActivity(sessionId: string, activity: { toolName: string }): void;
	noteToolObservation?(observation: NativeReviewToolObservation): void;
	noteAcceptedUserSteer?(sessionId: string, turnId: string): void;
	notePeerMessage?(sessionId: string, text: string, current: () => boolean): void;
	noteToolObservationGap?(sessionId: string, turnId?: string): void;
	/** #1209: this run's review as the parent of its managed work, for the live
	 * conversation `serves` accepts. */
	parentReview?(serves: (sessionId: string) => boolean): ParentReviewHost;
	dispose(): Promise<unknown>;
}

/**
 * #736: the trusted host's factory for one run's review coordinator. It is consulted
 * ONLY for a backend this host arms a lane for, BEFORE that row's child exists, and
 * it answers one of two things:
 *
 * - a handle — this run has a review lane, so its launch request gains the review
 *   bootstrap and the broker gains a review source; or
 * - `undefined` — the host's own per-backend opt-in is OFF for this row, so this
 *   manager registers nothing, stages nothing, adds nothing to the launch, and the
 *   row is byte for byte the row it was before this feature existed.
 *
 * A throw is the same as `undefined`: no lane, and the launch proceeds unchanged.
 * The factory never receives a token, a bootstrap, or provider content.
 */
export interface NativeReviewLaneOwner {
	create(input: {
		readonly rowId: string;
		readonly backend: NativeCliBackend;
		readonly workspace: string;
		readonly checkpointAgentDir: string;
		/**
		 * This exact run's provider background work for one review request, asked of
		 * the run's own observer at call time
		 * ({@linkcode NativeStatusObserver.readReviewBackground}); never the row's
		 * published counts. `undefined` means the observer has no facts for that
		 * conversation yet. Once this run is no longer the row's current run, including
		 * when that happens during the read, both sides are `null`. It never rejects.
		 */
		readonly backgroundCensus?: (
			request: NativeReviewBackgroundRequest,
		) => NativeReviewBackgroundReading | undefined | Promise<NativeReviewBackgroundReading | undefined>;
		/**
		 * #824: a FRESH read of the managed task census (Subtasks Start/Add work) of
		 * exactly this run's native MCP lane scope bound to `sessionId`, taken at call
		 * time from the owning controller's canonical census — never the sidebar's last
		 * published reading or the row's combined display count. It resolves to:
		 *
		 * - `0` when this run positively holds no managed work for that conversation:
		 *   the host has no managed lane, this run armed none or never proved a lane
		 *   call, the conversation is not the lane's bound one (another conversation's
		 *   or another row's work never counts), or the run's hold handed off cleanly;
		 * - the verified count of that exact hold's current managed work; or
		 * - `null` when the count cannot be proved: the run is no longer the row's
		 *   current run (retired), the owner exposes no fresh read, the census is
		 *   pending, settling, incomplete, or failed, a handoff is unresolved, or the
		 *   ownership facts changed while the read was in flight.
		 *
		 * It never rejects and never refreshes or changes anything.
		 */
		readonly managedTaskCensus?: (sessionId: string) => Promise<number | null>;
		/**
		 * The version of this run's managed work for `sessionId`, from the activity its
		 * lane owner publishes: it changes when the managed count rises or stops being
		 * known, and never because the census was read again. One task replacing another
		 * without the published count moving is not visible here. Read it BEFORE the
		 * census, so a start in between shows up at the next read.
		 */
		readonly managedTaskRevision?: (sessionId: string) => string;
		readonly pendingTaskResults?: (sessionId: string) => readonly string[];
		/** #1209: managed tasks whose unresolved landing conflict holds this
		 * conversation's review. They are not active work, so no count includes them. */
		readonly landingConflicts?: (sessionId: string) => readonly string[];
		readonly confirmQueuedReviewPrompt?: NativeStatusObserver["confirmQueuedReviewPrompt"];
		/**
		 * #1217: what a coordinator needs to keep a conversation's review record
		 * across a restart. `agentDir` is the canonical agent directory, never this
		 * lane's disposable `checkpointAgentDir`.
		 *
		 * `verified(sessionId)` says whether this exact run has proved, and still holds
		 * live, that provider conversation in this row's workspace. It is read at call
		 * time, may be asked at any moment (not only during a review request), needs no
		 * MCP lane, and never throws. A saved or expected id is not proof, and `false`
		 * only means "not proved now".
		 */
		readonly recovery?: { readonly agentDir: string; readonly verified: (sessionId: string) => boolean };
	}): NativeReviewCoordinatorHandle | undefined;
}

/** What a run's observer needs to answer for one review request. */
export interface NativeReviewBackgroundRequest {
	readonly sessionId: string;
	/** The provider's own in-flight list on this request, when it sent one (Claude). */
	readonly backgroundTasks?: NativeReviewRequest["backgroundTasks"];
}

/** One run's provider background work, as its observer can prove it now. */
export interface NativeReviewBackgroundReading {
	/** `null` when the count is not proved. */
	readonly tasks: number | null;
	readonly shells: number | null;
	/**
	 * Changes when background work starts or resumes, or when a gap means a start
	 * could have been missed. A re-read of unchanged work never changes it.
	 */
	readonly revision?: string;
	/** One line of host-written context: what is running, or why a side is `null`. */
	readonly detail?: string;
}

/**
 * The host-proved facts one native MCP lane call is bound to (#682). Every value
 * comes from this manager's own record of the exact run — never from the model,
 * the relay, the provider, or any request field — and the context is frozen.
 */
export interface NativeMcpLaneContext {
	/** The owner row id of the exact run this lane belongs to. */
	readonly rowId: string;
	/** The row's own recorded backend. */
	readonly backend: NativeCliBackend;
	/** The row's canonical workspace (the child's cwd), captured when the lane was armed. */
	readonly workspace: string;
	/**
	 * The ONE provider conversation this call's lane scope is bound to: the first
	 * identity this run's own observer positively proved and this manager accepted. A
	 * scope never rebinds; a later identity change, an identity loss, or a lost
	 * observation generation revokes the lane instead. Only a proved Claude `/clear`
	 * ends the scope without revoking the transport, and its successor is a NEW scope
	 * (new conversation, new `run`, one-use per-call correlation); see #682.
	 */
	readonly conversationId: string;
	/**
	 * Aborted when the broker or client cancels this call, when the lane is revoked
	 * (identity change or loss, replacement, failed launch, stop, exit, removal, or
	 * disposal), or when a proved Claude `/clear` ends this call's scope.
	 */
	readonly signal: AbortSignal;
	/**
	 * Re-proves, at call time, every fence this context was admitted under: the same
	 * current record, run, lane, live PTY handle, process incarnation, observer
	 * generation, backend, canonical workspace, and live bound conversation. A
	 * delegate must re-check it immediately before any effect; a result produced
	 * after it turned false is discarded by this manager regardless.
	 */
	readonly isCurrent: () => boolean;
	/**
	 * The exact native run this lane belongs to, as a lifetime separate from this one
	 * request (#682). It is the SAME frozen object for every call on the same lane, and
	 * a different one for any other launch — even a replacement on the same row or one
	 * that proves the same conversation string — and for the successor scope of a
	 * proved Claude `/clear` on the same launch, so a trusted owner may key run-scoped
	 * state to its identity. It is never derived from, nor aborted by, a broker
	 * request's cancellation; it ends only when this exact lane is revoked or its scope
	 * is ended by a proved `/clear`. Optional so an existing context shape stays valid;
	 * this manager always supplies it.
	 */
	readonly run?: NativeMcpLaneRunScope;
}

/**
 * The host-proved lifetime of one exact native MCP lane run (#682), shared by every
 * call on that lane. It is a trusted in-process object: it never travels in MCP
 * arguments or results.
 */
export interface NativeMcpLaneRunScope {
	/**
	 * Aborted once and terminally when this exact lane is revoked (identity change or
	 * loss, replacement, failed launch, stop, exit, removal, or disposal) or its scope
	 * is ended by a proved Claude `/clear` (#682) — never by an individual request's
	 * cancellation.
	 */
	readonly signal: AbortSignal;
	/**
	 * Synchronous, side-effect-free re-proof of the same exact record, run, lane, live
	 * PTY handle, process incarnation, observer generation, backend, canonical
	 * workspace, and bound conversation that every call's own `isCurrent` checks, minus
	 * any request's cancellation. False once the lane is revoked, for good.
	 */
	readonly isCurrent: () => boolean;
}

/** One `tools/call` as the lane forwards it: the tool name and freshly decoded arguments only. */
export interface NativeMcpLaneToolCall {
	readonly name: string;
	readonly arguments: Record<string, unknown>;
}

/**
 * The trusted owner delegate behind one manager's native MCP lanes (#682). It is
 * explicitly injected — this manager implements no tool, no authorization, and no
 * persistence — and it is reached ONLY after the manager proved the call's
 * {@linkcode NativeMcpLaneContext}. It follows {@linkcode NativeMcpToolEndpoint}
 * semantics: `listTools` is side-effect free, and `callTool` answers `undefined`
 * for a name it does not expose.
 */
export interface NativeMcpLaneDelegate {
	/** Resume a proved attached Claude owner's saved work without inventing a tool call. */
	restoreAttachedClaude?(context: NativeMcpLaneContext): Promise<void>;
	listTools(context: NativeMcpLaneContext): Promise<readonly NativeMcpToolDescriptor[]>;
	callTool(context: NativeMcpLaneContext, call: NativeMcpLaneToolCall): Promise<NativeMcpCallToolResult | undefined>;
	/**
	 * OPTIONAL (#682): whether the exact owner currently serving this proved
	 * context, right now, has the delivery-gated tools (Watch) configured and would
	 * expose them in discovery except that this run has no current delivery
	 * sender yet. Synchronous and side-effect free: it acquires, prepares, sends,
	 * and admits nothing, and is read only for discovery metadata, never for a
	 * call. Absence, a throw, or anything but `true` means no.
	 */
	discoveryAwaitsDeliverySender?(context: NativeMcpLaneContext): boolean;
}

/**
 * The OPTIONAL trusted owner dependency that turns on this manager's native MCP
 * lane (#682). Absence is every existing manager: no MCP registration, no
 * `nativeMcp` launch option, no artifact, and no change to any launch.
 */
export interface NativeMcpLaneOwner {
	/** The broker registrar; structurally `NativeMcpStatusBroker.registerNativeMcpSource`. */
	readonly registrar: NativeMcpSourceRegistrar;
	/** Keep hosted Claude transport separate from its authenticated conversation scope. */
	readonly claudeContinuity?: true;
	readonly codexContinuity?: true;
	/**
	 * The trusted owning host's stable, persisted MCP server name. This manager
	 * neither generates nor stores it; it only validates it once at construction and
	 * forwards it verbatim in each armed launch request.
	 */
	readonly serverName: string;
	/** The trusted tool delegate every proved lane call reaches. */
	readonly delegate: NativeMcpLaneDelegate;
	/**
	 * OPTIONAL fixed discovery catalog (#682): the canonical metadata (name,
	 * description, input schema) of the tools the trusted host genuinely configured
	 * for this manager's launches, precomputed by the host. It is validated and copied
	 * at construction and answered verbatim by `tools/list` while a current lane has
	 * not yet bound a conversation. It is metadata only: it never reaches the
	 * delegate, creates no authority, and admits no call — every `tools/call` still
	 * requires the lane's current conversation proof, and a revoked or replaced lane
	 * answers neither path. Once the lane binds, `tools/list` goes to the delegate
	 * exactly as without it. Absence keeps the pre-proof refusal.
	 */
	readonly preProofTools?: readonly NativeMcpToolDescriptor[];
	/**
	 * OPTIONAL second fixed discovery catalog (#682): the canonical metadata of the
	 * managed-outcome delivery tools the trusted host configured, precomputed by the
	 * host. It requires {@linkcode preProofTools}, shares no name with it, and is
	 * validated and copied at construction by the same rules. Its entries are appended
	 * to the metadata-only answers {@linkcode preProofTools} already gives — pre-proof
	 * discovery and a proved Claude `/clear` successor's discovery — ONLY while this
	 * exact run kept its lane and still holds its own verified delivery receipt (a
	 * kept Claude inbox compatibility receipt, the exact owned Codex callback
	 * receipt, or, on the Codex handshake seam, its owned backend's supported
	 * handshake version for the current relay generation). For an owned Codex run
	 * holding that receipt or that seam's proof, it is also appended to a bound
	 * lane's proved delegate answer during the
	 * candidate-thread startup window (bound to candidate thread A, root not yet
	 * bound by A's first successful turn), and only to an answer that still names
	 * the whole baseline and no delivery tool, while the delegate's
	 * `discoveryAwaitsDeliverySender` affirms, fresh, that the exact owner still
	 * has Watch configured and lacks only its sender. It is metadata only: it never reaches the delegate, creates no
	 * authority, and admits no call; every `tools/call` is authorized exactly as
	 * without it. Absence leaves discovery exactly as without it.
	 */
	readonly deliveryTools?: readonly NativeMcpToolDescriptor[];
	/**
	 * OPTIONAL managed activity projection (#682): the trusted owner's view of the
	 * canonical managed activity census of each exact lane run it holds. Absence
	 * keeps every row exactly as without it. See
	 * {@linkcode NativeMcpLaneActivity}.
	 */
	readonly activity?: NativeMcpLaneActivity;
}

/**
 * One exact lane run's managed task contribution (#682), as the trusted owner
 * currently knows it from its controller's canonical census.
 *
 * - `none`: this run holds no managed work the owner could still account for
 *   (never held, or every handoff completed cleanly), or its first read is still
 *   on the way; the row stays native-only.
 * - `unknown`: managed work may exist but its count is not proved right now
 *   (restore failed, census incomplete, or a handoff unresolved or failed). The
 *   row's combined task count is unknown, never zero.
 * - `known`: a verified census count for this exact run.
 */
export type NativeMcpLaneActivityContribution =
	| { readonly status: "none" }
	| { readonly status: "unknown" }
	| { readonly status: "known"; readonly count: number };

/**
 * The trusted owner's managed activity view (#682). It keeps no counter of its
 * own: every value is the last fresh read of the owning controller's census.
 */
export interface NativeMcpLaneActivity {
	/** Synchronous and side-effect free: the contribution of exactly this run object. */
	contributionFor(run: NativeMcpLaneRunScope): NativeMcpLaneActivityContribution;
	/**
	 * Observe contribution transitions; the listener receives the exact run whose
	 * contribution may have changed and re-reads it. Returns the unsubscribe.
	 */
	subscribe(listener: (run: NativeMcpLaneRunScope) => void): () => void;
	/**
	 * #824 OPTIONAL: one FRESH read of exactly this run object's contribution from the
	 * owning controller's canonical census, taken now (not the last published value).
	 * `none` only for a run positively holding no managed work; any pending, settling,
	 * incomplete, failed, superseded, or retiring read is `unknown`. Never rejects.
	 */
	readCurrent?(run: NativeMcpLaneRunScope): Promise<NativeMcpLaneActivityContribution>;
	/** #1209 OPTIONAL: this run's tasks whose landing conflict holds its parent review. */
	landingConflicts?(run: NativeMcpLaneRunScope): readonly string[];
}

/**
 * One host-supplied native status OBSERVER for exactly one owned provider run.
 *
 * It is the only shape through which provider knowledge can reach a row: the
 * manager forwards the broker's already-authenticated, already-sanitized hook
 * events and closed failures to it, and reads back only complete
 * {@linkcode NativeStatusObservation} values through the run's own status
 * capture. It is not a status registration and it never becomes one — no Pi
 * bootstrap, broker reporter namespace, native conversation tuple, startup
 * payload, or ownership count exists on this path — and nothing
 * here can mark a process settled, synthesize an exit, or change a stop decision.
 *
 * The OBSERVER (not the manager) owns its own session/prompt/read-generation
 * fences: a recoverable data gap is reported as a fresh all-unknown snapshot, and
 * stale internal callbacks are refused inside the source. The manager only retires
 * the whole run, which invalidates the run's capture for good.
 */
export interface NativeStatusObserver {
	/**
	 * This actual source's own static applicability declaration. It is a statement
	 * about what THIS observer can report, never a value the manager may guess: an
	 * observer that declares nothing leaves the row on the legacy unknown path.
	 */
	readonly support?: NativeStatusSupportMap;
	/**
	 * One authenticated, sanitized hook event for this run's own backend.
	 * `reconfirmRootStartIdentity` is set only for a root `SessionStart` of a
	 * continuity lane's own provider conversation after its end or on resume
	 * (#839): a proved start of the conversation the owner already holds then
	 * re-confirms it during this dispatch.
	 */
	acceptHook(event: NativeHookEvent, reconfirmRootStartIdentity?: boolean): void;
	/** One closed failure report from this run's own authenticated relay. */
	acceptFailure(failure: NativeHookFailure): void;
	/**
	 * Optional: an authenticated hook the manager refused before this observer could
	 * see it. It can only withdraw a claim that was waiting for another hook.
	 */
	noteRefusedHook?(event: NativeHookEvent): void;
	/** Display-only Claude metadata using this observer's independently proved root. */
	acceptClaudeStatusLine?(observation: ClaudeStatusLineObservation): void;
	/** Current Claude statusLine model for this exact proved provider visit. */
	currentPeerModel?(conversationId: string, lossAt?: number): string | undefined;
	/**
	 * Optional: retire THIS observer's own internal callbacks and generations. It is
	 * called before {@linkcode NativeStatusObserver.dispose} when present. The
	 * manager's authoritative retirement stays what it always was — invalidating the
	 * run's status capture — so an observer without this hook behaves identically.
	 */
	invalidate?(): void;
	/**
	 * Optional: state the baseline this source can state for a native run the HOST
	 * itself launched. It is called once, synchronously, when this run's status
	 * capture is already bound to the exact live PTY handle and incarnation and no
	 * input has been sent to the child — the source therefore does not have to wait
	 * for a provider hook to know the run started idle with nothing pending. A
	 * source that cannot state a launch-time baseline omits this hook and keeps
	 * today's all-unknown-until-first-observation behaviour, and a source that can
	 * still refuses the claim if it has already observed work.
	 */
	observeOwnedStartup?(): void;
	/**
	 * Optional (issue #277 owning-manager slice): the ONE private statement that this
	 * run's backend is a genuinely OWNED Codex backend, carrying the identity and
	 * endpoint of THIS lease plus the private observer-bearer accessor
	 * ({@linkcode NativeOwnedCodexBackendObservationSource}).
	 *
	 * It is called at most once for a run, synchronously, after this run's status
	 * capture is already bound to the exact live TUI PTY handle and incarnation and
	 * BEFORE {@linkcode NativeStatusObserver.observeOwnedStartup} is offered, so a
	 * source can qualify its ownership claim before it states any baseline. An
	 * observer that omits this hook keeps today's behavior unchanged, and a source
	 * that arrives after activation is offered the same one delivery if the run, its
	 * backend, and its capture are still the current ones.
	 *
	 * The manager draws no conclusion from it: this callback creates no registration,
	 * no connection, no status value, and no ownership. A throw retires this run's
	 * observation path only — never the backend, its child, or its artifacts — and it
	 * never reports the observer's message anywhere.
	 */
	observeOwnedCodexBackend?(source: NativeOwnedCodexBackendObservationSource): void;
	/** #903: the current exact binding's live workspace proof, with read-only refresh authority. */
	readOwnedCodexNameProof?(
		source: NativeOwnedCodexBackendObservationSource,
		threadId: string,
		connectionId: string,
		selection: number,
	): NativeCodexLiveNameProof | undefined;
	/**
	 * The current exact binding's positive workspace match from the observer's own
	 * fresh root read, for this relay connection generation and selection only.
	 */
	readOwnedCodexWorkspaceProof?(
		source: NativeOwnedCodexBackendObservationSource,
		threadId: string,
		connectionId: string,
		selection: number,
		/** The idle callback route: also require positive provider idle and no pending input. */
		requireIdle: boolean,
	): boolean;
	/**
	 * Optional: this run's background work for one review request, established now
	 * for exactly that conversation. `undefined` only when this source cannot answer at
	 * all; evidence it had and lost is a `null` side. It publishes nothing by itself.
	 */
	readReviewBackground?(request: NativeReviewBackgroundRequest): Promise<NativeReviewBackgroundReading | undefined>;
	/** Check one queued Claude prompt against the current run's bound root transcript. */
	confirmQueuedReviewPrompt?(sessionId: string, previousId: string, nextId: string, prompt: string): Promise<boolean>;
	/** Retire this observer. Idempotent; it never signals or waits on the child. */
	dispose(): void;
}

/** Everything the owner's observer factory is allowed to know about one run. */
export interface NativeStatusObserverContext {
	/** The owner row id this observer belongs to; descriptive, never a lookup key. */
	readonly rowId: string;
	/** The row's own recorded backend. */
	readonly backend: NativeCliBackend;
	/**
	 * Deliver one COMPLETE observation of what this observer knows right now.
	 * Before this run's status capture exists — and after the run is retired — this
	 * claims nothing: it returns a rejection, never queues, retries, or replays.
	 */
	emit(observation: NativeStatusObservation): NativeStatusSubmitResult;
	/**
	 * Owner-private: this row's canonical workspace. The production manager always
	 * supplies it; it is optional only for direct callers of an observer factory.
	 */
	readonly workspace?: string;
	/**
	 * Owner-private: the exact admitted restart restoration conversation UUID,
	 * present only for a row created with a resume intent. It is an expectation to
	 * prove, never a proof.
	 */
	readonly resumeConversationId?: string;
	/**
	 * Owner-private IDENTITY channel (issue #277 restart restoration), separate from
	 * {@linkcode NativeStatusObserverContext.emit}: report the exact provider
	 * conversation UUID this source has positively proved is the run's CURRENT
	 * conversation, or an EXPLICIT `null` when a previously proved identity was
	 * lost while the run is live. A source must not report `null` merely because it
	 * has no proof yet, and an unknown busy/input/count status is never an identity
	 * loss. It is not a status value and proves nothing about persistence, idleness,
	 * input, or counts.
	 *
	 * The manager accepts it only through the same exact run fences as `emit`
	 * (current record and run, activated capture, same live PTY handle, process
	 * incarnation, and observer generation); before activation and after retirement
	 * it returns `false` and never queues, retries, or replays. A malformed id is
	 * refused. For a restoring row, until the expected id itself is proved, any other
	 * id is refused and an explicit `null` changes nothing. `true` means the identity
	 * was accepted.
	 */
	readonly emitConversationIdentity?: (conversationId: string | null) => boolean;
	/**
	 * Owner-private TITLE channel (issue #690), separate from
	 * {@linkcode NativeStatusObserverContext.emit} and from
	 * {@linkcode NativeStatusObserverContext.emitConversationIdentity}: report one
	 * actual provider conversation title the source positively read for one exact
	 * conversation it already proved and this owner accepted, or an explicit `null`
	 * when that conversation positively has no title any more. It is never a prompt,
	 * a summary, a first line, terminal text, or anything the host invented.
	 *
	 * The manager accepts it only under the same exact run fences as
	 * {@linkcode NativeStatusObserverContext.emitConversationIdentity}, and only for
	 * the conversation this row currently has proved and live: a title for another,
	 * unproved, or superseded conversation is refused.
	 * The accepted value is EPHEMERAL: it is never persisted, never becomes the
	 * roster's remembered display name, and is withdrawn when the conversation it was
	 * proved for is rebound or lost. `true` means the title was accepted.
	 */
	readonly emitConversationTitle?: (conversationId: string, title: string | null) => boolean;
	/**
	 * #736 owner-private root TOOL-ACTIVITY channel of an owned Codex run: one rooted
	 * tool item of the exact bound root thread was seen starting, with the relay's
	 * closed tool category. The manager forwards it only to this exact run's own
	 * automatic review lane, as actual tool activity for the review gate (#754:
	 * activity, never a write classification). It carries no argument, result,
	 * path, or text, and it is fire-and-forget.
	 */
	readonly emitRootToolActivity?: (threadId: string, category: string) => void;
	/**
	 * #682 owner-private, per-dispatch verdict channel: report, SYNCHRONOUSLY during
	 * the `acceptHook` dispatch of that very event, that one authenticated root
	 * `PreToolUse` of the conversation this row has proved and live was accepted as
	 * current root tool work (not refused as stale). It names that event's own
	 * `tool_use_id` and `tool_name`. The manager honors it only inside the matching
	 * dispatch, as evidence for its own one-use MCP correlation after a proved Claude
	 * `/clear`; outside one it changes nothing. `true` means it matched that dispatch.
	 */
	readonly emitRootToolRequest?: (conversationId: string, toolUseId: string, toolName: string) => boolean;
	/**
	 * #682 owner-private, NEGATIVE-only notification: the source admitted a
	 * same-session root boundary that reset its transcript scope without a new
	 * identity or `SessionStart`. The manager only discards the current post-clear
	 * successor's unconsumed correlations for that conversation; it never binds a
	 * scope or admits a call.
	 */
	readonly emitRootTranscriptRebound?: (conversationId: string) => void;
	/**
	 * Owner-private LIVE NAME SCOPE channel (#903): a hosted Codex source reports
	 * here whenever the exact live selection its read proof describes may have
	 * changed — its first mint once the identity it belongs to was accepted, a
	 * renewed proof, or a withdrawal. It carries nothing, asks for nothing, and is
	 * deliberately separate from {@linkcode NativeStatusObserverContext.emit}: the
	 * owner re-reads its own proof and gives the row its ordinary notice ONLY if the
	 * published ephemeral selection token actually moved, so a proof-only change is
	 * never lost to a status snapshot that deduplicated as identical. It states no
	 * status, identity, title, or provider value, and changes nothing on a row whose
	 * token is already what it should be.
	 */
	readonly notifyNativeNameScope?: () => void;
}

/**
 * The owner-supplied factory of one status observer per owned hosted run. It is
 * called only for a native CLI row this host armed, before that row's child
 * spawns, with the exact row id and backend and the run's own `emit` seam. It may
 * resolve asynchronously; an observer that arrives after its run was retired is
 * disposed and never bound, and can never write anything.
 */
export type NativeStatusObserverFactory = (
	context: NativeStatusObserverContext,
) => NativeStatusObserver | Promise<NativeStatusObserver>;

/**
 * #682: the trusted, owner-only view of ONE bound native Claude inbox for later wake
 * composition. It is never a view, wire, roster, status, or log shape. The
 * capability is the sender module's opaque branded handle (its hook token lives in a
 * private store and never serializes); it re-proves `isCurrent` on every send. The
 * same frozen object is returned for the life of one binding, and a fresh one for any
 * later binding, so an owner may key binding-scoped state to its identity.
 */
/**
 * #822: a diagnostic label for a missing callback sender, from
 * {@linkcode InstanceManager.nativeClaudeInboxSenderLoss} or
 * {@linkcode InstanceManager.nativeCodexCallbackSenderLoss}. `reason` is a short
 * fixed kebab-case code; `lostAt` (epoch milliseconds) is present only when the
 * manager recorded when the binding ended. Never a fence or a delivery claim.
 */
export interface NativeCallbackSenderLoss {
	readonly reason: string;
	readonly lostAt?: number;
}

export type { NativeCallbackDeliveryState } from "./native-callback-delivery-state";

export interface NativeClaudeInboxSender {
	/** The exact conversation (Claude `session_id`) this inbox was proved for. */
	readonly conversationId: string;
	/** Opaque send capability for the sender module's `sendClaudeInboxMessage`; holds no readable secret. */
	readonly capability: ClaudeInboxSendCapability;
	/**
	 * Synchronous, side-effect-free re-proof of the same record, run, live PTY handle,
	 * process incarnation, observer generation, backend, canonical workspace, binding,
	 * and live accepted conversation. False once the binding is invalidated, for good.
	 */
	readonly isCurrent: () => boolean;
}

export interface InstanceManagerOptions {
	/** Map a runtime row to its one existing local durable slot, when available. */
	readonly claudeAttachSlot?: (rowId: string) => string | undefined;
	/** Already-built gate package root (owning dist/src/index.js). */
	packageRoot: string;
	/** Pi executable (already resolved and version-probed by resolveNativePi). */
	piExecutable: string;
	/** Per-instance status registrar (the future broker); rows are registered before spawn. */
	statusRegistrar: StatusRegistrar;
  /** Native setup is the production/default mode; false requires explicit test injection. */
  nativeSetup?: boolean;
  /** Structural setup preparer (legacy option name retained for compatibility). */
  profileRegistry?: ProfilePreparer;
	/** Native pi arguments snapshotted at construction and forwarded verbatim to each launch. */
	args?: readonly string[];
	/** Environment snapshotted at construction (or from process.env); caller originals are never mutated. */
	env?: NodeJS.ProcessEnv;
	/** Initial geometry shared by instances (default 80x24). */
	cols?: number;
	/** Initial geometry shared by instances (default 80x24). */
	rows?: number;
	/** Kitty keyboard flags support passed through to each terminal surface. */
	getSupportedKeyboardFlags?: () => number;
	/** Optional manager-wide graphics budget shared by every owned terminal surface. */
	graphicsBudget?: TerminalGraphicsBudget;
	/** Called with an instance id whenever that row changed (frontend hook). */
	onChange?: (instanceId: string) => void;
	/**
	 * The sidebar's own status classification, for the application log only. The
	 * host injects it so the log states what the card shows without this module
	 * loading the UI; absent, the log states the row's lifecycle instead.
	 */
	applicationStatus?: (view: NativeInstanceView) => ApplicationState;
	/**
	 * Bounded xterm diagnostics from one row's terminal surface (#428), after
	 * its parse step. Payload-free of child bytes; exceptions are contained.
	 */
	onTerminalDiagnostic?: (instanceId: string, event: TerminalDiagnosticEvent) => void;
	/**
	 * Host routing for one verified native clipboard request captured on a row
	 * (#466). The manager forwards only the exact current row's live, unstopped
	 * request whose native conversation tuple still matches; the event and its
	 * encoded payload are never logged, rendered, or retained by this module.
	 */
	onNativeClipboard?: (instanceId: string, event: NativeClipboardEvent) => void;
	/**
	 * The owner-local route of one captured hosted provider TEXT copy, reached only
	 * when this manager's own last accepted input on that exact child incarnation was
	 * owner-local input. It carries no Pi conversation tuple, so it is deliberately a
	 * separate callback: the existing native Pi route stays exactly as it was and can
	 * never be fed a provider copy, and this route can never be fed a Pi copy. The
	 * host still owes its own live row, focus, display, and coverage proof before any
	 * clipboard request leaves it.
	 */
	onNativeCliClipboard?: (instanceId: string, event: NativeCliClipboardEvent) => void;
	/** Host-owned routing for reporter requests; the parent id is supplied by the manager, never by model input. */
	onSpawnRequest?: (parentInstanceId: string, request: SessionSpawnInput) => Promise<SessionSpawnOutcome>;
	/**
	 * Host-owned routing for ROUTED reporter requests (`host`/`kind` selectors).
	 * Supplying it is what makes each new registration advertise routed support.
	 * The parent id comes from the manager, and `parentStillCurrent` re-proves on
	 * every call that this exact parent registration is still live and current,
	 * so a host can fence a submission it is about to send.
	 */
	onRoutedSpawnRequest?: (
		parentInstanceId: string,
		request: SessionSpawnInput,
		parentStillCurrent: () => boolean,
	) => Promise<SessionSpawnOutcome>;
	/**
	 * The host's explicit declaration that {@link onRoutedSpawnRequest} honors the
	 * SessionSpawn `createWorkspace` option (issue #493). Only `true`, and only
	 * beside a routed handler, makes each registration declare it, so a child's
	 * bootstrap advertises creation support only when it is real. Absent or
	 * `false`: a creation request is refused before anything is staged or sent.
	 */
	routedSpawnCreateWorkspace?: boolean;
	/** Explicit declaration of the nested clone mode, in addition to directory creation. */
	routedSpawnCloneWorkspace?: boolean;
	/**
	 * The host's explicit declaration (#682) that {@link onRoutedSpawnRequest}
	 * re-reads its `parentStillCurrent` at the last admission of its OWN-HOST
	 * create (a request with no `host`), after any awaited eligibility wait and in
	 * the same synchronous stretch as the row the create posts. Only `true`, and
	 * only beside a routed handler, opens own-host SessionSpawn and own-host
	 * SessionHosts kinds to a native MCP lane. Absent or `false` (fail closed): a
	 * native lane's host-omitted request is refused before the handler runs and
	 * its inspection reports no own-host kind, while paired routing and discovery
	 * are unchanged. Pi registrations are unaffected either way.
	 */
	routedSpawnOwnHostParentProof?: boolean;
	/**
	 * Host-owned read-only SessionHosts discovery for one child registration.
	 * Forwarded to a registration ONLY together with
	 * {@link onRoutedSpawnRequest} (discovery without routed spawn would describe
	 * choices the child could never use), which is what makes that registration's
	 * bootstrap advertise discovery. The parent id comes from the manager, and
	 * `parentStillCurrent` re-proves on every call that this exact parent
	 * registration is still live and current; a parent that is not is refused
	 * before the handler runs. The handler only observes: it must not connect,
	 * pair, regrant, spawn, select, or focus anything.
	 */
	onSessionHostsRequest?: (
		parentInstanceId: string,
		context: SessionHostsRequestContext,
		parentStillCurrent: () => boolean,
	) => Promise<SessionHostsSnapshot>;
	/**
	 * #1020: OPTIONAL host-owned factory of the SessionPeers / SessionSend
	 * messaging client of one row. Supplying it is what lets a Pi registration
	 * carry {@linkcode InstanceStatusHandlers.messaging} and a native lane
	 * capability carry `messaging`. The host decides which rows are eligible
	 * top-level sessions — workers and subagents are permanently excluded — and
	 * the manager supplies `current`, which re-proves on every use the exact
	 * live registration (Pi) or the exact in-flight proved lane call (native).
	 * A factory that throws answers nothing for that row. Absence is every
	 * existing manager: no Pi messaging and no native peer capability.
	 */
	sessionMessaging?: (rowId: string, current: () => boolean) => SessionPeerClient;
	/** Current hypothetical-visible sidebar title width; captured per row as advisory presentation metadata. */
	getSidebarTitleColumns?: () => number;
	/** PTY factory; defaults to the pinned real @lydell/node-pty (lazily loaded). */
	ptyFactory?: PtyFactory;
	/**
	 * Host-injected launch provider for the native CLI backends (issue 277). It is
	 * required only when a row is created with a native backend; a manager without
	 * it keeps every existing Pi behavior and refuses a native creation before it
	 * posts a row. The manager never composes, repairs, or extends what the
	 * provider returns beyond validating it, and it never injects its own
	 * bootstrap, preload, startup-payload, or title environment into a native
	 * child.
	 */
	nativeCliLaunch?: NativeCliLaunch;
	/**
	 * OPTIONAL owner-supplied native status hook registrar
	 * (issue #277 native status owner slice). It is the broker's own
	 * `registerNativeHookSource` shape, and it is used for one thing only: issuing
	 * one launch's fresh native hook bootstrap BEFORE that launch's provider child
	 * exists, so the bootstrap can be handed to {@linkcode NativeCliLaunchRequest}
	 * and the row's own authenticated events can come back. It is never called for a
	 * Pi row, never called after a spawn, and never called when no observer factory
	 * was supplied. Absence (with no factory) is every existing manager and every
	 * existing launch: no registration, no hook option, no artifact, and every
	 * provider field on the row stays truthfully unknown.
	 */
	nativeHookRegistrar?: NativeHookSourceRegistrar;
	/**
	 * OPTIONAL owner-supplied factory of the per-run native status OBSERVER. It
	 * supplies the only reader of the row's hook events and the only writer of
	 * native status observations, and it is called only together with
	 * {@linkcode InstanceManagerOptions.nativeHookRegistrar}. Absence means no
	 * observer, no registration, and no observation path at all.
	 */
	nativeStatusObserverFactory?: NativeStatusObserverFactory;
	/**
	 * OPTIONAL trusted native MCP lane owner (#682). It requires the
	 * {@linkcode InstanceManagerOptions.nativeHookRegistrar}/{@linkcode
	 * InstanceManagerOptions.nativeStatusObserverFactory} pair, because a lane call
	 * is admitted only for the conversation that run's own observer proved. When
	 * present, each observed local native launch registers one broker MCP source
	 * BEFORE its child exists and forwards its bootstrap and the injected server name
	 * as {@linkcode NativeCliLaunchRequest.nativeMcp}. A registrar that throws or
	 * answers unusably, and a provider that declines or ignores the option, leave the
	 * launch exactly as it would otherwise be, with the lane revoked.
	 */
	nativeMcpLane?: NativeMcpLaneOwner;
	/**
	 * OPTIONAL trusted-host factory of one automatic review lane per observed native
	 * run (#736, default OFF in every host that does not pass it). It requires the
	 * {@linkcode InstanceManagerOptions.nativeHookRegistrar}/
	 * {@linkcode InstanceManagerOptions.nativeStatusObserverFactory} pair and a
	 * registrar that also provides `registerNativeReviewSource`, because the lane's
	 * only transport is the broker's separate review family on that same endpoint.
	 *
	 * When present, an armed Claude run registers ONE broker review source BEFORE its
	 * child exists, gains this family's own child-environment marker and one extra
	 * review-only plugin directory on its launch, and forwards that run's turn-review
	 * requests and root tool activity to the handle its factory returned. The factory
	 * answering `undefined` (the host's own per-backend opt-in is off) or throwing
	 * means no lane: no registration, no hook, and every launch byte for byte as it
	 * was. Any lane failure — directory, factory, registration, or launch preparation —
	 * degrades to no lane and NEVER retires the run's status source or fails the
	 * launch. Absent is every existing manager and launch.
	 */
	nativeReviewLane?: NativeReviewLaneOwner;
	/**
	 * OPTIONAL explicit trusted-host opt-in (#682, default false) that binds a native
	 * Claude inbox send capability to a verified local Claude run. It is a
	 * construction-time property of this manager, never a user setting, wire field, or
	 * peer claim, and it requires the {@linkcode InstanceManagerOptions.nativeHookRegistrar}/
	 * {@linkcode InstanceManagerOptions.nativeStatusObserverFactory} pair.
	 *
	 * When true, each observed Claude launch asks its provider for the
	 * `claudeInboxCompatibility` receipt and registers the broker's existing
	 * `onClaudeInboxAnnouncement` owner callback. A capability exists only after ALL
	 * of: a `verified` receipt with a supported version; an authenticated root
	 * `SessionStart` of this exact run whose identity its current observer positively
	 * emitted, and this manager accepted, during that same dispatch (a silent return
	 * is never acceptance), whose provider `cwd` is the row's canonical workspace; the
	 * announcement of that same
	 * session; and a canonical, current-user-owned Unix socket endpoint (on macOS:
	 * the ACL-aware Darwin endpoint proof, run against that same binding). It is read
	 * only through {@linkcode InstanceManager.nativeClaudeInboxSender}; nothing is
	 * sent, routed, persisted, logged, or published by this manager. Absent or false
	 * is every existing manager and launch, byte for byte.
	 */
	nativeClaudeInbox?: boolean;
	/**
	 * #682: OPTIONAL scope of {@linkcode nativeClaudeInbox} to managed runs. When
	 * `true` (it requires `nativeClaudeInbox: true` and a `nativeMcpLane`), a Claude
	 * run asks for its compatibility receipt only when its own MCP lane registered,
	 * the provider is told to decline it without probing unless that launch's MCP
	 * option was prepared, and the run's inbox slot is revoked whenever its lane was
	 * not kept after the launch outcome. Absent or false keeps the standalone opt-in
	 * exactly as before.
	 */
	nativeClaudeInboxRequiresMcpLane?: boolean;
	/**
	 * OPTIONAL owner-supplied factory of one owned Codex backend process per owned
	 * Codex run (issue #277 owning-manager slice). It is consulted ONLY for a launch
	 * whose descriptor carries a {@linkcode NativeCliLaunchDescriptor.ownedCodex}
	 * plan, which only a provider constructed in owned mode produces; with that plan
	 * present and no factory here, the row is refused before any child of any kind
	 * exists, because a half-honored owned launch (a TUI attached to nothing owned)
	 * is exactly the substitution this path refuses.
	 *
	 * Absence is every existing host and every existing launch: no backend, no
	 * endpoint, no bearer, and no change to a Pi, Claude, or ordinary Codex row.
	 */
	ownedCodexBackendFactory?: OwnedCodexBackendFactory;
	/**
	 * #682 (Codex callback): OPTIONAL trusted-host opt-in to canonical managed
	 * outcome delivery into each owned Codex run's own root thread. It requires a
	 * `nativeMcpLane` and an `ownedCodexBackendFactory`. A Codex row whose MCP lane
	 * registered asks its provider for a version receipt; only a `verified`
	 * supported receipt, beside a kept lane and an owned plan, lets
	 * {@linkcode InstanceManager.nativeCodexCallbackSender} answer for that run.
	 * Absent or false keeps every launch and row exactly as before.
	 */
	nativeCodexCallback?: boolean;
	/**
	 * #682 (Codex callback): OPTIONAL candidate seam, OFF in every production host
	 * (no host passes it). It requires `nativeCodexCallback`. A run whose provider
	 * declined the version receipt ONLY as `unsupported-platform` (no bounded
	 * `--version` runner exists there), with the launcher's `handshakeEligible`
	 * marker confirming every non-platform check passed (default target with no
	 * configured command, args, or env; owned plan; MCP relay prepared on the owned
	 * backend), may instead be proved by its owned backend's
	 * own handshake version: the stable version the exact authenticated backend
	 * returned to the genuine TUI's `initialize` on this lease's relay, read from
	 * the lease's callback facts reader for the CURRENT relay generation and bound
	 * root thread. No process is run, no connection is opened, and nothing is
	 * written for it. Until that proof names this lane's exact bound conversation
	 * with a supported version, the run has no sender, admits no Watch call, and its
	 * proved discovery lists no Watch. Only the metadata-only pre-proof catalog of a
	 * lane that never bound may append Watch earlier, from the same backend's
	 * supported handshake version for the row's CURRENT relay generation (no root
	 * needed, as a Codex client may list once at startup) — the counterpart of the
	 * Linux launch receipt, which equally needs no root. Likewise, a lane already
	 * bound to the lease's published CANDIDATE thread whose root is not yet bound
	 * may have Watch appended to the owner's own proved answer from that same
	 * proof, re-proved after the owner answered; it still has no sender and admits
	 * no Watch call until the root binds. The Linux probe receipt path needs no
	 * handshake: its retained verified receipt is its version evidence for the
	 * same candidate-window append (Watch parity only), with its sender unchanged.
	 */
	nativeCodexCallbackHandshakeVersion?: boolean;
}

/**
 * #682 (Codex callback): the trusted, owner-only sender of ONE owned Codex run's
 * canonical managed outcomes to its exact bound root thread. It is never a view,
 * wire, roster, status, or log shape and carries no lease, endpoint, or bearer.
 * The same frozen object is returned for the life of one lane scope, so an owner
 * may key run-scoped state to its identity; an in-session successor root (#839)
 * opens a new scope and proves its own sender.
 */
export interface NativeCodexCallbackSender {
	/** The bound provider conversation (the owned root thread id). */
	readonly conversationId: string;
	/** The exact owned backend lease this sender writes to; never reused by a successor. */
	readonly leaseId: string;
	readonly generation: number;
	/** The verified supported Codex CLI version of this launch's own receipt. */
	readonly version: string;
	/**
	 * Synchronous, side-effect-free re-proof of the same record, run, lane, live PTY
	 * incarnation, bound conversation, exact ready owned backend (not stopping or
	 * ended, root facts not withdrawn), receipt, and callback facts naming the same
	 * root thread. False for good once any of them falls. #911: also false while
	 * that relay generation cannot prove the root has no open server operator-input
	 * request (approval, elicitation, or tool user input); that one fence lifts
	 * again only on the TUI's own matched reply on the same relay generation (input
	 * a closed generation left unresolved keeps the root fenced until the owned
	 * backend ends), and it is re-proved at every transport write edge, so a sender
	 * captured earlier writes nothing meanwhile.
	 */
	readonly isCurrent: () => boolean;
	/**
	 * One attempt through the landed transport and composer, re-proved at the write
	 * edge. Never rejects, never retries; `signal` adds the caller's cancellation to
	 * the lane's own revocation.
	 * `extraCurrent` is an OPTIONAL caller-private extra fence consulted at every
	 * pre-write and write-edge proof of one attempt — used by #1020 peer delivery
	 * to re-prove the row's human-input guard immediately before the write. A
	 * callback that passes nothing is fenced exactly as before.
	 */
	readonly deliver: (request: {
		readonly clientUserMessageId: string;
		readonly text: string;
		readonly signal?: AbortSignal;
		readonly extraCurrent?: () => boolean;
	}) => Promise<NativeCodexManagedDeliveryResult>;
}

/**
 * #911: whether the exact relay generation behind `facts` positively proves no
 * server operator-input request (approval, elicitation, or tool user input) is
 * open or unprovable on the bound root. A reader without the read, a throw, a
 * proof for another root or generation, `pending`, and `unknown` are all false:
 * absence never grants authority, and no observer status is consulted.
 */
function codexServerInputClear(
	reader: NativeCodexTuiRootCallbackFactsReader,
	facts: { readonly threadId: string; readonly runId: string },
): boolean {
	try {
		if (typeof reader.callbackServerInput !== "function") return false;
		const proof: unknown = reader.callbackServerInput();
		if (proof === null || typeof proof !== "object") return false;
		const { threadId, runId, serverInput } = proof as { threadId?: unknown; runId?: unknown; serverInput?: unknown };
		return serverInput === "none" && threadId === facts.threadId && runId === facts.runId;
	} catch {
		return false;
	}
}

/** #1060: whether the user's own interrupt is the proved reason `facts` say stopped. Diagnostics only. */
function codexUserInterruptProved(
	reader: NativeCodexTuiRootCallbackFactsReader,
	facts: { readonly threadId: string; readonly runId: string },
): boolean {
	try {
		const proof = reader.callbackUserInterrupt?.();
		return proof?.threadId === facts.threadId && proof.runId === facts.runId;
	} catch {
		return false;
	}
}

export interface ShutdownOptions {
	/** Shared grace window for public shutdown request and POSIX SIGTERM fallback (default 8000 ms). */
	graceMs?: number;
	/** Confirmation window after forced owned-handle escalation (default 2000 ms). */
	killMs?: number;
}

/** Truthful outcome: forced = owned-handle force escalation was attempted; remaining = never confirmed exit. */
export interface ShutdownResult {
	readonly forcedIds: readonly string[];
	readonly remainingIds: readonly string[];
}

interface ManagedInstance {
	id: string;
	/**
	 * True only once THIS row's own asynchronous launch has positively
	 * finished. Initialized before any await and finalized in create()'s
	 * finally, so it distinguishes a completed, already-released failed launch
	 * from a row whose preparation or spawn is still in flight. It is never
	 * inferred from a missing PTY handle, a sibling's state, a status count, or
	 * the global create set.
	 */
	launchSettled: boolean;
	/**
	 * The row's display label. A Pi row's label is the last authenticated native
	 * conversation name (or a placeholder until one is observed). A native CLI
	 * row's label is the bounded display projection of this row's observed current
	 * provider title, or the stable provider label when none is known.
	 */
	label: string;
	nativeSession: SessionHostNativeSession | null;
	lastNativeSession?: SessionHostNativeSession;
	workspace: string;
	agentDir: string;
	lifecycle: InstanceLifecycle;
	/** Monotonic start of this row, for logged durations only. */
	readonly createdAtMs: number;
	/** What the application log last stated for this row; no other code reads it. */
	loggedStatus?: { readonly agent: ApplicationState; readonly input: ApplicationState | undefined };
	/**
	 * The creation's explicit backend, or undefined for an unrecorded (Pi) row.
	 * Only ever `claude`/`codex` here: a Pi row keeps the unchanged launch path and
	 * needs no second marker.
	 */
	backend?: SessionBackend;
	/**
	 * Native CLI rows only: the exact launch-target id this row was launched with —
	 * the explicit operator target, or the backend's default target id. Owner-private
	 * restart identity; never in a view, wire frame, status value, or log.
	 */
	nativeCliTarget?: string;
	/**
	 * Native CLI rows only: the admitted restart restoration intent this row was
	 * created with. Immutable for the row; owner-private.
	 */
	nativeResumeConversationId?: string;
	claudeAttachLaunchId?: string;
	claudeAttachRouting?: NativeClaudeHostedRoute;
	claudeAttachMcpProved?: true;
	claudeDaemonForeground?: ClaudeAttachmentForegroundStatus;
	/**
	 * Native CLI rows only: the last exact provider conversation UUID this host may
	 * durably remember for the row — the admitted resume intent until proof, then the
	 * last positively proved identity. It survives the child's exit, a stop, and an
	 * observer's retirement; only an accepted explicit live withdrawal clears it.
	 * Owner-private: never a Pi `sessionId`, status value, view field, or log line.
	 */
	nativeConversationId?: string;
	/**
	 * True once this row's own live run proved a conversation. A restoring or
	 * fresh named run has an exact initial conversation expectation.
	 */
	nativeConversationConfirmed?: boolean;
	/**
	 * True while a positively proved identity is active in the current live run; only
	 * then can an explicit `null` withdraw it.
	 */
	nativeConversationLive?: boolean;
	/**
	 * Native CLI rows only: this launch's owned file-backed startup prompt (issue
	 * #493). Created synchronously by this manager before the provider runs, so it
	 * is never hidden inside a pending provider promise. Its files stay until no
	 * child of this launch can still read them: the launch was abandoned before any
	 * child existed, or the child actually exited (and any required owned reader
	 * positively settled) and no owned Codex backend of this launch is unsettled.
	 */
	nativeInitialPrompt?: OwnedNativeInitialPrompt;
	/** This fresh named Codex launch may have created a provider thread, even after settlement. */
	nativeNamedStartupMayHaveCreatedThread?: true;
	/**
	 * Native CLI rows only: the one actual provider conversation title this row's own
	 * live source positively proved for its CURRENT proved conversation. EPHEMERAL in
	 * the manager: never persisted here, never sent back to the provider, and withdrawn
	 * the moment the conversation it describes is rebound or lost. Only the owner may
	 * read its bounded Claude projection through
	 * {@linkcode InstanceManager.readVerifiedClaudeTitle} for its private, exact-slot
	 * roster fallback. Absent means nothing was observed, which is not a claim that
	 * the provider has no title.
	 */
	nativeConversationTitle?: string;
	/**
	 * #903: the opaque peer selection proof currently published for this row's exact
	 * proved Codex name scope, plus the exact scope it was minted for. Both are
	 * EPHEMERAL and owner-private: never persisted, never part of a stored roster
	 * record or restart identity, never a provider conversation id, and withdrawn the
	 * moment that proof is no longer the row's current one. They exist so repeated
	 * publications of the SAME live scope carry the SAME token while a renewed proof, a
	 * selection or run change, or an away-and-back visit mints a NEW token instead of
	 * handing out the old value again.
	 */
	nativeNameSelection?: string;
	/** #903: the exact live scope {@linkcode ManagedInstance.nativeNameSelection} was minted for. */
	nativeNameSelectionScope?: OwnedCodexNameScopeWitness;
	busy: boolean | null;
	pendingInput: boolean | null;
	inputSurface: boolean;
	backgroundTasks: number | null;
	backgroundShells: number | null;
	activeTasks: number | null;
	activeShells: number | null;
	/**
	 * #822: the row's callback-delivery state, degraded or paused. It belongs to the exact MCP
	 * conversation scope that was current when it was set, and is cleared when that
	 * scope ends (a proved /clear, /resume, or Codex successor root) or the run ends.
	 */
	callbackDelivery?: NativeCallbackDeliveryState;
	/** #822: the conversation scope {@link callbackDelivery} belongs to. */
	callbackDeliveryScope?: OwnedNativeMcpLaneScope;
	/** Automatic fresh-census attempt budget for the CURRENT unknown episode. */
	activityRefreshAttempts: number;
	activityRefreshEpisodeOpen: boolean;
	/** Bumped on every accepted status, fencing out-of-date refresh failures. */
	statusRevision: number;
	activity: string[];
	exitCode?: number;
	error?: string;
	claudeRestoreProblem?: NativeClaudeDaemonRestoreError["reason"];
	profile?: PreparedProfile;
	profileReleased: boolean;
	/**
	 * True only once this row's profile admission release positively returned
	 * (or there was none to release). Distinct from profileReleased, which is
	 * only an idempotency latch set before the external call: a throwing release
	 * leaves this false so removal stays fail closed.
	 */
	profileReleaseSettled: boolean;
	/**
	 * Synchronous saved-session creation reservation (issue 323): set before
	 * any await in create() and released only when creation definitively failed
	 * before a child exists or the exact owned PTY actually exited — never on
	 * an acknowledgement, unknown state, or reporter disconnect.
	 */
	savedReservation?: { readonly sessionId: string; readonly file: string };
	/**
	 * Last-observed CURRENT native conversation id, kept privately for
	 * duplicate fencing across status disconnects. Replaced only by a newer
	 * observed binding (native /new or /resume); never a UI badge.
	 */
	knownNativeSessionId?: string;
	/** Fresh current-file observation only; revoked on every unavailable binding/disconnect. */
	currentNativeSessionFile?: string;
	registration?: InstanceStatusRegistration;
	registrationReleased: boolean;
	/**
	 * Identity-checked ownership of the child's staged startup request. Retained
	 * until this row's registration settles (confirmed exit or definite
	 * pre-spawn failure), then discarded before the broker namespace release.
	 */
	startupPayload?: StagedSessionHostPayload;
	/**
	 * True only once this row's registration release positively returned (or
	 * there was none to release). Distinct from registrationReleased, which is
	 * only an idempotency latch set before the external call: a throwing release
	 * leaves this false so removal stays fail closed.
	 */
	registrationReleaseSettled: boolean;
	surface?: TerminalSurface;
	pty?: InstancePty;
	ptyExited: boolean;
	/**
	 * Canonical content geometry of this row (#474): the size its PTY and terminal
	 * surface actually have (or will have at spawn). Only the manager changes it,
	 * through an addressed per-row change or a host-wide resize.
	 */
	cols: number;
	rows: number;
	/** Bumped on every accepted geometry change; stale interaction is fenced on it. */
	geometryRevision: number;
	/**
	 * Sticky per-registration startup-phase fact (issue 389). Set once, only when a
	 * native-setup registration is recorded, and cleared for good at this
	 * registration's first ACCEPTED status (even one with a null tuple), a reporter
	 * disconnect or reconnect, registration release, a stop that closes admission,
	 * the child's exit, and manager stop/disposal. It never reopens within one
	 * process incarnation, and it is never inferred from a missing tuple.
	 */
	startupInputOpen: boolean;
	/**
	 * Owner-private secret of THIS row's current provider-child process incarnation
	 * (issue 277 native remote-input slice). Minted once, right before the owned PTY
	 * is spawned, and never exposed: it appears in no view, no wire frame, no token,
	 * and no log. It is the key material of the `nvcli1` viewer input scope
	 * commitment, so a replacement child — even one with the same row id, workspace,
	 * backend, geometry, and PID after reuse — yields a different token and every
	 * source minted for the old incarnation becomes stale. Cleared at the child's
	 * confirmed exit, which is also when the row stops being an input target.
	 */
	nativeCliIncarnation?: Buffer;
	/**
	 * What THIS hosted provider row's own observer has positively declared about the
	 * sidebar categories it can and cannot report (native status slice). Absence means
	 * no declaration at all, which is the legacy unknown path — never not-applicable.
	 *
	 * It is a capability statement, not an observation: an invalidation, an observer
	 * failure, and the child's own exit all clear the OBSERVED values to unknown while
	 * this declaration stays, because "this backend cannot report background shells"
	 * does not stop being true when the observer loses its footing. It is never
	 * inferred from a missing value, a quiet PTY, or this host's own configuration, and
	 * it carries no observed value of its own.
	 */
	nativeStatusSupport?: NativeStatusSupportMap;
	/**
	 * Private status-observer generation, independent of the input/clipboard run
	 * incarnation. A capture is minted against the value current at mint time, and an
	 * accepted invalidation advances it, which retires every capture of the failed
	 * generation: a callback that was queued before the failure can never write again,
	 * while recovery acquires a fresh capture. Nothing else reads or advances it, and
	 * it never becomes a status registration or a second ownership source.
	 */
	nativeStatusObserverGeneration: number;
	/**
	 * Owner-private routing convention of THIS row's current process incarnation
	 * (issue 277 native text-copy slice, now shared by hosted Pi rows): the most
	 * recent ACTUAL accepted nonempty input forwarded to that PTY, either
	 * owner-local or one viewer's verified input.
	 *
	 * It is set only when bytes really left this manager for that child — never by a
	 * selected form, a refused or rejected request, a received copy request, or a
	 * terminal protocol query/reply — and it is dropped with the incarnation itself.
	 * It states who this manager last typed for, which is a routing choice and NOT
	 * proof of which action caused a later copy; nothing in a child's output can
	 * confirm or change it. Absent means no origin is known, which is a refusal, never
	 * a fallback to some other viewer or the owner.
	 */
	lastInputController?: HostCopyController;
	/**
	 * Monotonic owner ordinal of accepted nonempty input on this incarnation, starting
	 * at 0. Each accepted input takes the next value, and a copy frozen at acceptance
	 * carries the ordinal of the input that established its recipient.
	 */
	lastInputOrdinal: number;
	/** Deliberate keyboard or paste input reached this child, from any surface (#922). */
	userInputSeen?: true;
	/**
	 * The owner-side OPTIONAL native status source of THIS row's current provider
	 * child (issue #277 native status owner slice): the broker registration issued
	 * before the child existed, the host's per-run observer, the one status capture
	 * minted after the spawn, and the private artifacts the launch preparation staged
	 * for them. Absence means this host armed no status source (or this launch
	 * declined to arm one): the row keeps every existing native behavior, and its
	 * provider fields stay truthfully unknown. It is replaced only together with the
	 * row's process incarnation, and retired by stop, removal, exit, spawn failure,
	 * or manager disposal.
	 */
	nativeStatusRun?: OwnedNativeStatusRun;
	/**
	 * The ONE owned Codex backend resource of THIS row's current provider child
	 * (issue #277 owning-manager slice): the lease this manager retains from the
	 * moment its factory answers until that backend's own positive settlement.
	 *
	 * It is ownership of a second process, not a second observation: the row's
	 * `hasLiveProcess`, its removability, and this run's staged private files all
	 * stay closed while it is unsettled, and no other row can reach it. Absence means
	 * this launch carried no owned plan, which is every existing row.
	 */
	nativeCodexBackend?: OwnedNativeCodexBackendResource;
	/**
	 * Per-row owned-backend generation: the value minted for this row's next owned
	 * backend, consumed once per backend. A row owns one backend per process
	 * incarnation, so today this advances at most once per row; it exists so an
	 * identity never depends on a row id alone.
	 */
	nativeCodexBackendGeneration?: number;
	/**
	 * True from the instant a native CLI row exists until its launch settles, i.e. while
	 * no process of this launch can have been created yet. It is what makes that window
	 * stoppable for an owned-capable Codex row, and it is cleared on every launch path so
	 * a settled row is never "cancellable" again.
	 */
	nativeCliLaunchPending?: boolean;
	cloneController?: AbortController;
	cloneFailure?: CloneFailureReason;
	/**
	 * The row-level cancellation notification a confirmed Stop publishes while this row's
	 * launch is still awaiting its provider. The launch races it, exactly as it races the
	 * manager's shutdown notice, so a stopped row is answered immediately and a provider
	 * that answers later can create nothing.
	 */
	launchCancel?: Promise<void>;
	resolveLaunchCancel?: () => void;
	/**
	 * #953: this row's own bounded startup-restore wait, present only for the one
	 * automatic roster restoration whose owner opted in. The launch's per-row race
	 * is not itself a signal the provider's POSIX inventory read can carry, so the
	 * wait owns its cancellation explicitly: a row-level cancellation or a host
	 * shutdown aborts this controller, which stops any further probe and guarantees
	 * a canceled or expired row can never produce a spawn, whatever the race.
	 */
	nativeRestoreWait?: { readonly onWaiting: () => void; readonly onConfigBackoff?: () => void; readonly controller: AbortController };
	/** Spawn admission closes while an idle preflight or confirmed Stop is unresolved. */
	stopAdmissionClosed: boolean;
	sigtermSent: boolean;
	sigkillSent: boolean;
	stopPromise?: Promise<boolean>;
	exitWaiters: (() => void)[];
	dataDisposable?: { dispose(): void };
	exitDisposable?: { dispose(): void };
	readErrorDisposable?: { dispose(): void };
}

/**
 * The manager's own ownership record of one optional native status source for one
 * owned hosted provider run (issue #277 native status owner slice).
 *
 * It is minted BEFORE the provider child exists (so the broker registration can
 * precede the spawn and its bootstrap can travel to the launch provider), bound to
 * the exact live run only after the synchronous spawn stretch, and retired exactly
 * once by the first of: the child's own exit, a stop, the row's removal, a failed
 * spawn, or manager disposal.
 *
 * The owner lifecycle token is this record's own object identity: the row's
 * `nativeStatusRun` slot is the one authority on whether it is current, so every
 * callback, factory answer, and asynchronous continuation re-checks
 * `record.nativeStatusRun === run` (and `retired`). A replacement child, a re-armed
 * row, or a detached row therefore makes anything carrying an older run claim
 * nothing — it is never queued, retried, or replayed, and it can never touch
 * another row.
 */
interface OwnedNativeStatusRun {
	claudeStatusLinePrepared?: true;
	/** Raw observer census; never overwritten by the daemon's row projection. */
	claudeHookPendingInput?: boolean | null;
	/**
	 * #1020 review: the daemon's wait observation FOR THE PEER GUARD, kept
	 * separate from the sidebar projection: a failed or unavailable poll must
	 * not erase an observed approval wait. Pinned to the exact conversation
	 * scope and provider root; a positive wait sticks until the daemon itself
	 * positively clears it (or the scope/root moves).
	 */
	claudeDaemonPeerInput?: {
		readonly scope: OwnedNativeMcpLaneScope;
		readonly providerId: string;
		readonly pendingInput: boolean | null;
	};
	readonly rowId: string;
	readonly backend: NativeCliBackend;
	/** The broker registration issued for THIS launch, or absent if it never armed. */
	registration?: NativeHookRegistration;
	/**
	 * The fresh bootstrap issued for exactly this launch and this backend. It is the
	 * ONLY thing this manager hands to the launch provider through
	 * {@linkcode NativeCliLaunchRequest.nativeHook}; a row with no bootstrap was never
	 * armed, and its provider receives no hook option at all.
	 */
	bootstrap?: NativeHookBootstrap;
	/** The host's observer for this run, once its factory has answered. */
	observer?: NativeStatusObserver;
	/**
	 * The ONE status capture of this run, minted after the spawn from the exact live
	 * PTY handle and process incarnation, and never reminted for this run. Absent
	 * means the run never activated, so nothing it reports can land.
	 */
	capture?: NativeStatusCapture;
	/**
	 * The exact facts the ONE capture above was minted against: this row's live PTY handle
	 * at activation, that incarnation's private key, and the observer generation the
	 * capture closed over. An accepted invalidation retires that generation while leaving
	 * the handle in place, so remembering the three is what lets a later delivery prove its
	 * capture is still the current one instead of merely non-undefined.
	 */
	capturePty?: InstancePty;
	captureIncarnation?: Buffer;
	captureGeneration?: number;
	/**
	 * The private artifacts this launch's hook preparation staged, retained until this
	 * run's own settlement. Absent means nothing was staged (or it was already
	 * released), which is also the case for every declined or unprepared launch.
	 */
	lease?: NativeHookArtifactLease;
	/**
	 * This run's OPTIONAL native MCP lane (#682), armed with the run before the spawn.
	 * Its callbacks retire with the run; it never outlives it.
	 */
	mcpLane?: OwnedNativeMcpLane;
	/**
	 * The private artifacts this launch's MCP preparation staged. Same ownership and
	 * release rule as {@linkcode OwnedNativeStatusRun.lease}: retained until this run's
	 * own settlement (or abandonment), released at most once with it.
	 */
	mcpLease?: NativeMcpArtifactLease;
	/**
	 * This run's OPTIONAL native Claude inbox slot (#682), armed with the run before
	 * the spawn. It is revoked with the run's callbacks and never outlives them.
	 */
	claudeInbox?: OwnedNativeClaudeInbox;
	/**
	 * This run's OPTIONAL automatic review lane (#736), armed with the run before the
	 * spawn. Its coordinator handle and broker registration retire with the run and
	 * never outlive it; its private directory is removed only after the handle's own
	 * disposal settles.
	 */
	reviewLane?: OwnedNativeReviewLane;
	/**
	 * The private artifacts THIS launch's review-hook preparation staged. Same
	 * ownership and release rule as {@linkcode OwnedNativeStatusRun.lease} and
	 * {@linkcode OwnedNativeStatusRun.mcpLease}: retained until this run's own
	 * settlement (or abandonment), released at most once with them.
	 */
	reviewLease?: NativeReviewHookArtifactLease;
	/**
	 * True once THIS launch actually carried the review option to the provider (#736).
	 *
	 * This is a fact about the LAUNCH, not about the lane: a Stop or a shutdown clears
	 * {@linkcode OwnedNativeStatusRun.reviewLane} long before an outstanding provider
	 * answers, and the plugin directory that preparation already staged is still this
	 * launch's to own. Adoption therefore asks this question, never "is the lane still
	 * live?", so a late fulfillment can never strand its staged files.
	 */
	reviewRequested: boolean;
	/**
	 * The required reader settlement of this run's exact PTY handle, when that handle
	 * is a real Windows ConPTY child whose reader this manager owns. A staged artifact
	 * the child was told to read stays while such a reader is still draining, and a
	 * confirmation that never arrives preserves it rather than pretending.
	 */
	readerSettlement?: OwnedConptyReaderSettlement;
	/**
	 * True once this launch is known to be abandoned: NO child of it can ever exist,
	 * which is the only condition under which staged private files may be released
	 * without waiting for a settlement. Retirement of the OBSERVATION SOURCE is not
	 * abandonment — a run whose observer or registration was released can still own a
	 * child that is reading those files.
	 */
	abandoned: boolean;
	/** True once this run's static applicability declaration has been published. */
	supportPublished: boolean;
	/** True once this run is retired: no callback, observer, or capture may act. */
	retired: boolean;
	/** True once this run's status capture has been minted. */
	activated: boolean;
	/** True once this run's staged artifacts were released (or none existed). */
	artifactsReleased: boolean;
	/**
	 * #1217: the Claude conversation whose own ordinary root `SessionEnd` arrived. The
	 * observer keeps that id as the restart identity, so the row still holds it; an
	 * identity accepted later clears this. Only review recovery reads it.
	 */
	endedClaudeConversationId?: string;
}

/**
 * The manager's record of one run's automatic review lane (#736). Its object
 * identity is its lifecycle token: the run's `reviewLane` slot and `retired` decide
 * whether anything of it may act. Retirement is terminal — the broker registration
 * is released, the coordinator handle is disposed exactly once, and the lane's
 * private directory is removed only after that disposal settles.
 *
 * The lane owns no conversation binding, no tool authority, no queue, and no retry:
 * it is the lifetime wrapper around ONE host-provided coordinator.
 */
interface OwnedNativeReviewLane {
	/** The host-provided coordinator for exactly this run. */
	readonly handle: NativeReviewCoordinatorHandle;
	/** The broker's review-family registration of THIS launch, until retirement. */
	registration?: NativeReviewRegistration;
	/**
	 * The broker's bootstrap for this lane, ONLY once this module fully parsed it and
	 * proved it names this exact row and backend. The launch request reads this value and
	 * never the raw registration's, so a foreign or malformed registration can never reach
	 * a provider or a relay.
	 */
	bootstrap?: NativeReviewBootstrap;
	/**
	 * The private directory this lane was armed under, with the ownership proof that
	 * lets it be removed once this lane is disposed and nothing else.
	 */
	readonly checkpoint: OwnedNativeReviewDirectory;
	/**
	 * Owned Codex only: this host's STABLE review-hook directory
	 * (`<state dir>/native-review/codex-hook`), where the one shim the trusted Codex
	 * hook definition names is kept. It is shared by every Codex row of this host and
	 * deliberately outlives every lane — the definition Codex trusted names its path —
	 * so a lane never removes it.
	 */
	codexHookDirectory?: string;
	/** This opted-in lane's launch prepared its owned Codex review hook. */
	codexEvidencePrepared?: true;
	/** Revoked synchronously when this lane loses its exact status capture. */
	captureLifetime?: AbortController;
	/** This lane's launch staged the private Claude observation hooks. */
	claudeEvidencePrepared?: true;
	/** Presentation only; not authority to review. */
	reviewRequestObserved?: true;
	/** True once retirement began: no later request, activity note, or second dispose. */
	retired: boolean;
}

/**
 * One directory of a review lane's chain, recorded as what it IS rather than as where
 * it is named: `lstat`'s device and inode, captured the moment this manager accepted
 * the directory. A path can be made to point anywhere; an identity cannot.
 */
interface OwnedNativeReviewDirectoryIdentity {
	readonly path: string;
	readonly dev: bigint;
	readonly ino: bigint;
}

/**
 * One review lane's private directory plus the recorded identity of every directory it
 * stands inside, OUTERMOST FIRST and always exactly four levels: the canonical Pi agent
 * directory, the session-host state directory it directly contains, this feature's
 * `native-review` root, and this lane's leaf. The leaf is both the last entry of the
 * chain and {@linkcode OwnedNativeReviewDirectory.path}.
 *
 * The chain starts at the agent directory on purpose. A chain that started lower down
 * would still match in every recorded inode after the whole agent tree was moved and its
 * former path replaced by a link to the moved original — and removal would then recurse
 * THROUGH that link into a tree this manager never created.
 *
 * `sentinel` is the second, independent half of the proof. A filesystem may hand a
 * freshly created directory the device and inode of one that was just deleted — verified
 * on this host's own tmpfs — so an identity match alone cannot tell "still ours" from
 * "deleted and recreated under the same name". The sentinel is a file only this manager
 * could have created there, at a name no other writer can guess, and its own recorded
 * identity answers the question the inode cannot.
 */
interface OwnedNativeReviewDirectory {
	readonly path: string;
	readonly chain: readonly OwnedNativeReviewDirectoryIdentity[];
	readonly sentinel: OwnedNativeReviewDirectoryIdentity;
}

/**
 * One launch's review checkpoint directory — and, for a Codex launch, its
 * stable hook directory — prepared ASYNCHRONOUSLY by the launch path before
 * the unchanged synchronous arming (#1055), and carried into it so the arming
 * uses it instead of creating a directory synchronously. The records are the
 * same ownership records the synchronous creation produced; nothing about
 * their content, identity rules, or removal changes.
 */
type PreparedNativeReviewCheckpoint = {
	readonly checkpoint: OwnedNativeReviewDirectory;
	readonly codexHookDirectory?: OwnedNativeReviewDirectoryIdentity;
	/**
	 * Set by the synchronous arming when it took responsibility for this
	 * checkpoint — by arming the lane with it, by a contained decline that
	 * removes it, or by a retirement whose removal is tracked — so the launch
	 * path never removes it a second time or earlier than that removal. It
	 * lives on the prepared object rather than on the run because the arming
	 * can consume the checkpoint and still return no run (a throwing observer
	 * factory retires the run, and with it the lane, through the tracked path).
	 */
	consumed: boolean;
};

/**
 * The manager's record of one run's native MCP lane (#682). The lane's object
 * identity is its lifecycle token: the run's `mcpLane` slot, the run's own fences,
 * and `revoked` decide whether a call may reach the owner delegate. Revocation is
 * terminal — the broker registration is released, in-flight calls are aborted, and
 * no rebinding, retry, or replay exists.
 *
 * The lane is the ONE authenticated transport of its launch; the conversation it
 * serves is a separate {@linkcode OwnedNativeMcpLaneScope}. Only a proved Claude
 * conversation replacement — a `/clear` or a `/resume` (#839) — replaces that scope
 * without revoking the transport (see {@linkcode NativeMcpClearTransition}). Every
 * other conversation change, loss, or unproved transition revokes the whole lane as
 * before.
 */
interface OwnedNativeMcpLane {
	readonly claudeContinuity?: ClaudeMcpContinuity;
	/** The row's canonical workspace when the lane was armed; re-proved on every call. */
	readonly workspace: string;
	/** Aborted once at revocation. */
	readonly controller: AbortController;
	/** The broker registration of THIS launch, until revocation. */
	registration?: NativeMcpRegistration;
	/**
	 * #911: withdraws this launch's staged Codex startup catalog (the adopted
	 * lease's `withdrawStartupCatalog`), called once at revocation.
	 */
	withdrawStartupCatalog?: () => void;
	/**
	 * True for a Codex lane: its relay and conversation live in the run's OWNED
	 * app-server backend, so a live TUI alone proves nothing and the exact ready
	 * backend that was current at binding must still be running.
	 */
	readonly requiresOwnedBackend: boolean;
	readonly codexContinuity?: true;
	/** The exact owned backend captured when the lane bound; re-proved on every call. */
	ownedBackend?: OwnedNativeCodexBackendResource;
	/**
	 * The lane's current conversation scope: set once from the first accepted proof,
	 * and replaced only by the successor of a proved Claude `/clear` or `/resume`, or
	 * (#839) of an owned Codex relay's in-session successor root.
	 */
	scope?: OwnedNativeMcpLaneScope;
	/** True once any scope was opened; the pre-proof catalog never answers after that. */
	everBound: boolean;
	/**
	 * Every conversation any scope of this lane ever served, for the transport's whole
	 * lifetime: a clear may never reopen one of them (a `/resume` may, #839). Bounded; a
	 * replacement that would exceed the bound is not recovered.
	 */
	readonly retiredConversations: Set<string>;
	/**
	 * #839: when (monotonic, {@linkcode nativeMcpClearNow}) each served conversation's
	 * newest scope ended; a `/resume` back to it is quarantined from that moment.
	 * Bounded by {@linkcode retiredConversations}.
	 */
	readonly conversationEndedAt: Map<string, number>;
	/**
	 * Every tool-use id a post-clear correlation of this lane ever recorded, consumed,
	 * or invalidated, for the transport's whole lifetime: none is ever admitted again.
	 * Bounded; reaching the bound revokes the lane rather than forgetting any.
	 */
	readonly spentToolUseIds: Set<string>;
	/** The root `PreToolUse` being dispatched to the observer right now, if any. */
	toolDispatch?: NativeMcpToolDispatch;
	/**
	 * Present only between an accepted root `SessionEnd(reason=clear|resume)` of the
	 * current scope and the exact successor `SessionStart` that opens the next, or
	 * (#839) during a start-only successor's own `SessionStart` dispatch. While present
	 * the lane has NO current scope, so every request is refused.
	 */
	clear?: NativeMcpClearTransition;
	/**
	 * #839: present only on a Codex lane between the identity loss that ended its
	 * current scope because the owned TUI relay re-armed on an in-session successor
	 * root (`/new`, an exact `/resume`, or `/fork`) and the successor's own validated
	 * identity. While present the lane has NO current scope, so every request is
	 * refused; the next identity either opens the successor scope or revokes.
	 */
	codexSuccessor?: { readonly afterSelection: number };
	revoked: boolean;
}

/**
 * One conversation scope of a native MCP lane (#682). Its object identity is the
 * scope's lifecycle token: a call admitted under it stays current only while it is
 * still the lane's scope and has not ended. Ending is terminal for the scope.
 */
interface OwnedNativeMcpLaneScope {
	/** The one provider conversation this scope serves. */
	readonly conversationId: string;
	/** Aborted once when this scope ends (a proved replacement, or the lane's revocation). */
	readonly controller: AbortController;
	/**
	 * The scope's one exact-run object, created at its first proved call and handed to
	 * every later call of this scope unchanged; a successor scope gets a new one.
	 */
	runScope?: NativeMcpLaneRunScope;
	/**
	 * Present only for a scope opened by a proved Claude `/clear` or `/resume`: every `tools/call`
	 * must consume one exact correlation recorded from this conversation's own
	 * authenticated root `PreToolUse`, and discovery is metadata-only.
	 */
	readonly successor?: NativeMcpClearSuccessor;
	/**
	 * #1020: a FIRST (pre-clear) scope's one-use correlations for the two peer
	 * tools only — recorded exactly like a successor's, from this conversation's
	 * own root `PreToolUse` edges the observer positively accepted, and consumed
	 * by the matching `tools/call` before the delegate. Absent means none; every
	 * other tool's first-scope admission is unchanged.
	 */
	firstScope?: Map<string, NativeMcpClearCorrelation>;
	/**
	 * For a successor scope: the broker's opaque identity of the ONE authenticated
	 * relay connection that was live across the replacement. The scope is current only
	 * while that exact connection still is.
	 */
	readonly connection?: object;
	/**
	 * #839: on a Codex lane, the owned TUI relay's selection epoch whose candidate or
	 * root this scope serves. A scope without one is never followed to a successor.
	 */
	readonly codexSelection?: number;
	readonly codexInitialConnection?: string;
	/** A rebound suspends peer delivery until a root start proves the replacement.
	 * Object identity fences pending operations even on a later return to the original. */
	claudePeerTranscript?: { readonly key: string } | null;
	ended: boolean;
}

interface ClaudeMcpContinuity {
	/** The actual Claude UUID can change on Agents view continuation; the owner scope does not. */
	providerId?: string;
	transcript?: {
		readonly path: string;
		readonly since: number;
		readonly identity?: { readonly dev: bigint; readonly ino: bigint };
		/** #911 Windows only: the pinned pre-fork witness, the transcript's proved handle identity. */
		readonly windowsIdentity?: WindowsClaudeTranscriptIdentity;
	};
	readonly armedAt: number;
	readonly forks: Map<string, ClaudeMcpFork>;
	readonly spent: Map<string, number>;
	readonly logicalIds: Map<string, string>;
	promoting?: ClaudeMcpFork;
	/** A real conversation end stops admission; transport stays available for a new start. */
	end?: { readonly reason?: string; readonly relayAt?: number; readonly promptId?: string };
	startRelayAt?: number;
	lastAttachInbox?: { readonly sessionId: string; readonly socketPath: string; readonly hookToken: string };
	monitoringDaemon?: true;
	/**
	 * #911 Windows only, fixed when the lane is armed: the bookkeeping of the optional
	 * pinned pre-fork transcript witness — its captures, the identity and fork epochs a
	 * continuation read must span, and the successors refused while nothing was bound.
	 * The witness, its captures, and pending forks are invalidated by every identity or
	 * transcript change the lane sees. POSIX continuity never sets it and keeps its
	 * behavior unchanged.
	 */
	readonly windows?: ClaudeMcpWindowsWitness;
}

/** #911: the Windows-only pre-fork witness bookkeeping of one continuity lane. */
interface ClaudeMcpWindowsWitness {
	/**
	 * The current witness capture: its bounded attempt budget, whether one proof is
	 * running, and the fork epoch of a positively admitted dispatch that asked for
	 * another attempt meanwhile. Replaced or cleared to invalidate it.
	 */
	capture?: { attempts: number; running: boolean; againEpoch?: number };
	/** Bumped on every observed live identity loss; a fork proof must span none. */
	identityEpoch: number;
	/**
	 * Bumped by every fork candidate the lane sees: a capture (or a queued retry)
	 * begun before a fork arrived is never a pre-fork proof.
	 */
	forkEpoch: number;
	/** The dispatch-local root observer verdict of the hook being dispatched now. */
	dispatch?: { readonly sessionId: unknown; acceptedConversationId?: string };
	/**
	 * Successor UUIDs refused as forks before this lane had a bound predecessor and
	 * its transcript (or after that witness was genuinely invalidated). Never evicted:
	 * a replay of one after a fresh pin is still refused, and once it holds its bound
	 * every later fork is refused.
	 */
	readonly unpinnedSeen: Set<string>;
}

interface ClaudeMcpFork {
	readonly event: NativeHookEvent;
	readonly held: NativeHookEvent[];
	checked?: Promise<void>;
	announcement?: ClaudeInboxAnnouncementCandidate;
	windowsAnnouncement?: WindowsClaudeDaemonInboxAnnouncementCandidate;
}

/** The one-use correlation ledger of a post-clear successor scope (#682). */
interface NativeMcpClearSuccessor {
	/** Unconsumed correlations by provider tool-use id, in insertion order. */
	readonly pending: Map<string, NativeMcpClearCorrelation>;
	/**
	 * #839: for a `/resume` back to a conversation this lane already served, the
	 * earliest relay start ({@linkcode nativeMcpClearNow}'s clock) whose `PreToolUse`
	 * may correlate: the later of the revisit's acceptance and that conversation's
	 * previous scope end plus {@linkcode NATIVE_MCP_REVISIT_QUARANTINE_MS}. An edge
	 * whose relay began earlier, or carries no stamp, may belong to the earlier
	 * activation however late it arrives; it is spent. Absent for every other scope.
	 */
	readonly quarantineUntil?: number;
	/**
	 * #839: for the same revisit, the validated relay start of the accepted root
	 * `SessionStart(source=resume)` that opened it. A root
	 * `SessionEnd(reason=clear|resume)` of this conversation whose relay began
	 * strictly earlier is the earlier activation's own end, delivered late: it is
	 * dropped before the lane or the observer sees it. Absent (no valid start
	 * stamp), no end is ever classified as stale.
	 */
	readonly revisitStartRelayAt?: number;
}

interface NativeMcpClearCorrelation {
	/** The exact bare MCP tool name the authenticated `PreToolUse` named for this server. */
	readonly toolName: string;
	/** The `PreToolUse` event's own `prompt_id`, when it carried one. */
	readonly promptId: string | undefined;
	/** Monotonic deadline after which the correlation is stale. */
	readonly expiresAt: number;
}

/** One root `PreToolUse` in dispatch, and whether the observer positively accepted it. */
interface NativeMcpToolDispatch {
	readonly sessionId: string;
	readonly toolUseId: string;
	readonly toolName: string;
	accepted: boolean;
}

/**
 * A Claude conversation replacement in progress on one lane (#682, #839). Either
 * the accepted first half of a `/clear` or `/resume` — the root
 * `SessionEnd(reason=clear|resume)` of the current scope's own conversation was
 * authenticated and the old scope already ended — or a start-only successor staged
 * during its own root `SessionStart` dispatch, with the old scope ended at that
 * dispatch. Only the exact successor root `SessionStart` that the run's observer
 * accepts may open the next scope; anything else revokes the lane.
 */
interface NativeMcpClearTransition {
	readonly endedConversationId: string;
	/** The broker's identity of the authenticated relay connection live at the end (or start-only start). */
	readonly connection: object;
	/** True only during the `SessionEnd` dispatch itself. */
	endDispatch: boolean;
	/**
	 * True once the observer positively withdrew the ended identity in that dispatch.
	 * A start-only successor (#839) sets it at staging: it has no end half, and with
	 * `endDispatch` false any identity loss during its start dispatch still revokes.
	 */
	endAccepted: boolean;
	/** The successor session id, only during its exact successor `SessionStart` dispatch. */
	startSessionId?: string;
	/**
	 * #839: the successor start's source. A `resume` successor may name a
	 * conversation this lane already served (resuming back); a `clear` successor
	 * must name a conversation it never served.
	 */
	startSource?: "clear" | "resume";
	/** #839: the validated relay start of this exact successor start dispatch, if stamped. */
	startRelayAt?: number;
	/**
	 * #839: the accepted end's reason, which the successor start's source must
	 * match; absent for a start-only successor, which saw no end.
	 */
	readonly endReason?: "clear" | "resume";
}

/**
 * The manager's record of one Claude run's native inbox slot (#682). The slot's
 * object identity is its lifecycle token: the run's `claudeInbox` slot, the run's own
 * fences, and `revoked` decide whether a binding may exist. Revocation is terminal.
 * It never stores the hook token: that stays inside the broker's opaque candidate
 * until the sender module's opaque capability takes it.
 */
interface OwnedNativeClaudeInbox {
	/** The row's canonical workspace when the slot was armed; re-proved on every use. */
	readonly workspace: string;
	/** The exact supported CLI version from this launch's own `verified` receipt. */
	version?: string;
	/**
	 * The root `SessionStart` this run's current observer accepted in the SAME
	 * authenticated dispatch that may carry an announcement. Every routed event or
	 * failure replaces or clears it, and an announcement consumes it.
	 */
	pendingRootStart?: PendingClaudeInboxRootStart;
	/**
	 * Present only while one root `SessionStart` is being dispatched to the observer:
	 * the identity channel records here the conversation it ACCEPTED during that exact
	 * dispatch. That positive emission is the only per-event verdict the observer
	 * gives; a silent return (for example a deduplicated repeat) is never acceptance,
	 * and an identity cached from an earlier event never stands in for it.
	 */
	dispatch?: ClaudeInboxStartDispatch;
	/** The current binding attempt or bound sender, if any. */
	binding?: OwnedNativeClaudeInboxBinding;
	revoked: boolean;
	/**
	 * #822: why and when this slot last ended a binding, for the lost-sender
	 * diagnostic only ({@linkcode InstanceManager.nativeClaudeInboxSenderLoss}).
	 * It labels a loss that already happened; nothing reads it as a fence.
	 */
	lastDrop?: { readonly reason: ClaudeInboxDropReason; readonly at: number };
}

/** #822: the closed set of reasons a Claude inbox binding ends (diagnostic labels only). */
type ClaudeInboxDropReason =
	| "session-end"
	| "root-start-unpaired"
	| "conversation-lost"
	| "conversation-changed"
	| "replaced"
	| "endpoint-unavailable"
	| "sender-create-failed"
	| "revoked"
	| "bind-failed";

interface ClaudeInboxStartDispatch {
	acceptedConversationId?: string;
}

interface PendingClaudeInboxRootStart {
	readonly sessionId: string;
	readonly cwd: string;
	readonly generation: number;
}

interface OwnedNativeClaudeInboxBinding {
	readonly sessionId: string;
	/** Fresh opaque correlation id for this binding; never the row id. */
	readonly launchId: string;
	/** Present once the endpoint was captured and the capability minted. */
	sender?: NativeClaudeInboxSender;
	/** True once dropped; never false again. */
	dropped: boolean;
	/** #1174: aborted when dropped, ending a macOS proof or its fork pause at once. */
	cancel?: AbortController;
}

/**
 * This manager's private record of ONE in-flight proved lane call (#682): the
 * exact record, run, lane, and bound conversation the frozen context was issued
 * for, and that call's own fence. It is keyed by the exact context object this
 * manager issued, so a structurally identical context — copied, forged, or
 * issued by another manager — never finds it, and it is dropped when the call
 * settles, so a retained context can never acquire authority later.
 */
interface NativeMcpLaneCallBinding {
	readonly record: ManagedInstance;
	readonly run: OwnedNativeStatusRun;
	readonly lane: OwnedNativeMcpLane;
	/** The exact conversation scope this call was admitted under. */
	readonly scope: OwnedNativeMcpLaneScope;
	readonly conversationId: string;
	/** The exact-run scope handed to this call; the owner identity echoes it. */
	readonly runScope: NativeMcpLaneRunScope;
	/** This call's combined request/lane signal. */
	readonly signal: AbortSignal;
	/** The same re-proof as the issued context's `isCurrent`. */
	readonly isCurrent: () => boolean;
	/** False once the call settled; never true again. */
	active: boolean;
	/**
	 * #1020: whether THIS call carries its backend's root proof — a Codex call
	 * naming its bound root thread, or a Claude call that consumed the
	 * correlation of its own accepted root `PreToolUse` (a successor-scope call
	 * as before, or a first-scope call of one of the two peer tools). Only a
	 * root-proved call's capability may carry the host's peer messaging client;
	 * a subagent's or worker's call never has it.
	 */
	readonly rootProved: boolean;
}

/**
 * The manager's ownership record of one owned Codex backend process (issue #277
 * owning-manager slice).
 *
 * The owner lifecycle token is this record's own object identity: the row's
 * `nativeCodexBackend` slot says whether it is current, and `retired` says whether
 * this manager still expects the run to reach a TUI. Every asynchronous
 * continuation — a readiness answer, a settlement answer, an observer that arrived
 * late — re-checks both, so a retired, replaced, stopped, or disposed run can never
 * spawn or adopt a child.
 *
 * Retirement is a stop INTENT and never a settlement: `settled` is set only by the
 * lease's own positive settlement, which requires that exact child's genuine exit
 * and both captured readers' natural end. An unsettled resource keeps the row live
 * for every authority that asks, however long it takes.
 */
interface OwnedNativeCodexBackendResource {
	readonly rowId: string;
	readonly identity: OwnedCodexBackendLaunchIdentity;
	readonly lease: OwnedCodexBackendLease;
	/** Aborted once at retirement, so a factory that honors it cancels startup too. */
	readonly controller: AbortController;
	/**
	 * Fulfilled once at retirement, for the SAME reason {@linkcode
	 * OwnedNativeCodexBackendResource.controller} exists but for a different consumer:
	 * a stop, removal, or disposal that lands while this backend's readiness is pending
	 * must unblock the launch that is waiting on it. A lease whose banner never arrives
	 * cannot make a stopped row unanswerable, and racing this promise is what turns
	 * "the row was stopped" into a finished launch instead of a hung one.
	 */
	readonly cancel: Promise<void>;
	readonly resolveCancel: () => void;
	/**
	 * The one observation source of this backend, minted from the fulfilled readiness
	 * value and handed to this run's observer as-is. Never published anywhere else.
	 */
	observationSource?: NativeOwnedCodexBackendObservationSource;
	/** Owner-private; never forwarded to the status observer. */
	reviewTurnSignal?: (threadId: string, turnId: string) => AbortSignal | undefined;
	reviewCallbackFacts?: NativeCodexTuiRootCallbackFactsReader["callbackFacts"];
	/** True only after THIS lease's readiness fulfilled. */
	ready: boolean;
	/** True only after THIS lease's own positive settlement. */
	settled: boolean;
	/** True once the single observer delivery happened (or was refused as stale). */
	observationDelivered: boolean;
	/** True once retirement was requested: no TUI of this launch may exist. */
	retired: boolean;
}

export type { NativeCodexNameEdit, NativeCodexNameEditResult } from "./native-codex-name-edit";

interface OwnedCodexNameScope {
	readonly record: ManagedInstance;
	readonly run: OwnedNativeStatusRun;
	readonly observer: NativeStatusObserver;
	readonly resource: OwnedNativeCodexBackendResource;
	readonly threadId: string;
	readonly connectionId: string;
	readonly selection: number;
	readonly proof: NativeCodexLiveNameProof;
}

/**
 * #903: the exact live scope one published peer selection token was minted for, kept
 * privately on the row so a later publication can tell whether it is still THE same
 * proved selection (same token) or a different one (new token). It is the shape of
 * {@linkcode OwnedCodexNameScope} without the row itself, and it is never published,
 * persisted, or compared by anything outside this manager.
 */
interface OwnedCodexNameScopeWitness {
	readonly run: OwnedNativeStatusRun;
	readonly observer: NativeStatusObserver;
	readonly resource: OwnedNativeCodexBackendResource;
	readonly threadId: string;
	readonly connectionId: string;
	readonly selection: number;
	readonly proof: NativeCodexLiveNameProof;
}

/**
 * #682 Windows callback rule: an authenticated hook `cwd` names the row's canonical
 * workspace only when it is an absolute path that RESOLVES to it — the same rule
 * launch admission applies to the child's cwd. No case fold, no relative path; an
 * unresolvable path is refused.
 */
function nativeCwdResolvesToWorkspace(cwd: unknown, workspace: string): boolean {
	try {
		return typeof cwd === "string" && isAbsolute(cwd) && realpathSync(cwd) === workspace;
	} catch {
		return false;
	}
}

/**
 * Reads the native hook preparation outcome a launch provider attached to its own
 * descriptor. Anything unrecognized is `undefined`, which the manager treats as
 * "this launch said nothing": the row keeps its unchanged interactive launch and
 * its truthfully-unknown provider status. A `prepared` outcome is only honored
 * when it carries a usable artifact lease, since that lease is the manager's only
 * route to the private files the child was told to read.
 */
function readNativeHookLaunchOutcome(value: unknown): NativeHookLaunchOutcome | undefined {
	if (!isPlainRecord(value)) {
		return undefined;
	}
	const outcome = value as { readonly nativeHook?: unknown };
	const hook = outcome.nativeHook;
	if (!isPlainRecord(hook) || typeof hook.observation !== "string") {
		return undefined;
	}
	if (hook.observation === "prepared") {
		const lease = hook.lease;
		if (!isPlainRecord(lease) || typeof lease.cleanup !== "function") {
			return undefined;
		}
		return hook as unknown as NativeHookLaunchOutcome;
	}
	if (hook.observation === "unavailable") {
		return hook as unknown as NativeHookLaunchOutcome;
	}
	return undefined;
}

/**
 * Reads the native MCP preparation outcome a launch provider attached to its own
 * descriptor. Anything unrecognized is `undefined`. A `prepared` outcome is only
 * honored when it carries a usable artifact lease.
 */
function readNativeMcpLaunchOutcome(value: unknown): NativeMcpLaunchOutcome | undefined {
	if (!isPlainRecord(value)) {
		return undefined;
	}
	const mcp = (value as { readonly nativeMcp?: unknown }).nativeMcp;
	if (!isPlainRecord(mcp)) {
		return undefined;
	}
	if (mcp.mcp === "prepared") {
		const lease = mcp.lease;
		return isPlainRecord(lease) && typeof lease.cleanup === "function"
			? mcp as unknown as NativeMcpLaunchOutcome
			: undefined;
	}
	return mcp.mcp === "unavailable" ? mcp as unknown as NativeMcpLaunchOutcome : undefined;
}

/**
 * Reads the native review-hook preparation outcome a launch provider attached to its
 * own descriptor (#736). Anything unrecognized is `undefined`, which this manager
 * reads the same way as an explicit refusal: this launch armed no review hook, so the
 * lane is dropped and nothing else about the row changes. A `prepared` outcome is only
 * honored when it carries a usable artifact lease, since that lease is this manager's
 * only route to the private plugin directory the child was told to load.
 */
function readNativeReviewLaunchOutcome(value: unknown): NativeReviewHookLaunchOutcome | undefined {
	if (!isPlainRecord(value)) {
		return undefined;
	}
	const review = (value as { readonly nativeReview?: unknown }).nativeReview;
	if (!isPlainRecord(review)) {
		return undefined;
	}
	if (review.review === "prepared") {
		const lease = review.lease;
		return isPlainRecord(lease) && typeof lease.cleanup === "function"
			? review as unknown as NativeReviewHookLaunchOutcome
			: undefined;
	}
	return review.review === "unavailable" ? review as unknown as NativeReviewHookLaunchOutcome : undefined;
}

/**
 * #682: the minimum Claude CLI version admitted for `/clear` MCP recovery. The
 * sequence was proved end to end on Claude Code 2.1.330 (same MCP stdio
 * connection across `/clear`; authenticated root `SessionEnd(reason=clear, old
 * id)` then root `SessionStart(source=clear, new id)`;
 * `_meta["claudecode/toolUseId"]` equal to the root `PreToolUse` `tool_use_id`
 * before and after the clear). Newer well-formed stable versions are admitted on
 * the assumption that they keep the same sequence, without being separately
 * tested; every other recovery check still applies. A run whose own verified launch receipt names an older,
 * malformed, prerelease, or build-tagged version — or carries none — keeps
 * terminal revocation at `/clear`.
 */
export const NATIVE_MCP_CLAUDE_CLEAR_RECOVERY_MIN_CLI_VERSION = "2.1.330";

/** How long one post-clear `PreToolUse` correlation stays usable (covers a provider approval prompt). */
export const NATIVE_MCP_CLEAR_CORRELATION_TTL_MS = 10 * 60_000;

/** Unconsumed post-clear correlations one scope holds; the oldest is dropped beyond it. */
export const NATIVE_MCP_CLEAR_MAX_PENDING_CORRELATIONS = 16;

/**
 * Spent tool-use ids one lane remembers against replay for its whole transport
 * lifetime. Nothing is ever forgotten: reaching the bound revokes the lane.
 */
export const NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS = 4096;

/**
 * Conversations one lane may have served across clears. A clear that would exceed
 * it is not recovered (the lane is revoked), so no retired id is ever forgotten.
 */
export const NATIVE_MCP_CLEAR_MAX_CONVERSATIONS = 64;

/**
 * #839: how long after a conversation's scope ended a `/resume` back to it grants no
 * calls. Claude's hooks carry no activation identity, so a revisited scope admits a
 * `PreToolUse` only by when its relay began ({@linkcode NativeHookEvent.relayStartedAtMs}),
 * never by when the host processed it: bytes a relay already wrote can outlive the
 * relay. Claude spawns a hook only while its conversation is current and kills it at
 * {@linkcode NATIVE_HOOK_TIMEOUT_SECONDS}, so a relay of the earlier activation began
 * within that limit of the old scope's end; the margin covers host scheduling. A
 * revisit therefore needs a relay that began at or after both that end plus this
 * window and the revisit's own acceptance. Every key spent before stays spent.
 */
export const NATIVE_MCP_REVISIT_QUARANTINE_MS = NATIVE_HOOK_TIMEOUT_SECONDS * 1000 + 10_000;

const CLAUDE_MCP_HANDOFF_MS = 5_000;
const CLAUDE_MCP_MAX_PENDING_FORKS = 4;
/** #911: the bound of the Windows set of successor UUIDs refused while nothing was bound. */
const CLAUDE_MCP_MAX_UNPINNED_SEEN_FORKS = 64;
/** #911: the bounded number of Windows witness proof attempts per capture. */
const CLAUDE_MCP_WINDOWS_CAPTURE_ATTEMPTS = 4;
const CLAUDE_MCP_MAX_HOOK_AGE_MS = 30_000;

/** The lane's clock: the machine-wide monotonic clock its relays stamp with. */
function nativeMcpClearNow(): number {
	return nativeMcpClearClockForTests?.() ?? nativeHookMonotonicMs();
}

/**
 * #682: the exact observed CLI version from one descriptor's `verified` Claude inbox
 * compatibility receipt, or `undefined` for anything else (absent, declined,
 * malformed, or a version below the sender's stable floor).
 */
function readClaudeInboxCompatibilityVersion(value: unknown): string | undefined {
	if (!isPlainRecord(value)) {
		return undefined;
	}
	const outcome = (value as { readonly claudeInboxCompatibility?: unknown }).claudeInboxCompatibility;
	if (!isPlainRecord(outcome) || outcome.compatibility !== "verified") {
		return undefined;
	}
	const version = outcome.version;
	return typeof version === "string" && isClaudeInboxSupportedCliVersion(version) ? version : undefined;
}

/**
 * #682: capture the identity of one announced Claude inbox endpoint, or `undefined`.
 * The path must already be canonical (its realpath is itself), name a Unix socket
 * owned by the current user on a supported platform, and keep the same device/inode
 * across the canonicality check. The sender re-proves this identity and its protected
 * namespace before every send; this capture only pins which endpoint that is. It
 * never connects, never logs, and never throws.
 */
async function captureClaudeInboxEndpoint(socketPath: string): Promise<ClaudeInboxEndpointIdentity | undefined> {
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	if (uid === undefined || !CLAUDE_INBOX_SUPPORTED_PLATFORMS.includes(process.platform)) {
		return undefined;
	}
	try {
		const before = await lstatAsync(socketPath, { bigint: true });
		if (!before.isSocket() || before.uid !== BigInt(uid)) {
			return undefined;
		}
		if (await realpathAsync(socketPath) !== socketPath) {
			return undefined;
		}
		const after = await lstatAsync(socketPath, { bigint: true });
		if (!after.isSocket() || after.uid !== before.uid || after.dev !== before.dev || after.ino !== before.ino) {
			return undefined;
		}
		return { dev: after.dev, ino: after.ino, uid };
	} catch {
		return undefined;
	}
}

/** One launch's owned startup prompt lease and the facts its release depends on. */
interface OwnedNativeInitialPrompt {
	readonly lease: NativeInitialPromptLease;
	/** True once no child of this launch can ever exist. */
	abandoned: boolean;
	/** True once release was decided; the lease's own cleanup runs at most once. */
	released: boolean;
	/** The spawned handle's required owned reader, recorded in the spawn stretch. */
	readerSettlement?: OwnedConptyReaderSettlement;
}

/**
 * Whether this row still owns an owned Codex backend whose settlement is not yet
 * proven. It is the one authority on that question, and it is deliberately not
 * inferred from the row's PTY: the TUI client exiting says nothing about the
 * backend process this manager started, and vice versa.
 */
function ownsUnsettledCodexBackend(record: ManagedInstance): boolean {
	const backend = record.nativeCodexBackend;
	return backend !== undefined && !backend.settled;
}

/**
 * The three answers this manager can have about a descriptor's owned Codex plan, and the
 * distinction is the whole point: **absence** is every ordinary launch (spawn exactly what
 * the provider composed, with no backend, endpoint, or bearer anywhere), while a **present
 * value this manager cannot consume** is a provider that claimed an owned launch and
 * attached something broken to it. Treating the second like the first would spawn the
 * standalone descriptor behind an owned request — the substitution this path exists to
 * refuse — so a malformed plan is refused instead, before either factory is called.
 */
type OwnedCodexPlanReading
	= { readonly state: "absent" }
	| { readonly state: "malformed" }
	| { readonly state: "plan"; readonly plan: NativeCodexOwnedLaunchPlan };

/**
 * Read the owned Codex backend plan a launch provider attached to its own descriptor.
 *
 * Only a plan this module can actually consume counts as one: the two renderers and the
 * backend base environment are what the owned path needs. A field that is not there at all
 * is `absent`; anything else that is present — `null`, a non-object, a partial object, a
 * non-function renderer, or a non-object base environment — is `malformed`. The value is
 * never read further, echoed, or carried anywhere.
 */
function readNativeCodexOwnedPlan(value: unknown): OwnedCodexPlanReading {
	if (!isPlainRecord(value)) {
		return { state: "absent" };
	}
	const plan = (value as { readonly ownedCodex?: unknown }).ownedCodex;
	if (plan === undefined) {
		return { state: "absent" };
	}
	if (!isPlainRecord(plan)
		|| typeof plan.renderBackend !== "function"
		|| typeof plan.renderTui !== "function"
		|| !isPlainRecord(plan.backendEnv)) {
		return { state: "malformed" };
	}
	return { state: "plan", plan: plan as unknown as NativeCodexOwnedLaunchPlan };
}

/**
 * Whether one launch-provider rejection is the provider's OWN typed owned-profile
 * refusal, recognized by its published closed code alone. The exception object is
 * never read further and never carried: this is a routing decision, not a message.
 */
function isOwnedCodexProfileRefusal(error: unknown): boolean {
	return isPlainRecord(error)
		&& (error as { readonly code?: unknown }).code === NATIVE_CODEX_OWNED_PROFILE_UNSUPPORTED_CODE;
}

/**
 * Whether one factory answer is the lease this manager can actually own: the four
 * members this module depends on, and the identity it minted for THIS launch. A
 * lease for another id or generation is a foreign object and is refused before any
 * continuation is attached, so a stale or mis-built answer can never be adopted.
 */
function isUsableOwnedCodexBackendLease(value: unknown, identity: OwnedCodexBackendLaunchIdentity): value is OwnedCodexBackendLease {
	if (!isPlainRecord(value)) {
		return false;
	}
	const lease = value as {
		readonly identity?: unknown;
		readonly readiness?: unknown;
		readonly settlement?: unknown;
		readonly status?: unknown;
		readonly requestStop?: unknown;
	};
	const leaseIdentity = lease.identity;
	return isPlainRecord(leaseIdentity)
		&& leaseIdentity.leaseId === identity.leaseId
		&& leaseIdentity.generation === identity.generation
		&& isThenable(lease.readiness)
		&& isThenable(lease.settlement)
		&& typeof lease.status === "function"
		&& typeof lease.requestStop === "function";
}

/** Whether a value is a promise-like this manager can attach handlers to. */
function isThenable(value: unknown): boolean {
	return (typeof value === "object" && value !== null || typeof value === "function")
		&& typeof (value as { readonly then?: unknown }).then === "function";
}

/**
 * Whether this exact row's owned force escalation was attempted, for the existing
 * `stop().forced` and `shutdown().forcedIds` reports only.
 *
 * Two independent owned handles can be escalated: the row's PTY (`sigkillSent`, whose
 * PTY-only meaning the stop ladder relies on and which this never sets) and the row's
 * own retained backend resource, whose lease reports a sticky force bit immediately
 * before its owned SIGKILL attempt. The resource is this record's one backend slot,
 * so another row's or another incarnation's lease can never contribute. This is
 * historical evidence only — never exit, reader, settlement, or liveness proof.
 */
function ownedForceEscalationAttempted(record: ManagedInstance): boolean {
	return record.sigkillSent || ownedCodexBackendForceEscalationAttempted(record.nativeCodexBackend);
}

/** The backend half of {@linkcode ownedForceEscalationAttempted}: this exact resource's lease bit. */
function ownedCodexBackendForceEscalationAttempted(backend: OwnedNativeCodexBackendResource | undefined): boolean {
	if (backend === undefined) return false;
	let status: unknown;
	try {
		status = backend.lease.status();
	} catch {
		return false;
	}
	return isPlainRecord(status)
		&& (status as { readonly forceEscalationAttempted?: unknown }).forceEscalationAttempted === true;
}

/**
 * Whether one owned backend's OWN lease reports that its process is already stopped,
 * exited, or settled.
 *
 * This is a read of the lease's own observation of its child — never an inference from
 * the row's PTY, which knows nothing about this second process, and never an inference
 * from a stop acknowledgement, a stream close, or a timeout. A lease that cannot answer
 * the question is treated as ended: this manager builds a TUI on, and hands out the
 * private capability of, a backend it can positively see is still there.
 */
function ownedCodexBackendKnownEnded(resource: OwnedNativeCodexBackendResource): boolean {
	let status: OwnedCodexBackendStatus;
	try {
		status = resource.lease.status();
	} catch {
		return true;
	}
	if (!isPlainRecord(status)) {
		return true;
	}
	const facts = status as {
		readonly phase?: unknown;
		readonly settled?: unknown;
		readonly stopRequested?: unknown;
		readonly exitObserved?: unknown;
	};
	return facts.settled === true
		|| facts.exitObserved === true
		|| facts.stopRequested === true
		|| facts.phase === "stopping"
		|| facts.phase === "exited"
		|| facts.phase === "settled";
}

/**
 * Whether one owned Codex backend can still carry a native MCP lane: ready, not
 * retired or settled, and not known by its own lease to be stopping or ended.
 */
function nativeMcpOwnedBackendLive(resource: OwnedNativeCodexBackendResource): boolean {
	return resource.ready && !resource.retired && !resource.settled && !ownedCodexBackendKnownEnded(resource);
}

/**
 * Whether the owned TUI relay withdrew its live root facts. The app-server (and the
 * TUI) can outlive the adopted connection; a withdrawal deliberately preserves the
 * saved restart identity, but it ends any native MCP authority (#682). An
 * unreadable source fails closed.
 */
function nativeMcpCodexRootWithdrawn(resource: OwnedNativeCodexBackendResource): boolean {
	try {
		return resource.observationSource?.tuiRootFacts?.current().phase === "withdrawn";
	} catch {
		return true;
	}
}

function nativeMcpCodexRootReconnecting(resource: OwnedNativeCodexBackendResource | undefined): boolean {
	try {
		return resource?.observationSource?.tuiRootFacts?.current().phase === "reconnecting";
	} catch {
		return false;
	}
}

/**
 * #839: the owned TUI relay's CURRENT named candidate or bound root thread with its
 * in-session selection epoch, or `undefined` when it names none (empty, connected,
 * withdrawn, an unfenced candidate) or is unreadable.
 */
function nativeCodexRootSelection(
	resource: OwnedNativeCodexBackendResource,
): { readonly threadId: string; readonly selection: number; readonly connectionId?: string } | undefined {
	try {
		const snapshot = resource.observationSource?.tuiRootFacts?.current();
		if (snapshot === undefined || snapshot === null || typeof snapshot !== "object") return undefined;
		const threadId = snapshot.phase === "bound"
			? snapshot.rootThreadId
			: snapshot.phase === "candidate" ? snapshot.candidateThreadId : undefined;
		// An absent epoch is the connection's initial root (epoch 0).
		const selection = snapshot.selection ?? 0;
		if (typeof threadId !== "string" || threadId.length === 0
			|| typeof selection !== "number" || !Number.isSafeInteger(selection) || selection < 0) {
			return undefined;
		}
		return { threadId, selection, ...(snapshot.connectionId === undefined ? {} : { connectionId: snapshot.connectionId }) };
	} catch {
		return undefined;
	}
}

/**
 * #682: one owner contribution read, validated. A throw or any malformed value is
 * `unknown` (the run had a lane the owner may hold work for), never `none` or zero.
 */
function readNativeMcpLaneContribution(
	activity: NativeMcpLaneActivity,
	run: NativeMcpLaneRunScope,
): NativeMcpLaneActivityContribution {
	let value: unknown;
	try {
		value = activity.contributionFor(run);
	} catch {
		return { status: "unknown" };
	}
	return validNativeMcpLaneContribution(value);
}

/**
 * #824: one FRESH owner contribution read, validated. An owner without
 * `readCurrent`, a throw, a rejection, or any malformed value is `unknown`.
 */
async function readNativeMcpLaneFreshContribution(
	activity: NativeMcpLaneActivity,
	run: NativeMcpLaneRunScope,
): Promise<NativeMcpLaneActivityContribution> {
	try {
		return validNativeMcpLaneContribution(await activity.readCurrent?.(run));
	} catch {
		return { status: "unknown" };
	}
}

function validNativeMcpLaneContribution(value: unknown): NativeMcpLaneActivityContribution {
	if (typeof value !== "object" || value === null) return { status: "unknown" };
	const { status, count } = value as { status?: unknown; count?: unknown };
	if (status === "none") return { status: "none" };
	if (status === "known" && typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
		return { status: "known", count: count === 0 ? 0 : count };
	}
	return { status: "unknown" };
}

/**
 * Validate and privately copy the owner's fixed pre-proof discovery catalog once,
 * at construction (#682), against the same tool shape the native MCP stdio server
 * accepts from `tools/list`: a dense array of duplicate-free entries of exactly a
 * nonempty `name` of at most {@linkcode NATIVE_MCP_MAX_TOOL_NAME_LENGTH}
 * characters, a JSON-encodable `inputSchema` whose `type` is `"object"`, and an
 * optional string `description`. The schema is copied through JSON, so what is
 * stored is exactly what the broker can encode. Anything else refuses the whole
 * owner, so a catalog that would fail the first `tools/list` never starts.
 */
function copyNativeMcpPreProofTools(
	value: unknown,
	field: "preProofTools" | "deliveryTools" = "preProofTools",
): readonly NativeMcpToolDescriptor[] {
	const invalid = (): Error => new Error(
		`session-host: nativeMcpLane.${field} must be distinct { name, description?, inputSchema } MCP tool descriptors`);
	if (!Array.isArray(value)) {
		throw invalid();
	}
	const names = new Set<string>();
	const tools: NativeMcpToolDescriptor[] = [];
	// An indexed walk, so a sparse hole reads as `undefined` and is refused, never skipped.
	for (let index = 0; index < value.length; index += 1) {
		const entry: unknown = value[index];
		if (!isPlainRecord(entry) || Object.keys(entry).some((key) => key !== "name" && key !== "description" && key !== "inputSchema")
			|| typeof entry.name !== "string" || entry.name.length === 0
			|| entry.name.length > NATIVE_MCP_MAX_TOOL_NAME_LENGTH || names.has(entry.name)
			|| !isPlainRecord(entry.inputSchema)
			|| (entry.description !== undefined && typeof entry.description !== "string")) {
			throw invalid();
		}
		let inputSchema: unknown;
		try {
			// Throws for a cyclic or BigInt-bearing schema the broker could never encode.
			inputSchema = JSON.parse(JSON.stringify(entry.inputSchema));
		} catch {
			throw invalid();
		}
		if (!isPlainRecord(inputSchema) || inputSchema.type !== "object") {
			throw invalid();
		}
		names.add(entry.name);
		tools.push({
			name: entry.name,
			...(entry.description === undefined ? {} : { description: entry.description }),
			inputSchema,
		});
	}
	return Object.freeze(tools);
}

/**
 * Whether one discovery answer fits every native MCP transport leg it crosses
 * (#682), at the worst-case framing of each: the broker -> relay response frame
 * with the largest correlation number, and the relay's stdio `tools/list` result
 * (forwarded under the default stdio limits) with the largest accepted request id.
 * Either leg refuses an oversized list as a whole, so a catalog that fails here
 * would make every receipt-bearing run's discovery fail, baseline included.
 */
function nativeMcpCatalogFitsTransport(tools: readonly NativeMcpToolDescriptor[]): boolean {
	try {
		encodeNativeMcpServerFrame({
			version: 1,
			type: "native_mcp_response",
			seq: Number.MAX_SAFE_INTEGER,
			outcome: "result",
			result: { tools },
		});
	} catch {
		return false;
	}
	// `null` serializes to 4 bytes; the largest accepted id serializes to the id bound.
	const stdioFrameBytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: null, result: { tools } }))
		- 4 + NATIVE_MCP_MAX_REQUEST_ID_BYTES + 1;
	return stdioFrameBytes <= DEFAULT_NATIVE_MCP_STDIO_LIMITS.maxOutboundFrameBytes;
}

/** The lazy loader for the pinned real native PTY implementation. */
interface LoadedNodePty {
	spawn(file: string, args: string[] | string, options: {
		name: string;
		cols: number;
		rows: number;
		cwd: string;
		env: NodeJS.ProcessEnv;
		/**
		 * Windows-only public option of the pinned node-pty: prefer the ConPTY
		 * DLL bundled with the platform package over the host's system ConPTY.
		 */
		useConptyDll?: boolean;
	}): IPty;
}

const nodePtyRequire = createRequire(__filename);
let cachedNodePty: LoadedNodePty | undefined;
let nodePtyLoaderForTests: (() => LoadedNodePty) | undefined;
/** #682 test seam: observes Claude inbox bind attempts; carries no token, path, or row data. */
type ClaudeInboxBindEventForTests = "started" | "bound" | "dropped";
let claudeInboxBindListenerForTests: ((event: ClaudeInboxBindEventForTests) => void) | undefined;
/** #682 test seam: the monotonic clock of post-clear MCP correlations. */
let nativeMcpClearClockForTests: (() => number) | undefined;
/** #911 test seam: the platform a Claude continuity lane is armed for (default: the host's). */
let claudeContinuityPlatformForTests: NodeJS.Platform | undefined;
/**
 * #911 test seam: the Windows pre-fork witness prover and continuation reader
 * (default: the native Windows transcript identity proof and continuation read).
 */
interface ClaudeWindowsWitnessIoForTests {
	readonly prove: typeof proveClaudeTranscriptWindowsIdentity;
	readonly read: typeof readClaudeConversationContinuation;
}
let claudeWindowsWitnessIoForTests: ClaudeWindowsWitnessIoForTests | undefined;
/** #911 test seam: observes Windows pre-fork witness captures; carries no path or row data. */
type ClaudeWitnessEventForTests = "capture-started" | "pinned";
let claudeWitnessListenerForTests: ((event: ClaudeWitnessEventForTests) => void) | undefined;
function noteClaudeWitnessForTests(event: ClaudeWitnessEventForTests): void {
	try {
		claudeWitnessListenerForTests?.(event);
	} catch {
		// A test listener can never affect the witness.
	}
}
function noteClaudeInboxBindForTests(event: ClaudeInboxBindEventForTests): void {
	try {
		claudeInboxBindListenerForTests?.(event);
	} catch {
		// A test listener can never affect the binding.
	}
}

export const __test = Object.freeze({
	setClaudeInboxBindListenerForTests(listener: ((event: ClaudeInboxBindEventForTests) => void) | undefined): void {
		claudeInboxBindListenerForTests = listener;
	},
	setNativeMcpClearClockForTests(now: (() => number) | undefined): void {
		nativeMcpClearClockForTests = now;
	},
	setClaudeContinuityPlatformForTests(platform: NodeJS.Platform | undefined): void {
		claudeContinuityPlatformForTests = platform;
	},
	setClaudeWindowsWitnessIoForTests(io: ClaudeWindowsWitnessIoForTests | undefined): void {
		claudeWindowsWitnessIoForTests = io === undefined ? undefined : Object.freeze({ ...io });
	},
	setClaudeWitnessListenerForTests(listener: ((event: ClaudeWitnessEventForTests) => void) | undefined): void {
		claudeWitnessListenerForTests = listener;
	},
	setShutdownPlatform(platform: NodeJS.Platform | undefined): void {
		shutdownPlatformForTests = platform;
	},
	setNodePtyLoaderForTests(loader: (() => LoadedNodePty) | undefined): void {
		nodePtyLoaderForTests = loader;
		cachedNodePty = undefined;
	},
	setSavedDeletionAdaptersForTests(adapters: SavedDeletionMutationAdapters | undefined): void {
		savedDeletionAdaptersForTests = adapters === undefined ? undefined : Object.freeze({ ...adapters });
	},
});

/**
 * The default PTY factory. Loads the pinned `@lydell/node-pty` module only
 * when an instance actually spawns (never at import time), so a standalone
 * embed can never load the native addon accidentally.
 */
export function createDefaultPtyFactory(): PtyFactory {
	return (descriptor: InstanceSpawnDescriptor): InstancePty => {
		let nodePty = cachedNodePty;
		if (!nodePty) {
			nodePty = nodePtyLoaderForTests?.() ?? nodePtyRequire("@lydell/node-pty") as LoadedNodePty;
			cachedNodePty = nodePty;
		}
		// The pinned implementation satisfies the InstancePty subset
		// structurally (data/exit events, write, resize, kill, pause/resume).
		// A batch child carries the public pre-escaped `CommandLine` string, so
		// the pinned Windows spawn appends it verbatim instead of MSDN-escaping
		// the quotes cmd.exe needs out of an argv array. Every other child keeps
		// the argv form, and POSIX never sees a command line.
		const pty = nodePty.spawn(descriptor.file, descriptor.commandLine ?? descriptor.args, {
			name: "xterm-256color",
			cols: descriptor.cols,
			rows: descriptor.rows,
			cwd: descriptor.cwd,
			env: descriptor.env,
			// Windows-only: explicitly select the ConPTY DLL bundled with the
			// pinned public @lydell/node-pty instead of the host's system ConPTY,
			// so the shipped source path matches the acceptance transport.
			// POSIX options are unchanged, and the deprecated ignored
			// `useConpty` hint is never set.
			...(process.platform === "win32" ? { useConptyDll: true } : {}),
		});
		// #666: on that bundled-ConPTY request the pinned addon leaves its owned
		// conout reader Worker alive after a natural exit, which keeps this host
		// process from settling. Capture the exact reader now, while this factory
		// still holds the handle it just created; the release is triggered only by
		// that same handle's own exit event, and its one confirmation deadline is
		// anchored at that exit inside the existing confirmation window. POSIX
		// spawns never reach this, and the public handle returned below is never
		// wrapped or replaced.
		if (process.platform === "win32") {
			captureOwnedConptyReader(pty, { confirmationWindowMs: DEFAULT_SHUTDOWN_KILL_MS });
		}
		return pty;
	};
}

function validateDimension(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 1 || value > 1000) {
		throw new Error(`session-host: instance ${label} must be a safe integer between 1 and 1000, got ${value}`);
	}
}

function validateShutdownMs(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error(`session-host: shutdown ${label} must be a non-negative safe integer, got ${value}`);
	}
}

/**
 * Owner-private record of the most recent actual accepted input on one hosted
 * child incarnation, of ANY backend. `viewer` carries that viewer's id and the exact
 * scope token its input was verified under, so a later copy re-proves the CURRENT
 * viewer facts instead of trusting a cached destination. `scope` names which
 * host-side scope family that token belongs to, because the family decides which
 * copy route a later capture may use: a hosted provider `nvcli1` token selects the
 * provider copy lane, a Pi conversation `nvs1` token selects the Pi conversation
 * lane, and a Pi `nvst1` STARTUP token names no conversation at all and therefore
 * never receives a copy.
 */
type HostCopyController =
	| { readonly kind: "local"; readonly ordinal: number }
	| {
		readonly kind: "viewer";
		readonly viewerId: string;
		readonly sourceToken: string;
		readonly ordinal: number;
		readonly scope: "native-cli" | "conversation" | "startup";
	};

/** The viewer branch of {@linkcode HostCopyController}, named for reuse. */
type HostCopyViewerController = Extract<HostCopyController, { readonly kind: "viewer" }>;

/**
 * The owner-private capture/submit seam of ONE live hosted provider run (issue 277
 * native text-copy slice), handed to host code that already owns the manager.
 *
 * It is bound to one exact row AND one exact child-process incarnation: the
 * incarnation's private key is captured when the seam is created and re-checked on
 * EVERY submit, so a replaced child, an exited row, a stop, a removed row, or a
 * disposed manager submits nothing, and this object can never address another row.
 * It is not a public clipboard endpoint: it accepts only an already-normalized
 * canonical-base64 UTF-8 text payload, performs no clipboard write itself, chooses
 * no destination beyond this row's own last accepted input, and is never reachable
 * from a peer, a wire frame, or a child.
 */
export interface NativeCliCopyCapture {
	/** Owner row id this seam is bound to; descriptive, never a lookup key. */
	readonly rowId: string;
	/** The row's own recorded backend at binding time. */
	readonly backend: NativeCliBackend;
	/**
	 * Submit one captured TEXT copy through this row's own fences. True means the
	 * copy was handed to exactly one eligible recipient route; false means nothing
	 * was delivered and nothing is queued, retried, or fallen back.
	 */
	submit(encoded: string): boolean;
}

/**
 * The owner-private capture/submit/invalidate seam of ONE live hosted provider
 * run's STATUS (native status slice), handed to host code that already owns the
 * manager — the dependent provider observer adapter that will attach later.
 *
 * It is bound to one exact row AND one exact child-process incarnation, exactly
 * like the row's text-copy seam: the incarnation's private key is captured when
 * the seam is created and re-checked on EVERY call, so a replaced child, an exited
 * or erroring row, a stop in progress, a removed row, or a disposed manager accepts
 * nothing, and this object can never address another row. It is not a status
 * registration: it never mints or impersonates a Pi bootstrap, token, broker
 * namespace, or native conversation tuple, and it changes no Pi
 * bridge, input, or clipboard provenance path. It is never reachable from a peer,
 * a wire frame, or a child.
 *
 * `submit` applies a complete, validated observation of the categories this
 * observer reports; `invalidate` is that observer's honest failure statement — the
 * row's observed values become unknown, never zero, never a stale Ready, while the
 * row's declared capabilities stay truthful. Neither call is queued or retried, and
 * neither ever touches the conservative ownership counts that gate a stop.
 */
export interface NativeStatusCapture {
	/** Owner row id this seam is bound to; descriptive, never a lookup key. */
	readonly rowId: string;
	/** The row's own recorded backend at binding time. */
	readonly backend: NativeCliBackend;
	/**
	 * Submit one complete observation through this row's own fences. A malformed
	 * observation changes nothing; an accepted one replaces the row's observed values
	 * for the categories this contract carries and merges any applicability it declares.
	 * A capture whose observer generation was retired by an accepted invalidation is
	 * refused for good, so a callback the observer queued before its own failure can
	 * never restore anything.
	 */
	submit(observation: NativeStatusObservation): NativeStatusSubmitResult;
	/**
	 * Report that this observer can no longer vouch for what it last submitted. Every
	 * observed value on the row collapses to unknown; the applicability declaration
	 * stays, because a backend's inability to report a category is not a new fact. This
	 * retires the capture's whole generation: recovery acquires a NEW capture from the
	 * manager, and the row itself stays live throughout.
	 */
	invalidate(): NativeStatusSubmitResult;
}

/** Internal viewer record: one surface's facts, its host run identity, and its own sink. */
interface ManagedViewer {
	id: string;
	sessionId: string | undefined;
	cols: number | undefined;
	rows: number | undefined;
	revision: number;
	/**
	 * Immutable identity of the host run that registered this surface, supplied by
	 * that host at registration. Local-only: never published, never chosen by a
	 * caller of a write, and absent for a surface that took part in no input scope.
	 */
	hostRunId?: string;
	/**
	 * Immutable copy destination for copies this surface's own input caused. Required
	 * before the viewer may take input, because this path has no intentional
	 * permanent copy drop. Retired with the record by closeViewer or disposal.
	 */
	nativeClipboardSink?: NativeViewerClipboardSink;
}

function viewerState(viewer: ManagedViewer): SessionViewerState {
	return {
		viewerId: viewer.id,
		sessionId: viewer.sessionId,
		cols: viewer.cols,
		rows: viewer.rows,
		revision: viewer.revision,
	};
}

/** True only for a row a viewer may display: present, launched or launching, and not finished. */
function isViewableRow(record: ManagedInstance | undefined): boolean {
	return record !== undefined && !record.ptyExited && record.lifecycle !== "error";
}

/** Only a well-shaped accepted public response suppresses the POSIX SIGTERM fallback. */
function validShutdownRequest(value: unknown): boolean {
	try {
		if (typeof value !== "object" || value === null) return false;
		const result = value as Partial<StatusShutdownResult>;
		return typeof result.requestId === "string"
			&& result.requestId.length > 0
			&& ["requested", "rejected", "unavailable", "busy", "timeout", "disconnected"].includes(result.status as string)
			&& result.status === "requested";
	} catch {
		// Malformed foreign objects (including throwing getters) fail closed.
		return false;
	}
}

/** Fixed public diagnostics never copy upstream arguments, env, config, or token material. */
const PUBLIC_INSTANCE_ERRORS = {
	launchPreparation: "session-host: instance launch preparation failed",
	codexNamedStartup: "session-host: named Codex startup ended before the TUI could start",
	ptySetup: "session-host: instance PTY setup failed",
	outputParsing: "session-host: instance output parsing failed",
	queryReply: "session-host: instance query reply write failed",
	ptyRead: "session-host: instance PTY read failed",
	ptyResize: "session-host: instance PTY resize failed",
	surfaceResize: "session-host: instance terminal surface resize failed",
	ptyPause: "session-host: instance PTY pause failed",
	ptyResume: "session-host: instance PTY resume failed",
} as const;

type InstanceErrorCode = keyof typeof PUBLIC_INSTANCE_ERRORS;

type ApplicationState = NonNullable<ApplicationEvent["current"]>;
type ApplicationReason = NonNullable<ApplicationEvent["reason"]>;

/** The application log's closed cause for each public row error. */
const LOGGED_ERROR_REASONS: Readonly<Record<InstanceErrorCode, ApplicationReason>> = {
	launchPreparation: "not-ready",
	codexNamedStartup: "not-ready",
	ptySetup: "launch",
	outputParsing: "invalid",
	queryReply: "write-failed",
	ptyRead: "read-failed",
	ptyResize: "runtime",
	surfaceResize: "runtime",
	ptyPause: "backpressure",
	ptyResume: "backpressure",
};

const LOGGED_CLONE_REASONS: Readonly<Record<CloneFailureReason, ApplicationReason>> = {
	destination: "storage",
	git: "transport",
	timeout: "timeout",
	cancelled: "cancelled",
};

const LOGGED_RESTORE_REASONS: Readonly<Record<NativeClaudeDaemonRestoreError["reason"], ApplicationReason>> = {
	"managed-route-unavailable": "unavailable",
	"inventory-unavailable": "read-failed",
	"workspace-mismatch": "invalid",
	"interactive-session-open": "conflict",
	"inventory-cleanup-unconfirmed": "incomplete",
};

/** The input half of a live card's status; a finished row states no input fact. */
function loggedInputState(view: NativeInstanceView): ApplicationState | undefined {
	if (view.lifecycle !== "starting" && view.lifecycle !== "alive") return undefined;
	if (isNativeCategoryUnsupported(view.statusSupport, "input")) return "unsupported";
	if (view.pendingInput === true || view.inputSurface) return "pending";
	return view.pendingInput === false ? "clear" : "unknown";
}

/** Which fact an accepted observation lacked when it left the card unknown. */
function missingStatusFact(view: NativeInstanceView): ApplicationReason {
	if (view.busy === null) return "busy-unknown";
	if (view.pendingInput === null && !isNativeCategoryUnsupported(view.statusSupport, "input")) return "input-unknown";
	return "counts-unknown";
}

/**
 * Size of the owner-private per-incarnation secret of one hosted provider child.
 * It matches the native CLI scope family's minimum key material and is never
 * exported, published, or derived from anything observable about the child.
 */
const NATIVE_CLI_INCARNATION_BYTES = 32;

/** Printable-ASCII bounded identity field shared by every viewer input source fact. */
const VIEWER_FACT_FIELD = /^[\x21-\x7e]{1,128}$/;
const VIEWER_MOUSE_TRACKING_MODES = new Set<string>(["none", "x10", "vt200", "drag", "any"]);
const VIEWER_MOUSE_ENCODINGS = new Set<string>(["default", "sgr", "sgr-pixels"]);
const VIEWER_INPUT_MODE_KEYS = ["kittyFlags", "applicationCursorKeys", "applicationKeypad",
  "bracketedPaste", "mouseTracking", "modifyOtherKeys", "mouseEncoding"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isOrdinal(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Bounded printable-ASCII fact field of an unknown value (never a regex on unknown). */
function isBoundedFactField(value: unknown): boolean {
	return typeof value === "string" && VIEWER_FACT_FIELD.test(value);
}

/** The closed modifyOtherKeys level set, checked without assuming a type. */
function isModifyOtherKeysLevel(value: unknown): boolean {
	return typeof value === "number" && (value === 0 || value === 1 || value === 2);
}

/**
 * Shape check for an expected source handed back by a caller. It validates the
 * closed fact shape only — the manager still compares every field against the
 * current record, so a well-formed forged source is simply stale.
 */
function isViewerInputSource(value: unknown): value is NativeViewerInputSource {
	if (!isPlainRecord(value)
		|| !hasExactKeys(value, [
			"hostRunId", "viewerId", "viewerRevision", "rowId", "nativeSession", "geometry",
			"registrationIdentity", "registrationGeneration", "sourceToken",
		])) {
		return false;
	}
	if (!isBoundedFactField(value.hostRunId)
		|| !isBoundedFactField(value.sourceToken)
		|| !isBoundedFactField(value.rowId)
		|| !isBoundedFactField(value.registrationIdentity)
		|| !isBoundedFactField(value.registrationGeneration)
		|| !isOrdinal(value.viewerRevision)) {
		return false;
	}
	const native = value.nativeSession;
	const geometry = value.geometry;
	if (!isPlainRecord(native) || !hasExactKeys(native, ["sessionId", "epoch"])
		// The conversation identity keeps the protocol's own domain (opaque, bounded in
		// UTF-8 bytes, path-free, control-free, possibly non-ASCII), so a valid
		// conversation is never refused an input source by an extra ASCII-only rule.
		|| !isValidNativeSessionId(native.sessionId)
		|| typeof native.epoch !== "number" || !Number.isSafeInteger(native.epoch) || native.epoch < 1) {
		return false;
	}
	return isViewerInputGeometry(geometry);
}

function isViewerInputGeometry(geometry: unknown): boolean {
	return isPlainRecord(geometry) && hasExactKeys(geometry, ["cols", "rows", "revision"])
		&& typeof geometry.cols === "number" && Number.isSafeInteger(geometry.cols)
		&& geometry.cols >= 1 && geometry.cols <= 1000
		&& typeof geometry.rows === "number" && Number.isSafeInteger(geometry.rows)
		&& geometry.rows >= 1 && geometry.rows <= 1000
		&& isOrdinal(geometry.revision);
}

/**
 * Closed shape check for a startup source: exactly its own keys, an explicit
 * `phase: "startup"`, and no `nativeSession` key at all (a null or fake one fails).
 */
function isViewerStartupInputSource(value: unknown): value is NativeViewerStartupInputSource {
	if (!isPlainRecord(value)
		|| !hasExactKeys(value, [
			"hostRunId", "viewerId", "viewerRevision", "rowId", "phase", "geometry",
			"registrationIdentity", "registrationGeneration", "sourceToken",
		])) {
		return false;
	}
	return value.phase === "startup"
		&& isBoundedFactField(value.hostRunId)
		&& isBoundedFactField(value.sourceToken)
		&& isBoundedFactField(value.rowId)
		&& isBoundedFactField(value.registrationIdentity)
		&& isBoundedFactField(value.registrationGeneration)
		&& isOrdinal(value.viewerRevision)
		&& isViewerInputGeometry(value.geometry);
}

/** Variant-aware shape check for an expected input source handed back by a caller. */
function isAnyViewerInputSource(value: unknown): value is NativeViewerAnyInputSource {
	if (isPlainRecord(value) && Object.hasOwn(value, "phase")) {
		return value.phase === NATIVE_CLI_INPUT_PHASE
			? isViewerNativeCliInputSource(value)
			: isViewerStartupInputSource(value);
	}
	return isViewerInputSource(value);
}

/**
 * Closed shape check for a hosted native CLI source: exactly its own keys, an
 * explicit `phase: "native-cli"`, one of the two closed backends, and no
 * `nativeSession`, `registrationIdentity`, or `registrationGeneration` key at all
 * (a null or fabricated one fails).
 */
function isViewerNativeCliInputSource(value: unknown): value is NativeViewerNativeCliInputSource {
	if (!isPlainRecord(value)
		|| !hasExactKeys(value, [
			"hostRunId", "viewerId", "viewerRevision", "rowId", "phase", "backend", "geometry", "sourceToken",
		])) {
		return false;
	}
	return value.phase === NATIVE_CLI_INPUT_PHASE
		&& isNativeCliBackend(value.backend)
		&& isBoundedFactField(value.hostRunId)
		&& isBoundedFactField(value.sourceToken)
		&& isBoundedFactField(value.rowId)
		&& isOrdinal(value.viewerRevision)
		&& isViewerInputGeometry(value.geometry);
}

/** The closed variant of one input-path source, for the variant-aware comparisons. */
type InputSourceVariant = "startup" | "native-cli" | "conversation";

function sourceVariant(source: NativeViewerAnyInputSource): InputSourceVariant {
	if (isNativeViewerStartupInputSource(source)) return "startup";
	return isNativeViewerNativeCliInputSource(source) ? "native-cli" : "conversation";
}

/**
 * Variant-aware exact equality of two input-path sources. A startup source never
 * equals a conversation source or a hosted native CLI source, and a native CLI
 * source never equals either of the others whatever its other facts say.
 */
function sameAnyViewerInputSource(left: NativeViewerAnyInputSource, right: NativeViewerAnyInputSource): boolean {
	const variant = sourceVariant(left);
	if (variant !== sourceVariant(right)) return false;
	if (variant === "native-cli") {
		const a = left as NativeViewerNativeCliInputSource;
		const b = right as NativeViewerNativeCliInputSource;
		return a.hostRunId === b.hostRunId
			&& a.viewerId === b.viewerId
			&& a.viewerRevision === b.viewerRevision
			&& a.rowId === b.rowId
			&& a.backend === b.backend
			&& a.geometry.cols === b.geometry.cols
			&& a.geometry.rows === b.geometry.rows
			&& a.geometry.revision === b.geometry.revision
			// The token commits to the current process incarnation as well as every
			// fact above, so a source rebuilt from older facts is caught here too.
			&& a.sourceToken === b.sourceToken;
	}
	if (variant === "startup") {
		const a = left as NativeViewerStartupInputSource;
		const b = right as NativeViewerStartupInputSource;
		return a.hostRunId === b.hostRunId
			&& a.viewerId === b.viewerId
			&& a.viewerRevision === b.viewerRevision
			&& a.rowId === b.rowId
			&& a.geometry.cols === b.geometry.cols
			&& a.geometry.rows === b.geometry.rows
			&& a.geometry.revision === b.geometry.revision
			&& a.registrationIdentity === b.registrationIdentity
			&& a.registrationGeneration === b.registrationGeneration
			&& a.sourceToken === b.sourceToken;
	}
	return sameViewerInputSource(left as NativeViewerInputSource, right as NativeViewerInputSource);
}

function sameViewerInputSource(left: NativeViewerInputSource, right: NativeViewerInputSource): boolean {
	return left.hostRunId === right.hostRunId
		&& left.viewerId === right.viewerId
		&& left.viewerRevision === right.viewerRevision
		&& left.rowId === right.rowId
		&& left.nativeSession.sessionId === right.nativeSession.sessionId
		&& left.nativeSession.epoch === right.nativeSession.epoch
		&& left.geometry.cols === right.geometry.cols
		&& left.geometry.rows === right.geometry.rows
		&& left.geometry.revision === right.geometry.revision
		&& left.registrationIdentity === right.registrationIdentity
		&& left.registrationGeneration === right.registrationGeneration
		// The token commits to every fact above; comparing it catches a source that
		// was rebuilt from older facts the individual fields no longer describe.
		&& left.sourceToken === right.sourceToken;
}

/** Shape check for the input modes a caller observed (an observation, never authority). */
function isViewerInputModes(value: unknown): value is TerminalInputModes {
	if (!isPlainRecord(value) || !hasExactKeys(value, VIEWER_INPUT_MODE_KEYS)) return false;
	if (!isOrdinal(value.kittyFlags) || value.kittyFlags > 7) return false;
	for (const key of ["applicationCursorKeys", "applicationKeypad", "bracketedPaste"] as const) {
		if (typeof value[key] !== "boolean") return false;
	}
	if (typeof value.mouseTracking !== "string" || !VIEWER_MOUSE_TRACKING_MODES.has(value.mouseTracking)) return false;
	if (!isModifyOtherKeysLevel(value.modifyOtherKeys)) return false;
	return typeof value.mouseEncoding === "string" && VIEWER_MOUSE_ENCODINGS.has(value.mouseEncoding);
}

function sameViewerInputModes(left: TerminalInputModes, right: TerminalInputModes): boolean {
	return left.kittyFlags === right.kittyFlags
		&& left.applicationCursorKeys === right.applicationCursorKeys
		&& left.applicationKeypad === right.applicationKeypad
		&& left.bracketedPaste === right.bracketedPaste
		&& left.mouseTracking === right.mouseTracking
		&& left.modifyOtherKeys === right.modifyOtherKeys
		&& left.mouseEncoding === right.mouseEncoding;
}

/** One strict viewer input request; anything else is refused before any state is read. */
function invalidViewerInputRequest(request: NativeViewerInputRequest): boolean {
	if (!isPlainRecord(request)
		|| !hasExactKeys(request, ["expectedSource", "expectedInputModes", "data"])) return true;
	if (!isAnyViewerInputSource(request.expectedSource)) return true;
	if (!isViewerInputModes(request.expectedInputModes)) return true;
	if ((typeof request.data !== "string" && !Buffer.isBuffer(request.data)) || request.data.length === 0) return true;
	// The child assembles ONE viewer dispatch whole before any native input listener
	// sees it, so this seam admits it against the same technical assembly bound the
	// child enforces, counted in raw native bytes exactly as they will be written.
	// This is a refusal before the PTY (the existing `invalid-input` reason, no new
	// wire error), never a paste policy: the 1 MiB wire body bound, the per-fragment
	// transport bound, and every local or protocol-reply write stay unchanged.
	const bytes = typeof request.data === "string"
		? Buffer.byteLength(request.data, "utf8")
		: request.data.length;
	return bytes > NATIVE_INPUT_VIEWER_MAX_PAYLOAD_BYTES;
}

function publicInstanceError(code: InstanceErrorCode): string {
	const message = PUBLIC_INSTANCE_ERRORS[code];
	return message.length <= MAX_INSTANCE_ERROR_CHARS
		? message
		: "session-host: instance operation failed";
}

/**
 * Subscribe to the pinned PTY's inherited EventEmitter error channel. The
 * pinned UnixTerminal attaches one internal socket error handler and throws
 * unexpected errors if there is no second listener; `on`/`removeListener`
 * forward to that same socket in the installed 1.2.0-beta.15 runtime.
 */
function subscribePtyReadErrors(pty: InstancePty, listener: (error: Error) => void): { dispose(): void } {
	if (typeof pty.on !== "function" || typeof pty.removeListener !== "function") {
		throw new Error("PTY error event subscription is unavailable");
	}
	let disposed = false;
	const onError = (error: Error): void => {
		const code = (error as NodeJS.ErrnoException).code;
		if (disposed || (typeof code === "string" && (
			code.includes("EAGAIN") || code.includes("EIO") || code.includes("errno 5")
		))) {
			return;
		}
		listener(error);
	};
	pty.on("error", onError);
	return {
		dispose: () => {
			if (disposed) return;
			disposed = true;
			// Keep the second listener throughout native error dispatch.
			setImmediate(() => {
				try {
					pty.removeListener?.("error", onError);
				} catch {
					// Listener cleanup remains best-effort after confirmed exit.
				}
			});
		},
	};
}

/** Bounded, copied activity snapshot (count- and length-capped). */
function boundedActivity(activity: readonly string[] | undefined): string[] {
	if (!Array.isArray(activity)) {
		return [];
	}
	return activity.slice(-MAX_ACTIVITY_ENTRIES).map((entry) => {
		if (typeof entry !== "string") {
			return "";
		}
		// Registrar lines are structural text, not terminal output: remove
		// controls rather than allowing CR/LF or C1 bytes into the sidebar.
		let line = "";
		let codePoints = 0;
		for (const character of entry) {
			const code = character.codePointAt(0)!;
			if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
				continue;
			}
			line += character;
			if (++codePoints === MAX_ACTIVITY_ENTRY_CHARS) {
				break;
			}
		}
		return line;
	});
}

/**
 * Normalizes an observed owned-work count: only a nonnegative safe integer is
 * real. Absence, null, fractions, negatives, and non-numbers are unknown
 * (null) — a cleared or unavailable tracker is never reported as zero.
 */
function normalizedOwnedCount(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		return null;
	}
	return value === 0 ? 0 : value; // normalize -0
}

function validatedNativeSession(value: unknown): SessionHostNativeSession | null | undefined {
	if (value === null) return null;
	if (typeof value !== "object" || value === null) return undefined;
	const candidate = value as Partial<SessionHostNativeSession>;
	if (!isValidNativeSessionId(candidate.sessionId)
		|| !Number.isSafeInteger(candidate.epoch) || (candidate.epoch as number) < 1
		|| typeof candidate.name !== "string"
		|| candidate.name.trim().length === 0 || candidate.name.trim() !== candidate.name
		|| [...candidate.name].length > 256 || Buffer.byteLength(candidate.name, "utf8") > 1024
		|| /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(candidate.name)) return undefined;
	const session: SessionHostNativeSession = {
		sessionId: candidate.sessionId, epoch: candidate.epoch as number, name: candidate.name,
		...(candidate.persistence === "saved" || candidate.persistence === "unsaved" || candidate.persistence === "unknown"
			? { persistence: candidate.persistence } : {}),
	};
	const currentFile = candidate.currentFile;
	return {
		...session,
		...(isValidNativeSessionFile(currentFile) ? { currentFile } : {}),
	};
}

/** Presentation/roster copy: private current-file authority never leaves the manager's deletion guard. */
function nativeSessionForPresentation(value: SessionHostNativeSession): SessionHostNativeSession {
	return {
		sessionId: value.sessionId,
		epoch: value.epoch,
		name: value.name,
		...(value.persistence === undefined ? {} : { persistence: value.persistence }),
	};
}

function validateLabel(label: unknown): string {
	if (typeof label !== "string") {
		throw new Error("session-host: instance label must be a string");
	}
	if (label.length > MAX_LABEL_CHARS) {
		throw new Error(`session-host: instance label exceeds the ${MAX_LABEL_CHARS}-character bound`);
	}
	if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(label)) {
		throw new Error("session-host: instance label must be a single line (control characters and line breaks are rejected)");
	}
	return label;
}

function validateInitialRequest(value: unknown): { title: string; prompt: string } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("session-host: initial request requires exact title and prompt strings");
	}
	const request = value as Record<string, unknown>;
	const keys = Object.keys(request);
	if (keys.length !== 2 || !keys.includes("title") || !keys.includes("prompt")
		|| !isValidRenameName(request.title) || Buffer.byteLength(request.title, "utf8") > MAX_SESSION_SPAWN_TITLE_BYTES
		|| typeof request.prompt !== "string" || request.prompt.length === 0 || request.prompt.includes("\0")) {
		throw new Error("session-host: initial request title must be bounded and its prompt nonempty without NUL characters");
	}
	return { title: request.title, prompt: request.prompt };
}

/**
 * Bounds for one operator's opaque native CLI launch-target selection. The
 * target-id bound and the descriptor's argument-count bound are both owned by
 * `session-backend.ts`, where the sidebar's ingestion and the launch provider that
 * COMPOSES the argv read the same values; this re-export only keeps the manager's own
 * historical import paths working.
 */
export { MAX_NATIVE_CLI_TARGET_CHARS, MAX_NATIVE_CLI_ARGS } from "./session-backend";

/**
 * #736: the one directory name this host creates inside its own session-host state
 * directory to hold each review lane's per-row directory. It is a fixed
 * literal, never derived from a row id, a workspace, or any provider value.
 */
const NATIVE_REVIEW_DIR_NAME = "native-review";
/**
 * The stable Codex review-hook directory inside {@link NATIVE_REVIEW_DIR_NAME}. It can
 * never collide with a lane leaf, which is always 64 lowercase hex characters.
 */
const NATIVE_REVIEW_CODEX_HOOK_DIR_NAME = "codex-hook";

/**
 * #736: the fixed prefix of the one file this host creates inside a review lane's
 * private directory as its OWNERSHIP SENTINEL. The name beyond the prefix is fresh and
 * unguessable per lane, and the file is never written again, never read, and never
 * removed on its own: it exists so this manager can still prove the directory is the
 * one it created after the filesystem handed the same inode to a newcomer.
 */
const NATIVE_REVIEW_SENTINEL_PREFIX = ".pi-review-gate-owned-";

/**
 * The host's own capability environment keys. They are never injected into a
 * native CLI child and never forwarded to one: provider-side sanitization stays
 * with the launch provider, while these host-owned tokens never leak past this
 * module's own spawn seam.
 */
const HOST_CAPABILITY_ENV_KEYS: readonly string[] = Object.freeze([
	SESSION_HOST_BOOTSTRAP_ENV,
	SESSION_HOST_STARTUP_REQUEST_ENV,
	SESSION_HOST_TITLE_COLUMNS_ENV,
	NODE_OPTIONS_RESTORE_ENV,
]);

function validateNativeCliTarget(value: unknown): string {
	if (!isNativeCliTargetId(value)) {
		throw new Error(`session-host: the native CLI launch target must be bounded single-line text`);
	}
	return value;
}

/**
 * Validate and canonicalize the workspace one native CLI row was explicitly
 * given. This is the whole setup an ordinary provider child needs: an existing
 * directory, canonically resolved so the descriptor cwd is
 * cwd-independent. No Pi agent directory, config, profile, or skill work happens
 * here or anywhere else on this path.
 *
 * The resolution IS the host's shared Pi workspace resolution
 * ({@linkcode resolveWorkspaceDirectory}): a leading bare `~`/`~/` expands
 * against the home directory, a relative spelling resolves against this
 * process's working directory, and the result is the canonical real path. A
 * native row therefore accepts exactly the spellings a Pi row accepts, because
 * both rows go through the one resolver — this adds no second rule, and it
 * never asks a shell to expand anything. No environment-variable or
 * `~otheruser` form is expanded here any more than it is for Pi.
 */
function canonicalNativeWorkspace(workspace: string, createWorkspace = false): string {
	return resolveWorkspaceDirectory(workspace, "the native CLI workspace", { createWorkspace });
}

/**
 * Validate one native CLI launch descriptor the provider composed, against this
 * row's own selected canonical workspace, and return a private copy. The
 * descriptor is the full interactive launch: one executable plus its argv and
 * environment, applied verbatim at spawn. Requiring the cwd to be exactly the
 * selected workspace is what keeps one row = one workspace true for a child the
 * manager did not compose; anything else about the provider's argv or environment
 * is the provider's own decision.
 */
function validatedNativeCliDescriptor(value: unknown, workspace: string): NativeLaunchDescriptor {
	if (!isPlainRecord(value)) {
		throw new Error("session-host: the native CLI launch provider returned no launch descriptor");
	}
	const file = value.file;
	if (typeof file !== "string" || file.length === 0 || /[\u0000-\u001f\u007f-\u009f]/.test(file)) {
		throw new Error("session-host: the native CLI launch descriptor must name exactly one executable file");
	}
	const args = value.args;
	if (!Array.isArray(args) || args.length > MAX_NATIVE_CLI_ARGS
		|| args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
		throw new Error(`session-host: the native CLI launch descriptor requires at most ${MAX_NATIVE_CLI_ARGS} string arguments`);
	}
	// A batch child's Windows command line reaches the pinned public spawn
	// verbatim, so it is validated as one printable non-empty string and never
	// silently dropped: a descriptor that carries an unusable one is refused
	// rather than spawned as a bare interpreter with no command.
	const commandLine = value.commandLine;
	if (commandLine !== undefined
		&& (typeof commandLine !== "string" || commandLine.length === 0 || /[\u0000-\u001f\u007f]/.test(commandLine))) {
		throw new Error("session-host: the native CLI launch descriptor's Windows command line must be one printable non-empty string");
	}
	const env = value.env;
	if (!isPlainRecord(env)
		|| Object.values(env).some((entry) => entry !== undefined && typeof entry !== "string")) {
		throw new Error("session-host: the native CLI launch descriptor requires an environment of string values");
	}
	const cwd = value.cwd;
	if (typeof cwd !== "string" || !isAbsolute(cwd) || realpathSync(cwd) !== workspace) {
		throw new Error("session-host: the native CLI launch descriptor does not target this row's selected workspace");
	}
	return { file, args: [...args], ...(commandLine === undefined ? {} : { commandLine }), env: { ...env } as NodeJS.ProcessEnv, cwd };
}

/** A fresh child environment with this host's own capability tokens removed. */
function nativeCliChildEnv(descriptorEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env = { ...descriptorEnv };
	for (const key of HOST_CAPABILITY_ENV_KEYS) delete env[key];
	return env;
}

/** True only for a row whose recorded backend is a native CLI backend. */
function isNativeCliRow(record: ManagedInstance): boolean {
	return isNativeCliBackend(record.backend);
}

/** The caller's final guard: only an exact `true` authorizes; a throw refuses. */
function callerAuthorized(authorize: SavedMutationAuthorization): boolean {
	try {
		return authorize() === true;
	} catch {
		return false;
	}
}

/** True only for this manager's own synchronous known-owned duplicate refusal. */
function isOwnedDuplicateLaunchError(error: unknown): boolean {
	return error instanceof Error && error.message.includes("already open in this host");
}

/** Mouse and focus reports the terminal sends on its own; neither is a user's keystroke. */
function isPointerOrFocusReport(data: string | Buffer): boolean {
	return /^(?:\x1b\[(?:[IO]|<[\d;]+[Mm]|M[\s\S]{3}))+$/.test(typeof data === "string" ? data : data.toString("latin1"));
}

/**
 * Manager of independently owned native session-host instances. See the
 * module documentation for the ownership, isolation, and shutdown rules.
 */
export class InstanceManager {
	readonly #packageRoot: string;
	readonly #piExecutable: string;
	readonly #statusRegistrar: StatusRegistrar;
	readonly #profilePreparer: ProfilePreparer;
	readonly #nativeSetup: boolean;
	readonly #args: readonly string[];
	readonly #env: NodeJS.ProcessEnv;
	#cols: number;
	#rows: number;
	readonly #getSupportedKeyboardFlags?: () => number;
	readonly #graphicsBudget: TerminalGraphicsBudget;
	readonly #onChange?: (instanceId: string) => void;
	readonly #applicationStatus?: (view: NativeInstanceView) => ApplicationState;
	readonly #onTerminalDiagnostic?: (instanceId: string, event: TerminalDiagnosticEvent) => void;
	readonly #onNativeClipboard?: (instanceId: string, event: NativeClipboardEvent) => void;
	readonly #onNativeCliClipboard?: (instanceId: string, event: NativeCliClipboardEvent) => void;
	readonly #onSpawnRequest?: (parentInstanceId: string, request: SessionSpawnInput) => Promise<SessionSpawnOutcome>;
	readonly #onRoutedSpawnRequest?: InstanceManagerOptions["onRoutedSpawnRequest"];
	readonly #routedSpawnCreateWorkspace: boolean;
	readonly #routedSpawnCloneWorkspace: boolean;
	readonly #routedSpawnOwnHostParentProof: boolean;
	readonly #onSessionHostsRequest?: InstanceManagerOptions["onSessionHostsRequest"];
	/** #1020: the host's per-row peer messaging factory, or absent (no peer surface anywhere). */
	readonly #sessionMessaging?: InstanceManagerOptions["sessionMessaging"];
	readonly #getSidebarTitleColumns?: () => number;
	readonly #ptyFactory: PtyFactory;
	readonly #nativeCliLaunch?: NativeCliLaunch;
	readonly #claudeAttachSlot?: (rowId: string) => string | undefined;
	/** The OPTIONAL owner-side native hook registrar, or absent for every existing host. */
	readonly #nativeHookRegistrar?: NativeHookSourceRegistrar;
	/** The OPTIONAL owner-side per-run status observer factory, paired with the registrar. */
	readonly #nativeStatusObserverFactory?: NativeStatusObserverFactory;
	/** The OPTIONAL trusted native MCP lane owner (#682); requires the status pair. */
	readonly #nativeMcpLane?: NativeMcpLaneOwner;
	/** #682: the lane owner's managed activity projection, or absent (rows stay native-only). */
	readonly #nativeMcpLaneActivity?: NativeMcpLaneActivity;
	/**
	 * How often each lane run's published managed work rose or stopped being known,
	 * beside its last published count (`null` for unknown). Compared, never counted.
	 */
	readonly #nativeMcpLaneStarts = new WeakMap<NativeMcpLaneRunScope, { readonly sequence: number; count: number; active: number | null }>();
	#nativeMcpLaneStartsSequence = 0;
	#nativeMcpLaneActivityUnsubscribe?: () => void;
	/** #682: the owner's private copy of the pre-proof discovery catalog, or absent (pre-proof list refused). */
	readonly #nativeMcpPreProofTools?: readonly NativeMcpToolDescriptor[];
	/** #682: the owner's private copy of the delivery discovery catalog, or absent (never advertised). */
	readonly #nativeMcpDeliveryTools?: readonly NativeMcpToolDescriptor[];
	/**
	 * #736: the host's review-lane factory, present only where this host opted in.
	 * This manager never interprets a verdict, never reviews anything itself, and never
	 * persists anything a lane produced.
	 */
	readonly #nativeReviewLane?: NativeReviewLaneOwner;
	/**
	 * #736: every review-lane disposal this manager started and has not seen settle.
	 * Retirement is synchronous, so an outstanding disposal is tracked here and
	 * {@linkcode InstanceManager.dispose} waits for all of them — including the private
	 * directory removal each one schedules — before disposal reports done.
	 */
	readonly #nativeReviewLaneDisposals = new Set<Promise<void>>();
	/**
	 * #1055: every native status lease cleanup (hook, MCP, review) this manager started
	 * and has not seen settle. On Windows an MCP lease's cleanup continues across awaited
	 * helper runs, so {@linkcode InstanceManager.dispose} waits for these too before
	 * disposal reports done.
	 */
	readonly #nativeStatusLeaseCleanups = new Set<Promise<void>>();
	/** #682: the binding of each in-flight proved lane call, keyed by the exact context issued. */
	readonly #nativeMcpLaneCalls = new WeakMap<NativeMcpLaneContext, NativeMcpLaneCallBinding>();
	/** #682: the trusted host's explicit native Claude inbox opt-in; requires the status pair. */
	readonly #nativeClaudeInbox: boolean;
	/** #682: the inbox opt-in is scoped to runs whose own MCP lane is kept. */
	readonly #nativeClaudeInboxRequiresMcpLane: boolean;
	readonly #ownedCodexBackendFactory?: OwnedCodexBackendFactory;
	readonly #codexNameEdits = new WeakMap<NativeCodexNameEdit, OwnedCodexNameScope>();
	readonly #codexNameEditsInFlight = new WeakSet<ManagedInstance>();
	/** #682 (Codex callback): the trusted host's opt-in; requires the lane and the owned factory. */
	readonly #nativeCodexCallback: boolean;
	/** #682 (Codex callback): the verified receipt version of each run whose lane was kept. */
	readonly #codexCallbackVersions = new WeakMap<OwnedNativeStatusRun, string>();
	/** #682 (Codex callback): the off-by-default handshake-version candidate seam. */
	readonly #nativeCodexCallbackHandshakeVersion: boolean;
	/**
	 * #682 (Codex callback): runs whose receipt was declined only for the platform,
	 * beside a kept owned lane and an owned plan. Membership authorizes nothing by
	 * itself: only a current backend handshake proof does.
	 */
	readonly #codexCallbackHandshakeRuns = new WeakSet<OwnedNativeStatusRun>();
	/** #682 (Codex callback): each ready owned backend's own callback facts reader. */
	readonly #codexCallbackFacts = new WeakMap<OwnedNativeCodexBackendResource, NativeCodexTuiRootCallbackFactsReader>();
	/** #682 (Codex callback): the one sender of each lane, minted at its first current read. */
	readonly #codexCallbackSenders = new WeakMap<OwnedNativeMcpLaneScope, NativeCodexCallbackSender>();
	/** #1060: each sender's own gate check, naming the first gate that fails. Diagnostics only. */
	readonly #codexCallbackBlocked = new WeakMap<NativeCodexCallbackSender, () => string | undefined>();
	readonly #shutdownPlatform: NodeJS.Platform;
	readonly #records = new Map<string, ManagedInstance>();
	// A clear ends the address even when Claude reuses both UUID and file.
	// Remember only the latest salt per cleared provider for this host lifetime,
	// independently of the scope, row and inbox retired by SessionEnd.
	readonly #claudePeerClears = new Map<string, string>();
	/**
	 * #666: every owned Windows ConPTY reader settlement this manager's default PTY
	 * factory created. Tracked here rather than only through the rows, so closing a
	 * row can never make an unconfirmed required release disappear.
	 */
	readonly #ownedConptyReaders = new Set<OwnedConptyReaderSettlement>();
	/** Registered viewing surfaces (#474): the only store of viewer facts. */
	readonly #viewers = new Map<string, ManagedViewer>();
	#nextViewerId = 1;
	readonly #inflightCreates = new Set<Promise<void>>();
	#stopping = false;
	#disposed = false;
	#disposePromise?: Promise<void>;
	/**
	 * One-shot notification that this manager began shutting down or being disposed.
	 * It exists so an unbounded pre-spawn wait — the native CLI launch provider —
	 * can settle without holding `shutdown()`/`dispose()` away from the owned stop
	 * ladder. It releases no resource, signals no process, and is never a claim that
	 * anything settled: it only lets an unspawned creation stop waiting.
	 */
	#shutdownNotice?: Promise<void>;
	#shutdownNoticeResolve?: () => void;

	constructor(options: InstanceManagerOptions) {
		if (!options || typeof options !== "object") {
			throw new Error("session-host: InstanceManager requires constructor options");
		}
		if (typeof options.packageRoot !== "string" || options.packageRoot === "") {
			throw new Error("session-host: InstanceManager requires a packageRoot");
		}
		if (typeof options.piExecutable !== "string" || options.piExecutable === "") {
			throw new Error("session-host: InstanceManager requires a piExecutable");
		}
		if (!options.statusRegistrar || typeof options.statusRegistrar.register !== "function") {
			throw new Error("session-host: InstanceManager requires a statusRegistrar with register()");
		}
		this.#packageRoot = options.packageRoot;
		this.#piExecutable = options.piExecutable;
		this.#statusRegistrar = options.statusRegistrar;
		this.#args = [...(options.args ?? [])];
		this.#env = { ...(options.env ?? process.env) };
		this.#cols = options.cols ?? DEFAULT_INSTANCE_COLS;
		this.#rows = options.rows ?? DEFAULT_INSTANCE_ROWS;
		validateDimension(this.#cols, "cols");
		validateDimension(this.#rows, "rows");
		if (options.profileRegistry !== undefined && options.nativeSetup === undefined) {
			throw new Error("session-host: nativeSetup must be explicit when a setup preparer is injected");
		}
		if (options.nativeSetup === false && options.profileRegistry === undefined) {
			throw new Error("session-host: nativeSetup:false requires an explicitly injected legacy setup preparer");
		}
		this.#nativeSetup = options.nativeSetup ?? true;
		this.#profilePreparer = options.profileRegistry ?? new NativeAgentRegistry({ env: this.#env });
		this.#getSupportedKeyboardFlags = options.getSupportedKeyboardFlags;
		this.#graphicsBudget = options.graphicsBudget ?? createTerminalGraphicsBudget();
		this.#onChange = options.onChange;
		this.#applicationStatus = options.applicationStatus;
		this.#onTerminalDiagnostic = options.onTerminalDiagnostic;
		this.#onNativeClipboard = options.onNativeClipboard;
		this.#onNativeCliClipboard = options.onNativeCliClipboard;
		this.#onSpawnRequest = options.onSpawnRequest;
		if (options.onRoutedSpawnRequest !== undefined && typeof options.onRoutedSpawnRequest !== "function") {
			throw new Error("session-host: onRoutedSpawnRequest must be a function or absent");
		}
		this.#onRoutedSpawnRequest = options.onRoutedSpawnRequest;
		if (options.routedSpawnCreateWorkspace !== undefined && typeof options.routedSpawnCreateWorkspace !== "boolean") {
			throw new Error("session-host: routedSpawnCreateWorkspace must be a boolean or absent");
		}
		this.#routedSpawnCreateWorkspace = options.routedSpawnCreateWorkspace === true
			&& options.onRoutedSpawnRequest !== undefined;
		this.#routedSpawnCloneWorkspace = this.#routedSpawnCreateWorkspace && options.routedSpawnCloneWorkspace === true;
		if (options.routedSpawnCloneWorkspace !== undefined && typeof options.routedSpawnCloneWorkspace !== "boolean") {
			throw new Error("session-host: routedSpawnCloneWorkspace must be a boolean or absent");
		}
		if (options.routedSpawnOwnHostParentProof !== undefined && typeof options.routedSpawnOwnHostParentProof !== "boolean") {
			throw new Error("session-host: routedSpawnOwnHostParentProof must be a boolean or absent");
		}
		this.#routedSpawnOwnHostParentProof = options.routedSpawnOwnHostParentProof === true
			&& options.onRoutedSpawnRequest !== undefined;
		if (options.onSessionHostsRequest !== undefined && typeof options.onSessionHostsRequest !== "function") {
			throw new Error("session-host: onSessionHostsRequest must be a function or absent");
		}
		this.#onSessionHostsRequest = options.onSessionHostsRequest;
		if (options.sessionMessaging !== undefined && typeof options.sessionMessaging !== "function") {
			throw new Error("session-host: sessionMessaging must be a function or absent");
		}
		this.#sessionMessaging = options.sessionMessaging;
		this.#getSidebarTitleColumns = options.getSidebarTitleColumns;
		this.#ptyFactory = options.ptyFactory ?? createDefaultPtyFactory();
		if (options.nativeCliLaunch !== undefined && typeof options.nativeCliLaunch !== "function") {
			throw new Error("session-host: nativeCliLaunch must be a function or absent");
		}
		this.#nativeCliLaunch = options.nativeCliLaunch;
		this.#claudeAttachSlot = options.claudeAttachSlot;
		// The optional native status source is ONE feature with two halves: a
		// registrar with no reader, or a reader with no source, is a wiring mistake
		// that would either stage private artifacts for nothing or leave a hosted row
		// silently unobserved. Fail at construction instead.
		if ((options.nativeHookRegistrar === undefined)
			!== (options.nativeStatusObserverFactory === undefined)) {
			throw new Error("session-host: nativeHookRegistrar and nativeStatusObserverFactory are supplied together or not at all");
		}
		if (options.nativeHookRegistrar !== undefined
			&& typeof options.nativeHookRegistrar.registerNativeHookSource !== "function") {
			throw new Error("session-host: nativeHookRegistrar must provide registerNativeHookSource()");
		}
		if (options.nativeStatusObserverFactory !== undefined
			&& typeof options.nativeStatusObserverFactory !== "function") {
			throw new Error("session-host: nativeStatusObserverFactory must be a function");
		}
		this.#nativeHookRegistrar = options.nativeHookRegistrar;
		this.#nativeStatusObserverFactory = options.nativeStatusObserverFactory;
		// The OPTIONAL native MCP lane (#682) admits calls only for a conversation the
		// run's own observer proved, so it is meaningless without the status pair; a
		// half-wired lane fails at construction rather than registering sources that
		// could never be admitted. The server name is validated, never chosen, here.
		const mcpLane = options.nativeMcpLane;
		if (mcpLane !== undefined) {
			if (options.nativeHookRegistrar === undefined) {
				throw new Error("session-host: nativeMcpLane requires the nativeHookRegistrar/nativeStatusObserverFactory pair");
			}
			if (typeof mcpLane?.registrar?.registerNativeMcpSource !== "function") {
				throw new Error("session-host: nativeMcpLane.registrar must provide registerNativeMcpSource()");
			}
			if (typeof mcpLane.delegate?.listTools !== "function" || typeof mcpLane.delegate?.callTool !== "function") {
				throw new Error("session-host: nativeMcpLane.delegate must provide listTools() and callTool()");
			}
			if (!isValidNativeMcpServerName(mcpLane.serverName)) {
				throw new Error("session-host: nativeMcpLane.serverName must be the stable host MCP server name");
			}
			if (mcpLane.preProofTools !== undefined) {
				this.#nativeMcpPreProofTools = copyNativeMcpPreProofTools(mcpLane.preProofTools);
			}
			if (mcpLane.deliveryTools !== undefined) {
				// A second catalog only extends the first: it needs the baseline and may
				// never shadow or duplicate one of its names.
				const baseline = this.#nativeMcpPreProofTools;
				const delivery = copyNativeMcpPreProofTools(mcpLane.deliveryTools, "deliveryTools");
				if (baseline === undefined) {
					throw new Error("session-host: nativeMcpLane.deliveryTools requires nativeMcpLane.preProofTools");
				}
				const baselineNames = new Set(baseline.map((tool) => tool.name));
				if (delivery.some((tool) => baselineNames.has(tool.name))) {
					throw new Error("session-host: nativeMcpLane.deliveryTools must not repeat a preProofTools name");
				}
				// The combined answer is what a receipt-bearing run lists; it must fit
				// the transport, or that run would lose its baseline discovery too.
				if (!nativeMcpCatalogFitsTransport([...baseline, ...delivery])) {
					throw new Error("session-host: nativeMcpLane.preProofTools and deliveryTools together must fit one native MCP tools/list response");
				}
				this.#nativeMcpDeliveryTools = delivery;
			}
			const activity: unknown = mcpLane.activity;
			if (activity !== undefined) {
				const candidate = activity as Partial<NativeMcpLaneActivity> | null;
				if (typeof candidate?.contributionFor !== "function" || typeof candidate.subscribe !== "function") {
					throw new Error("session-host: nativeMcpLane.activity must provide contributionFor() and subscribe()");
				}
				this.#nativeMcpLaneActivity = candidate as NativeMcpLaneActivity;
			}
			this.#nativeMcpLane = mcpLane;
		}
		// The OPTIONAL automatic review lane (#736) is meaningless without the status pair
		// (its tool activity comes from that run's own observer lane) and without the
		// broker's separate review family on the SAME endpoint: a half-wired lane would
		// either register nothing reviewable or arm a hook no source could answer. A
		// lane owner that is not a factory, or a registrar that cannot register the
		// review family, fails at construction rather than silently degrading per row.
		const reviewLane = options.nativeReviewLane;
		if (reviewLane !== undefined) {
			if (options.nativeHookRegistrar === undefined || options.nativeStatusObserverFactory === undefined) {
				throw new Error("session-host: nativeReviewLane requires the nativeHookRegistrar/nativeStatusObserverFactory pair");
			}
			if (typeof reviewLane?.create !== "function") {
				throw new Error("session-host: nativeReviewLane.create must be a function returning a review coordinator handle or undefined");
			}
			if (typeof options.nativeHookRegistrar.registerNativeReviewSource !== "function") {
				throw new Error("session-host: nativeReviewLane requires a registrar that provides registerNativeReviewSource()");
			}
			this.#nativeReviewLane = reviewLane;
		}
		// The OPTIONAL native Claude inbox binding (#682) needs the run's own observer
		// proof and the broker's authenticated announcement callback, so it is
		// meaningless without the status pair and fails at construction instead.
		const claudeInbox: unknown = options.nativeClaudeInbox;
		if (claudeInbox !== undefined && typeof claudeInbox !== "boolean") {
			throw new Error("session-host: nativeClaudeInbox must be a boolean or absent");
		}
		if (claudeInbox === true && options.nativeHookRegistrar === undefined) {
			throw new Error("session-host: nativeClaudeInbox requires the nativeHookRegistrar/nativeStatusObserverFactory pair");
		}
		this.#nativeClaudeInbox = claudeInbox === true;
		const requiresMcpLane: unknown = options.nativeClaudeInboxRequiresMcpLane;
		if (requiresMcpLane !== undefined && typeof requiresMcpLane !== "boolean") {
			throw new Error("session-host: nativeClaudeInboxRequiresMcpLane must be a boolean or absent");
		}
		if (requiresMcpLane === true && (claudeInbox !== true || mcpLane === undefined)) {
			throw new Error("session-host: nativeClaudeInboxRequiresMcpLane requires nativeClaudeInbox and nativeMcpLane");
		}
		this.#nativeClaudeInboxRequiresMcpLane = requiresMcpLane === true;
		// The owned Codex backend factory is a third, independent seam: it is neither
		// implied by the optional status pair nor required by it, and it is consulted
		// only for a launch whose descriptor actually carries an owned plan.
		if (options.ownedCodexBackendFactory !== undefined
			&& typeof options.ownedCodexBackendFactory !== "function") {
			throw new Error("session-host: ownedCodexBackendFactory must be a function or absent");
		}
		this.#ownedCodexBackendFactory = options.ownedCodexBackendFactory;
		// #682 (Codex callback): an explicit opt-in that needs the lane (the only way
		// managed work exists for a native row) and the owned backend it writes to.
		const codexCallback: unknown = options.nativeCodexCallback;
		if (codexCallback !== undefined && typeof codexCallback !== "boolean") {
			throw new Error("session-host: nativeCodexCallback must be a boolean or absent");
		}
		if (codexCallback === true && (this.#nativeMcpLane === undefined || this.#ownedCodexBackendFactory === undefined)) {
			throw new Error("session-host: nativeCodexCallback requires nativeMcpLane and ownedCodexBackendFactory");
		}
		this.#nativeCodexCallback = codexCallback === true;
		const codexHandshakeVersion: unknown = options.nativeCodexCallbackHandshakeVersion;
		if (codexHandshakeVersion !== undefined && typeof codexHandshakeVersion !== "boolean") {
			throw new Error("session-host: nativeCodexCallbackHandshakeVersion must be a boolean or absent");
		}
		if (codexHandshakeVersion === true && !this.#nativeCodexCallback) {
			throw new Error("session-host: nativeCodexCallbackHandshakeVersion requires nativeCodexCallback");
		}
		this.#nativeCodexCallbackHandshakeVersion = codexHandshakeVersion === true;
		this.#shutdownPlatform = shutdownPlatformForTests ?? process.platform;
		// #682: subscribed last, so a constructor that refused its options never
		// leaves a live subscription behind. A transition only redraws the exact
		// row whose CURRENT run it names; the value is re-read by list().
		const laneActivity = this.#nativeMcpLaneActivity;
		if (laneActivity !== undefined) {
			const unsubscribe: unknown = laneActivity.subscribe((run) => this.#nativeMcpLaneActivityChanged(run));
			if (typeof unsubscribe === "function") this.#nativeMcpLaneActivityUnsubscribe = unsubscribe as () => void;
		}
	}

	/** Current rows, copied and immutable per call (later SidebarItem shape). */
	list(): NativeInstanceView[] {
		const views: NativeInstanceView[] = [];
		for (const record of this.#records.values()) {
			// #903: the row's ephemeral peer selection proof is minted from the SAME
			// exact live scope read the owner's own Edit admission pins, so publishing it
			// asks the provider nothing and never invents a second authority. A Pi row, a
			// Claude row, an unproved Codex row, and an exited row read no scope at all and
			// so publish no token.
			const nameSelection = this.#nativeNameSelectionToken(record, this.#readOwnedCodexNameScope(record));
			views.push(Object.freeze({
				...this.#view(record),
				...(nameSelection === undefined ? {} : { nativeNameSelection: nameSelection }),
			}));
		}
		return views;
	}

	/** One row's current facts. A pure read: only {@linkcode list} mints the peer selection proof. */
	#view(record: ManagedInstance): NativeInstanceView {
		const view: NativeInstanceView & { exitCode?: number; error?: string } = {
			id: record.id,
			label: record.label,
			...(record.backend === undefined ? {} : { backend: record.backend }),
			nativeSession: record.nativeSession ? Object.freeze(nativeSessionForPresentation(record.nativeSession)) : null,
			...(record.lastNativeSession ? { lastNativeSession: Object.freeze(nativeSessionForPresentation(record.lastNativeSession)) } : {}),
			workspace: record.workspace,
			agentDir: record.agentDir,
			lifecycle: record.lifecycle,
			...(record.cloneFailure === undefined ? {} : { cloneFailure: record.cloneFailure }),
			// One component's exit never makes this row "gone": the row stays live while
			// either its TUI handle or its owned backend remains unsettled.
			hasLiveProcess: Boolean((record.pty && !record.ptyExited)
				|| ownsUnsettledCodexBackend(record)),
			busy: record.busy,
			pendingInput: record.pendingInput,
			inputSurface: record.inputSurface,
			backgroundTasks: record.backgroundTasks,
			backgroundShells: record.backgroundShells,
			activeTasks: this.#projectedActiveTasks(record),
			activeShells: record.activeShells,
			activity: Object.freeze([...record.activity]),
			...(record.nativeStatusSupport === undefined
				? {}
				: { statusSupport: record.nativeStatusSupport }),
			...(record.callbackDelivery === undefined ? {} : { callbackDelivery: record.callbackDelivery }),
			...(record.claudeRestoreProblem === undefined ? {} : { claudeRestoreProblem: record.claudeRestoreProblem }),
		};
		if (record.exitCode !== undefined) {
			view.exitCode = record.exitCode;
		}
		if (record.error !== undefined) {
			view.error = record.error;
		}
		return view;
	}

	/** Write one session record to the application log, with this row's own identities. */
	#logSession(record: ManagedInstance, event: ApplicationEvent): void {
		logApplicationEvent({
			backend: record.backend ?? "pi",
			sessionId: record.id,
			conversationId: record.nativeConversationId ?? record.knownNativeSessionId,
			...event,
		});
	}

	/**
	 * Log this row's status and input transitions with the cause of the change just
	 * applied. Called where those facts change, never for terminal output, and it
	 * writes nothing when neither moved. Both records of one change share `revision`.
	 */
	#logStatus(record: ManagedInstance, cause: ApplicationReason, outcome?: ApplicationEvent["outcome"]): void {
		try {
			const view = this.#view(record);
			const agent = this.#applicationStatus?.(view) ?? view.lifecycle;
			const input = loggedInputState(view);
			const previous = record.loggedStatus;
			record.loggedStatus = { agent, input };
			// The first statement is `session.create` itself.
			if (previous === undefined) return;
			const observed = cause === "reporter" || cause === "native-observation" || cause === "refresh";
			const common = { event: "status.change", outcome, revision: record.statusRevision } as const;
			if (previous.agent !== agent) {
				this.#logSession(record, {
					...common, kind: "agent", previous: previous.agent, current: agent,
					reason: observed && agent === "unknown" ? missingStatusFact(view) : cause,
				});
			}
			if (previous.input !== undefined && input !== undefined && previous.input !== input) {
				this.#logSession(record, {
					...common, kind: "input", previous: previous.input, current: input,
					reason: observed && input === "pending" && view.pendingInput !== true ? "input-surface" : cause,
				});
			}
		} catch {
			// Diagnostics never determine a row's state.
		}
	}

	/** The one place a wired child makes its row live. */
	#markAlive(record: ManagedInstance): void {
		record.lifecycle = "alive";
		this.#logSession(record, {
			event: "session.start", outcome: "succeeded", reason: "launch",
			durationMs: performance.now() - record.createdAtMs,
		});
		this.#logStatus(record, "launch");
	}

	/** Log a launch that ended in an error row; a stop before any child is a cancellation. */
	#logLaunchFailure(record: ManagedInstance, reason: ApplicationReason): void {
		const stopped = record.pty !== undefined ? undefined
			: this.#stopping || this.#disposed ? "shutdown"
				: record.stopAdmissionClosed ? "user" : undefined;
		const cause = stopped ?? reason;
		const cancelled = cause === "cancelled" || stopped !== undefined;
		this.#logSession(record, {
			event: "session.start", level: cancelled ? "info" : "error",
			outcome: cancelled ? "cancelled" : "failed", reason: cause,
			durationMs: performance.now() - record.createdAtMs,
		});
		this.#logStatus(record, cause);
	}

	/** Log the child's own exit, separating a requested stop from an exit nobody asked for. */
	#logExit(record: ManagedInstance): void {
		const failed = record.lifecycle === "error";
		const stopped = this.#stopping ? "shutdown" : record.stopAdmissionClosed ? "user" : undefined;
		const outcome = failed ? "failed"
			: stopped !== undefined ? (record.sigkillSent ? "aborted" : "cancelled")
				: record.exitCode === undefined ? "unknown"
					: record.exitCode === 0 ? "succeeded" : "failed";
		this.#logSession(record, {
			event: "session.exit", level: outcome === "failed" ? "error" : "info", outcome,
			reason: failed ? "error" : stopped ?? "exit",
			exitCode: record.exitCode, durationMs: performance.now() - record.createdAtMs,
		});
		this.#logStatus(record, "exit");
	}

	/**
	 * Log an accepted conversation identity: first proof, return after a lost
	 * observation (`held` false), or a different conversation.
	 */
	#logIdentity(record: ManagedInstance, previousId: string | undefined, held: boolean, restored: boolean): void {
		const id = record.nativeConversationId ?? record.knownNativeSessionId;
		if (id === previousId && held) return;
		const event = { event: "session.identity", revision: record.statusRevision } as const;
		if (restored) this.#logSession(record, { ...event, outcome: "accepted", reason: "restore" });
		else if (id === previousId) this.#logSession(record, { ...event, outcome: "recovered", reason: "recovery" });
		else if (previousId === undefined) {
			this.#logSession(record, {
				...event, outcome: "accepted", reason: isNativeCliRow(record) ? "native-observation" : "reporter",
			});
		} else this.#logSession(record, { ...event, previousId, outcome: "changed", reason: "identity-change" });
	}

	/** Debug only: a source may offer the same refused identity again on every read. */
	#logIdentityRejection(record: ManagedInstance, conversationId: string): void {
		this.#logSession(record, {
			event: "session.identity", level: "debug", conversationId, previousId: record.nativeConversationId,
			outcome: "rejected", reason: "identity-change", revision: record.statusRevision,
		});
	}

	#logIdentityLoss(record: ManagedInstance, previousId: string | undefined, reason: ApplicationReason): void {
		this.#logSession(record, {
			event: "session.identity", level: "warn", conversationId: undefined, previousId,
			outcome: "unavailable", reason, revision: record.statusRevision,
		});
	}

	/**
	 * Deliberately discard this row's cached ephemeral understanding and ask
	 * the exact owning live client for a complete freshly observed status,
	 * even when the cached values currently look known. Only the correlated
	 * complete result reaches `onStatus`; failures leave the ephemeral state
	 * truthfully unknown without inventing zero. This is an internal host
	 * recovery action, not a user prompt/task/manual-refresh control.
	 */
	async refreshActivity(id: string): Promise<InstanceActivityRefreshStatus> {
		const record = this.#records.get(id);
		if (!record || this.#disposed || this.#stopping || record.ptyExited) return "disconnected";
		const registration = record.registration;
		if (!registration || record.registrationReleased) return "disconnected";
		const requestActivity = registration.requestActivity;
		if (typeof requestActivity !== "function") return "unsupported";
		record.activityRefreshAttempts = 0;
		record.activityRefreshEpisodeOpen = true;
		const revision = record.statusRevision;
		try {
			const result = await requestActivity.call(registration);
			this.#applyActivityRefreshFailure(record, { current: registration }, revision, result, false);
			return result.status;
		} catch {
			this.#applyActivityRefreshFailure(record, { current: registration }, revision, undefined, false);
			return "unavailable";
		}
	}

	/**
	 * The terminal surface of one instance (the retained last frame stays
	 * readable after the child exited, until the manager is disposed) or
	 * undefined for unknown ids and rows that never got a parse pipeline.
	 */
	surface(id: string): TerminalSurface | undefined {
		if (this.#disposed) {
			return undefined;
		}
		return this.#records.get(id)?.surface;
	}

	/**
	 * Remove one row whose owned PTY has confirmed exit. This never signals a
	 * process: unknown rows, rows without an observed PTY exit, and every
	 * still-owned live process are left untouched. Persistent workspace/native
	 * data is outside the manager's cleanup ownership and is never removed.
	 * Returns true only when the row was removed; otherwise returns false.
	 */
	closeExited(id: string): boolean {
		const record = this.#records.get(id);
		if (!record || !record.pty || !record.ptyExited) {
			return false;
		}
		// The TUI's exit is not this backend's exit: a row whose owned Codex backend has
		// not settled still owns that process, and removing the row would strand it.
		if (ownsUnsettledCodexBackend(record)) {
			return false;
		}
		this.#detachRow(record);
		return true;
	}

	/**
	 * Remove one terminal `error` row that owns no live or unsettled child.
	 *
	 * This is the deliberate error-row cleanup for a failed launch: it never
	 * signals a process, never touches workspace/native files, and never
	 * affects a sibling. It refuses unless the exact record is still in the
	 * map, its own asynchronous launch has positively finished, and the row is
	 * terminally errored. A row that still owns its original PTY refuses while
	 * that child has no confirmed exit; once the exact owned exit is observed
	 * the removal is delegated to {@linkcode closeExited}, preserving that
	 * strict actual-exit-only path and its cleanup exactly. A row that never
	 * created a child is removable only when the failed launch has positively
	 * completed cleanup — its registration and profile admission releases
	 * actually returned (or there was nothing to release) and any saved-session
	 * reservation was cleared. A missing handle, an idempotency latch set before
	 * a throwing release, stale status, an unknown PID, or a false busy/zero
	 * count is never evidence of that. Returns true only when the row was
	 * removed.
	 */
	closeError(id: string): boolean {
		const record = this.#records.get(id);
		if (!record || this.#disposed || record.lifecycle !== "error" || !record.launchSettled) {
			return false;
		}
		if (record.pty) {
			// The original owned child exists: only its own confirmed exit may
			// release it, through the strict exited-row path.
			return record.ptyExited ? this.closeExited(id) : false;
		}
		// No TUI was ever created, but an owned backend child of this very launch may
		// still be live: an unsettled one keeps this row, exactly as an unsettled PTY does.
		if (ownsUnsettledCodexBackend(record)) {
			return false;
		}
		// No child was ever created. Require positively completed cleanup of the
		// failed launch (registration and profile release actually returned, and
		// any saved-session reservation was cleared) instead of an idempotency
		// latch, a missing handle, or UI flags.
		if (!record.registrationReleaseSettled || !record.profileReleaseSettled || record.savedReservation !== undefined) {
			return false;
		}
		this.#detachRow(record);
		return true;
	}

	/**
	 * Detach one already-removable row (no live/unsettled owned child) from the
	 * live map, then dispose only its manager-owned in-memory bookkeeping with
	 * the scoped, idempotent cleanup helpers. Nothing on disk is touched and no
	 * process is signaled. Callers must have established removability.
	 */
	#detachRow(record: ManagedInstance): void {
		// Detach first so even synchronous callbacks caused by cleanup (or
		// callbacks already queued by the PTY/status source) are stale before
		// any retained resource is disposed, and cannot resurrect or retarget
		// this row.
		this.#records.delete(record.id);
		// No surface may keep displaying (or sizing) a row that is gone.
		this.#retireViewerTargets(record.id);
		// A removed row retires its OPTIONAL native status source too: its broker
		// callbacks stop now, and its staged private files are released at the end of this
		// teardown, once this row's own settlement gate below can be evaluated.
		const statusRun = record.nativeStatusRun;
		this.#retireNativeStatusRun(statusRun);
		this.#releaseRegistration(record);
		this.#disposeDataListener(record);
		this.#disposeExitListener(record);
		this.#disposeReadErrorListener(record);
		try {
			record.surface?.dispose();
		} catch {
			// Teardown is scoped to this already-detached row; still notify removal.
		}
		record.surface = undefined;
		record.registration = undefined;
		record.profile = undefined;
		record.pty = undefined;
		record.stopPromise = undefined;
		// Removability already required a settled owned backend; this is the idempotent
		// latch, so a resource can never outlive the row that owns it.
		this.#retireOwnedCodexBackend(record.nativeCodexBackend);
		this.#releaseNativeStatusArtifacts(record, statusRun);
		this.#releaseNativeInitialPrompt(record);
		this.#safeChanged(record.id);
	}

	/** Stop ONLY this exact owned row; removal is a separate actual-exit-only operation. */
	async stop(id: string, options: { readonly confirmed: boolean }): Promise<StopInstanceResult> {
		const record = this.#records.get(id);
		if (!record || this.#disposed || this.#stopping) return { status: "unavailable", forced: false };
		// A row can own live work with no TUI at all: an owned Codex backend retained while
		// its launch is still awaiting readiness is exactly that. Such a row stays stoppable
		// — its operator's stop retires the backend and finishes the pending launch — and it
		// is never reported as "exited" while either of its two processes is unsettled.
		const ownsBackendWork = ownsUnsettledCodexBackend(record);
		if (!record.pty && !ownsBackendWork) {
			// The third shape of owned work is a launch that has produced NOTHING yet: its
			// provider is still preparing, so there is no PTY and no backend to retire. For
			// an owned-capable Codex row that window is still this manager's own row and
			// still its own responsibility, so a confirmed Stop closes admission, retires
			// this run's observation path, and publishes the row-level cancellation the
			// launch races — which is what makes a later provider answer create neither a
			// backend nor a TUI. Without that intent retained here, a stopped row would
			// simply launch when its provider finally returned.
			if (record.cloneController || this.#pendingOwnedCodexPreparation(record)) {
				if (options?.confirmed !== true) return { status: "confirmation-required", forced: false };
				record.stopAdmissionClosed = true;
				this.#closeStartupInput(record, true);
				this.#retireNativeStatusRun(record.nativeStatusRun);
				record.cloneController?.abort();
				this.#cancelNativeLaunch(record);
				return { status: "unconfirmed", forced: ownedForceEscalationAttempted(record) };
			}
			return { status: "unavailable", forced: ownedForceEscalationAttempted(record) };
		}
		const outcome = (): StopInstanceResult => ({
			status: (!record.pty || record.ptyExited) && !ownsUnsettledCodexBackend(record) ? "exited" : "unconfirmed",
			forced: ownedForceEscalationAttempted(record),
		});
		if (record.ptyExited && !ownsBackendWork) return outcome();
		if (record.stopPromise) { await record.stopPromise; return outcome(); }
		let alreadyRequested = false;
		if (options?.confirmed !== true) {
			// With no TUI yet there are no session facts to prove an idle child, so an
			// unconfirmed stop is refused; a CONFIRMED stop below still closes admission,
			// retires this row's owned backend, and unblocks its launch.
			if (!record.pty || !hasCompleteSessionIdle(record)) return { status: "confirmation-required", forced: false };
			const registration = record.registration;
			if (!registration || record.registrationReleased) return { status: "confirmation-required", forced: false };
			let shutdown: InstanceStatusRegistration["shutdown"];
			try {
				shutdown = registration.shutdown;
			} catch {
				return { status: "confirmation-required", forced: false };
			}
			if (typeof shutdown !== "function") return { status: "confirmation-required", forced: false };
			// Fence child-originated spawn requests before the authenticated
			// shutdown preflight can yield. A positive idle-only rejection below
			// reopens admission because no stop was actually accepted.
			record.stopAdmissionClosed = true;
			// The startup input phase does NOT reopen with admission: it is sticky.
			this.#closeStartupInput(record, true);
			// Register before the public request, because it may synchronously exit.
			// This bounded preflight never sends a fallback signal or force attempt.
			const exit = this.#waitForExit(record, DEFAULT_SHUTDOWN_GRACE_MS);
			let request: Promise<StatusShutdownResult | undefined>;
			try {
				request = Promise.resolve(shutdown.call(registration, { requireIdle: true })).catch(() => undefined);
			} catch {
				return { status: "confirmation-required", forced: false };
			}
			const first = await Promise.race([
				request.then((result) => ({ kind: "request" as const, result })),
				exit.then((exited) => ({ kind: "exit" as const, exited })),
			]);
			if (record.ptyExited) return outcome();
			if (this.#records.get(id) !== record || this.#disposed) return { status: "unavailable", forced: ownedForceEscalationAttempted(record) };
			if (first.kind !== "request" || !validShutdownRequest(first.result)) {
				if (first.kind === "request" && first.result?.status === "not-idle") {
					record.stopAdmissionClosed = false;
				}
				return { status: "confirmation-required", forced: ownedForceEscalationAttempted(record) };
			}
			alreadyRequested = true;
		} else {
			// Explicit confirmation starts this exact row's terminal stop path.
			record.stopAdmissionClosed = true;
			this.#closeStartupInput(record, true);
		}
		await this.#gracefulStop(record, DEFAULT_SHUTDOWN_GRACE_MS, DEFAULT_SHUTDOWN_KILL_MS, alreadyRequested);
		return outcome();
	}

	/**
	 * Launch one independently owned instance and resolve with its row id. The
	 * optional `controls` are the owning host's caller-scoped opt-ins
	 * ({@linkcode CreateInstanceControls}); absent, the create is unchanged.
	 */
	create(options: CreateInstanceOptions, controls?: CreateInstanceControls): Promise<string> {
		return this.#createInstance(options, controls);
	}

	/**
	 * The one native create path, shared verbatim by the public {@linkcode create}
	 * and the guarded saved Resume handoff. Private so a guarded handoff can never be
	 * redirected through an overridden or injected method.
	 */
	async #createInstance(options: CreateInstanceOptions, controls?: CreateInstanceControls): Promise<string> {
		if (this.#disposed || this.#stopping) {
			throw new Error("session-host: the instance manager is shut down; no new instances can be created");
		}
		const backend = resolveSessionBackend(options?.backend);
		const nativeCliTarget = options?.nativeCliTarget === undefined
			? undefined
			: validateNativeCliTarget(options.nativeCliTarget);
		const label = isNativeCliBackend(backend)
			? sessionBackendDisplayLabel(backend)
			: (options?.label === undefined ? PI_SESSION_STARTING_LABEL : validateLabel(options.label));
		const workspace = options?.workspace;
		if (typeof workspace !== "string" || workspace === "") {
			throw new Error("session-host: create requires an explicit workspace directory");
		}
		const profile = options.profile;
		if (profile !== undefined && typeof profile !== "string") {
			throw new Error("session-host: the instance profile directory must be a string");
		}
		const savedSession = options.savedSession;
		if (savedSession !== undefined && !isSavedSessionAdmission(savedSession)) {
			throw new Error("session-host: the saved-session selection is not a valid admission receipt; select from the current saved-conversation catalog");
		}
		// The exact saved header cwd determines the child workspace; a
		// conflicting explicit workspace is refused, never silently substituted.
		if (savedSession !== undefined && workspace !== savedSession.workspace) {
			throw new Error("session-host: a saved-session selection uses the conversation's recorded workspace");
		}
		const initialRequest = options.initialRequest === undefined ? undefined : validateInitialRequest(options.initialRequest);
		// Take one immutable snapshot before posting a row. Saved or resumed
		// conversations can never opt in to either form of creation.
		let createWorkspace;
		try {
			createWorkspace = parseWorkspaceCreation(options.createWorkspace);
		} catch {
			throw new Error("session-host: the create-workspace option must be a boolean or a valid clone request");
		}
		const clone = typeof createWorkspace === "object" ? createWorkspace : undefined;
		const cloneStillAuthorized = controls?.cloneStillAuthorized;
		if (createWorkspace && savedSession !== undefined) {
			throw new Error("session-host: a saved conversation uses its recorded workspace; it cannot be combined with workspace creation");
		}
		if (createWorkspace && options.nativeResumeConversationId !== undefined) {
			throw new Error("session-host: a native conversation resume cannot be combined with workspace creation");
		}
		if (initialRequest !== undefined && savedSession !== undefined) {
			throw new Error("session-host: a fresh initial request cannot be combined with a saved conversation");
		}
		// A native CLI row is an ordinary provider child, so every Pi-specific launch
		// input is refused here — before any row, reservation, or callback exists —
		// and a native request is never quietly served as a Pi launch. A Pi row never
		// gets a configured native launch target either: an explicit operator choice
		// that cannot apply is refused rather than silently ignored.
		if (isNativeCliBackend(backend)) {
			if (this.#nativeCliLaunch === undefined) {
				throw new Error("session-host: this host has no native CLI launch provider, so the requested backend cannot start");
			}
			if (profile !== undefined) {
				throw new Error("session-host: a native CLI row never uses a Pi profile directory");
			}
			if (savedSession !== undefined) {
				throw new Error("session-host: a native CLI row never opens a Pi saved conversation");
			}
			// A native startup request creates a fresh conversation, never a restoration.
			if (initialRequest !== undefined && options.nativeResumeConversationId !== undefined) {
				throw new Error("session-host: a native startup request cannot be combined with a conversation resume");
			}
			if (initialRequest !== undefined && options.label !== undefined) {
				throw new Error("session-host: a native startup request carries its own title; no separate label is accepted");
			}
		} else if (nativeCliTarget !== undefined) {
			throw new Error("session-host: a native CLI launch target is only valid for a native CLI backend");
		}
		// The owner-only restoration intent is admitted only as one exact provider UUID
		// for a native CLI row, before any row, reservation, or callback exists.
		const nativeResumeConversationId = options.nativeResumeConversationId;
		if (nativeResumeConversationId !== undefined) {
			if (!isNativeCliBackend(backend)) {
				throw new Error("session-host: a native conversation resume is only valid for a native CLI backend");
			}
			if (!isNativeConversationId(nativeResumeConversationId)) {
				throw new Error("session-host: the native conversation resume id must be an exact provider conversation id");
			}
		}
		const claudeAttachLaunchId = options.claudeAttachLaunchId;
		if (claudeAttachLaunchId !== undefined && (backend !== "claude" || nativeResumeConversationId === undefined
			|| !/^[0-9a-f]{32}$/u.test(claudeAttachLaunchId))) {
			throw new Error("session-host: an exact Claude attach route requires a saved Claude conversation");
		}
		// #953: the startup-restore wait is an owner-private affordance of exactly
		// one automatic restoration of one exact remembered Claude conversation. Any
		// other combination — a fresh start, a Codex or Pi row, a manual Retry that
		// carries no resume intent, or a malformed notice — is refused here, before
		// any row, reservation, or callback exists, so it can never quietly widen.
		const claudeRestoreWait = options.claudeRestoreWait;
		if (claudeRestoreWait !== undefined) {
			if (backend !== "claude" || nativeResumeConversationId === undefined
				|| claudeRestoreWait === null || typeof claudeRestoreWait !== "object"
				|| typeof claudeRestoreWait.onWaiting !== "function"
				|| (claudeRestoreWait.onConfigBackoff !== undefined && typeof claudeRestoreWait.onConfigBackoff !== "function")) {
				throw new Error("session-host: the Claude restore wait is only valid for one exact saved Claude conversation resume");
			}
		}
		// Synchronous known-owned duplicate fence and reservation BEFORE any
		// await: concurrent deliberate opens of the same saved conversation
		// cannot both spawn, including pending creations of siblings.
		if (savedSession !== undefined) {
			this.#assertSavedSessionAvailable(savedSession);
		}
		// #919: the owning host's deliberate blank New opts in to refusing a
		// positively missing workspace here — after every validation above and in
		// the same synchronous stretch as the row post below, so nothing yields
		// between this read and the row. Only an exact ENOENT refuses; anything else
		// continues into the unchanged create and its ordinary launch checks.
		if (controls?.refuseMissingWorkspace === true && !createWorkspace && isWorkspaceDirectoryMissing(workspace)) {
			throw missingWorkspaceRefusal();
		}
		const id = randomUUID();
		// Row posted (resource ownership starts here) before any async step.
		const record: ManagedInstance = {
			id,
			label,
			nativeSession: null,
			workspace,
			agentDir: "",
			lifecycle: "starting",
			createdAtMs: performance.now(),
			...(options.backend === undefined ? {} : { backend }),
			...(isNativeCliBackend(backend)
				? {
					nativeCliTarget: nativeCliTarget ?? NATIVE_CLI_DEFAULT_TARGET_IDS[backend],
					...(nativeResumeConversationId === undefined
						? {}
						: { nativeResumeConversationId, nativeConversationId: nativeResumeConversationId }),
					nativeConversationConfirmed: false,
					nativeConversationLive: false,
					...(claudeAttachLaunchId === undefined ? {} : { claudeAttachLaunchId }),
				}
				: {}),
			busy: null,
			pendingInput: null,
			inputSurface: false,
			backgroundTasks: null,
			backgroundShells: null,
			activeTasks: null,
			activeShells: null,
			activityRefreshAttempts: 0,
			activityRefreshEpisodeOpen: false,
			statusRevision: 0,
			nativeStatusObserverGeneration: 0,
			// A native CLI row's launch is in preparation from the moment this row exists,
			// so a confirmed Stop can cancel it before any child of it is created.
			nativeCliLaunchPending: isNativeCliBackend(options.backend),
			...(clone ? { cloneController: new AbortController() } : {}),
			activity: [],
			cols: this.#cols,
			rows: this.#rows,
			geometryRevision: 0,
			lastInputOrdinal: 0,
			startupInputOpen: false,
			// #953: only the one opted-in restoration carries a wait, and its
			// controller is created with the row so no later step can miss it.
			...(claudeRestoreWait === undefined
				? {}
				: { nativeRestoreWait: { onWaiting: claudeRestoreWait.onWaiting,
					onConfigBackoff: claudeRestoreWait.onConfigBackoff, controller: new AbortController() } }),
			savedReservation: savedSession !== undefined
				? { sessionId: savedSession.sessionId, file: savedSession.file }
				: undefined,
			launchSettled: false,
			profileReleased: false,
			profileReleaseSettled: false,
			registrationReleased: false,
			registrationReleaseSettled: false,
			ptyExited: false,
			stopAdmissionClosed: false,
			sigtermSent: false,
			sigkillSent: false,
			exitWaiters: [],
		};
		this.#records.set(id, record);
		this.#logSession(record, {
			event: "session.create", current: "starting", outcome: "started",
			reason: claudeAttachLaunchId !== undefined ? "attach"
				: nativeResumeConversationId !== undefined || savedSession !== undefined ? "restore" : "create",
		});
		this.#logStatus(record, "create");
		this.#safeChanged(id);
		const launch = this.#launchInstance(record, {
			workspace,
			profile,
			savedSession,
			initialRequest,
			...(nativeCliTarget === undefined ? {} : { nativeCliTarget }),
			...(createWorkspace === true ? { createWorkspace: true } : {}),
			...(clone ? { clone, cloneStillAuthorized } : {}),
		});
		this.#inflightCreates.add(launch);
		try {
			await launch;
		} finally {
			this.#inflightCreates.delete(launch);
			// This exact row's launch has positively finished: no later spawn can
			// occur for it, whatever the launch settled as. The flag is per record,
			// so a sibling's pending or failing launch can never qualify this row.
			record.cloneController = undefined;
			record.launchSettled = true;
		}
		return id;
	}

	/**
	 * Refuse a saved-session admission that a known-owned row already holds:
	 * an active reservation (pending or live creation) with the same session id
	 * or exact file, or a live row whose last-observed current native binding
	 * is the same conversation. Exited and removed rows never block reopening.
	 */
	#assertSavedSessionAvailable(admission: SavedSessionAdmission): void {
		for (const record of this.#records.values()) {
			const live = Boolean(record.pty && !record.ptyExited);
			if (!live && record.savedReservation === undefined) continue;
			if (record.savedReservation !== undefined
				&& (record.savedReservation.sessionId === admission.sessionId
					|| record.savedReservation.file === admission.file)) {
				throw new Error("session-host: the saved conversation is already open in this host");
			}
			if (live && record.knownNativeSessionId === admission.sessionId) {
				throw new Error("session-host: the saved conversation is already open in this host");
			}
		}
	}

	/**
	 * Known-owned bindings for saved-conversation admission and deletion
	 * fencing: separately tagged current ID/file observations, exact admitted
	 * reservations (including pending creations), and historical ID-only
	 * launch fences. Data only — no process discovery, scan, daemon, or lock.
	 * Exited and removed rows contribute nothing, and so does every row this
	 * manager knows to be a native CLI child: a Claude or Codex row never loads,
	 * reserves, or rebinds a Pi conversation, so it is not evidence about one.
	 */
	ownedLiveSessions(): readonly OwnedLiveSession[] {
		return this.#ownedSessionCensus();
	}

	/**
	 * Private, side-effect-free census behind {@linkcode ownedLiveSessions}: read
	 * only from this manager's own records, never through a public or overridable
	 * method, so the guarded saved primitives can consult it after a caller's final
	 * authorization with no foreign code in between.
	 */
	#ownedSessionCensus(): OwnedLiveSession[] {
		const sessions: OwnedLiveSession[] = [];
		for (const record of this.#records.values()) {
			// A known native CLI row owns no Pi conversation at all: it contributes
			// neither a current binding nor an unknown-binding placeholder, so a
			// provider child never blocks a Pi saved conversation. An unknown Pi row
			// still contributes exactly what it did before.
			if (isNativeCliRow(record)) continue;
			const live = Boolean(record.pty && !record.ptyExited);
			if (!live && record.savedReservation === undefined) continue;
			if (record.savedReservation !== undefined) {
				// Keep the initial exact admission as its own paired binding. It is
				// never reused as the current native file after /new or /resume.
				sessions.push({
					kind: "reservation",
					id: record.savedReservation.sessionId,
					file: record.savedReservation.file,
				});
			}
			if (live) {
				// Emit a current binding even when no native metadata/path is
				// available: deletion then refuses instead of treating absence as
				// evidence that this child is unrelated.
				sessions.push({
					kind: "current",
					...(record.nativeSession ? { id: record.nativeSession.sessionId } : {}),
					...(record.currentNativeSessionFile === undefined ? {} : { file: record.currentNativeSessionFile }),
				});
				// Preserve the historical ID duplicate fence for launch admission,
				// but never present that retained ID as deletion evidence.
				if (record.knownNativeSessionId !== undefined
					&& record.knownNativeSessionId !== record.nativeSession?.sessionId) {
					sessions.push({ kind: "known-id", id: record.knownNativeSessionId });
				}
			}
		}
		return sessions;
	}

	/**
	 * Deletion-safety census from this manager's own records: the private census
	 * plus one explicit binding-less entry whenever a live child has no current
	 * native tuple. This is the same rule as the service's
	 * `savedDeletionOwnedSessions`, read privately instead of through the public
	 * `list()`/`ownedLiveSessions()` callouts.
	 */
	#savedDeletionCensus(): OwnedLiveSession[] {
		const sessions = this.#ownedSessionCensus();
		for (const record of this.#records.values()) {
			if (isNativeCliRow(record)) continue;
			if (record.pty && !record.ptyExited && !record.nativeSession) {
				sessions.push({});
				break;
			}
		}
		return sessions;
	}

	/**
	 * Guarded native saved-conversation Resume (the primitive a later remote
	 * provider calls). The existing local admit/create path is unchanged.
	 *
	 * Fail-closed order, every step before the create invocation synchronous:
	 * 1. pure pre-authorization gates — this manager's stop/dispose latches, a
	 *    callable guard, and membership of the exact row in a branded catalog;
	 * 2. the caller's final guard, exactly once (only `true` authorizes);
	 * 3. with no await and no foreign callback from here to the handoff: the
	 *    stop/dispose latches again, this manager's private census, and the actual
	 *    native admission (catalog revision, sessions root/project, file type, inode,
	 *    header id/cwd, existing workspace, known-owned duplicates);
	 * 4. the protected invocation — the same private native create path `create`
	 *    uses, with the branded admission and its recorded workspace, so its
	 *    synchronous reservation and duplicate fence and the launch-time admission
	 *    revalidation all still apply.
	 *
	 * Only step 1–3 can yield `refused`. Once step 4 is invoked the work is accepted
	 * owner work: it is classified from this manager's own record like
	 * `startSession` does and is never stopped, cancelled, retried, or reported as
	 * refused because authorization was lost later.
	 */
	async startSavedSession(
		catalog: SavedSessionCatalog,
		row: SavedSessionRow,
		authorize: SavedMutationAuthorization,
	): Promise<GuardedSavedResumeResult> {
		if (this.#disposed || this.#stopping) return { status: "refused", reason: "unavailable" };
		if (typeof authorize !== "function") return { status: "refused", reason: "not-authorized" };
		if (!isSavedSessionCatalog(catalog) || !catalog.rows.includes(row)) {
			return { status: "refused", reason: "unknown-row" };
		}
		if (!callerAuthorized(authorize)) return { status: "refused", reason: "not-authorized" };
		// From the guard's return to the handoff: own facts and native checks only.
		if (this.#disposed || this.#stopping) return { status: "refused", reason: "unavailable" };
		let admitted: SavedSessionAdmissionResult;
		try {
			admitted = admitSavedSession(catalog, row, { ownedLiveSessions: this.#ownedSessionCensus() });
		} catch {
			return { status: "refused", reason: "unknown-row" };
		}
		if (admitted.status !== "admitted") return { status: "refused", reason: admitted.reason };
		const admission = admitted.admission;
		// The protected invocation. Its synchronous prefix posts the row and the
		// reservation before anything can yield.
		const launch = this.#createInstance({ workspace: admission.workspace, savedSession: admission });
		let id: string;
		try {
			id = await launch;
		} catch (error) {
			return isOwnedDuplicateLaunchError(error) ? { status: "duplicate" } : { status: "failed" };
		}
		// A create that settled while this manager began stopping may own a child
		// that is no longer observable as usable: claim no result.
		if (this.#disposed || this.#stopping) return { status: "unknown" };
		const record = this.#records.get(id);
		if (record === undefined || record.lifecycle === "error" || record.lifecycle === "starting") {
			return { status: "not-ready" };
		}
		return { status: "started", id };
	}

	/**
	 * Guarded native saved-conversation Delete (the primitive a later remote
	 * provider calls). The existing local deletion path is unchanged.
	 *
	 * Pure pre-authorization gates (stop/dispose latches, a callable guard, exact
	 * row membership in a branded catalog) run first. The existing native
	 * trash-first `deleteSavedSessionFile` then runs with this manager's OWN
	 * validation, which it calls immediately before EACH mutation stage: the
	 * caller's guard, then — synchronously, with no foreign callback — the
	 * stop/dispose latches, this manager's private deletion census (current files,
	 * exact reservations, historical ids, and an explicit unknown binding for a live
	 * child without a tuple), and the actual native deletion validation (revision,
	 * root/project, file type, inode, header). A missing workspace stays deletable
	 * exactly as locally. A replacement or authorization loss observed after trash
	 * therefore prevents the unlink fallback.
	 *
	 * The manager tracks whether the trash or unlink handoff was ever invoked:
	 * `refused` only before either, `deleted` for native success whatever happens to
	 * authorization afterwards, and `unconfirmed` once a handoff may have run.
	 */
	deleteSavedSession(
		catalog: SavedSessionCatalog,
		row: SavedSessionRow,
		authorize: SavedMutationAuthorization,
	): GuardedSavedDeletionResult {
		if (this.#disposed || this.#stopping) return { status: "refused", reason: "unavailable" };
		if (typeof authorize !== "function") return { status: "refused", reason: "not-authorized" };
		if (!isSavedSessionCatalog(catalog) || !catalog.rows.includes(row)) {
			return { status: "refused", reason: "unknown-row" };
		}
		// A minted row is frozen catalog data: reading its path runs no foreign code.
		const file = row.file;
		const adapters = savedDeletionAdaptersForTests;
		const trashHandoff = adapters?.spawnSync ?? nodeSpawnSync;
		const unlinkHandoff = adapters?.unlink ?? unlinkSync;
		let trashInvoked = false;
		let unlinkInvoked = false;
		let stageRefusal: GuardedSavedDeletionRefusalReason | undefined;
		const validate = (): string | undefined => {
			stageRefusal = this.#guardedSavedDeletionRefusal(catalog, row, authorize);
			return stageRefusal;
		};
		// Each wrapper records the handoff BEFORE invoking it: whatever the handoff
		// then does (including reentering this manager), it may have run.
		const trash = ((command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => {
			trashInvoked = true;
			return trashHandoff(command, args, options);
		}) as unknown as typeof nodeSpawnSync;
		const unlink = (path: string): void => {
			unlinkInvoked = true;
			unlinkHandoff(path);
		};
		let result: SavedSessionDeletionResult;
		try {
			result = deleteSavedSessionFile(file, { validate, spawnSync: trash, unlink });
		} catch {
			return trashInvoked || unlinkInvoked
				? { status: "unconfirmed", trashInvoked, unlinkInvoked }
				: { status: "refused", reason: "unavailable" };
		}
		if (result.ok === true) return { status: "deleted", method: result.method };
		if (!trashInvoked && !unlinkInvoked) {
			return { status: "refused", reason: stageRefusal ?? "unavailable" };
		}
		return {
			status: "unconfirmed",
			trashInvoked,
			unlinkInvoked,
			...(!unlinkInvoked && stageRefusal !== undefined ? { fallbackRefusal: stageRefusal } : {}),
		};
	}

	/**
	 * One guarded deletion stage check: the caller's guard, then only this
	 * manager's own facts and the native validation, with nothing foreign after the
	 * guard. Never throws.
	 */
	#guardedSavedDeletionRefusal(
		catalog: SavedSessionCatalog,
		row: SavedSessionRow,
		authorize: SavedMutationAuthorization,
	): GuardedSavedDeletionRefusalReason | undefined {
		if (!callerAuthorized(authorize)) return "not-authorized";
		if (this.#disposed || this.#stopping) return "unavailable";
		try {
			return validateSavedSessionDeletion(catalog, row, { ownedLiveSessions: this.#savedDeletionCensus() });
		} catch {
			return "unknown-live-binding";
		}
	}

	/**
	 * Rename only the currently observed native conversation through its
	 * authenticated registration. The expected tuple is checked before and
	 * after the broker call; stale/released owners never receive an optimistic
	 * caption update.
	 */
	async rename(id: string, request: StatusRenameRequest): Promise<StatusRenameResult> {
		const record = this.#records.get(id);
		const requestId = randomUUID();
		const expectedSessionId = request?.expectedSessionId;
		const expectedSessionEpoch = request?.expectedSessionEpoch;
		const name = request?.name;
		const observed = (): { observedSessionId: string | null; observedSessionEpoch: number | null } => ({
			observedSessionId: record?.nativeSession?.sessionId ?? null,
			observedSessionEpoch: record?.nativeSession?.epoch ?? null,
		});
		const result = (status: StatusRenameResult["status"], resultId: string = requestId): StatusRenameResult => ({
			requestId: resultId,
			status,
			...(typeof expectedSessionId === "string" ? { expectedSessionId } : {}),
			...(Number.isSafeInteger(expectedSessionEpoch) ? { expectedSessionEpoch } : {}),
			...observed(),
		});
		if (!isValidNativeSessionId(expectedSessionId)
			|| !Number.isSafeInteger(expectedSessionEpoch) || expectedSessionEpoch <= 0) {
			return result("invalid-request");
		}
		if (!isValidRenameName(name)) return result("invalid-name");
		if (!record || this.#disposed || !record.registration || record.registrationReleased) {
			return result(record ? "disconnected" : "unavailable");
		}
		if (!record.nativeSession) return result("unavailable");
		if (record.nativeSession.sessionId !== expectedSessionId || record.nativeSession.epoch !== expectedSessionEpoch) {
			return result("stale-session");
		}
		const registration = record.registration;
		if (typeof registration.rename !== "function") return result("unavailable");
		let brokerResult: StatusRenameResult;
		try {
			brokerResult = await registration.rename({ expectedSessionId, expectedSessionEpoch, name });
		} catch {
			return result("disconnected");
		}
		if (this.#records.get(id) !== record || record.registration !== registration || record.registrationReleased) {
			return result("disconnected", brokerResult.requestId);
		}
		if (!record.nativeSession
			|| record.nativeSession.sessionId !== expectedSessionId
			|| record.nativeSession.epoch !== expectedSessionEpoch) {
			return result("stale-session", brokerResult.requestId);
		}
		const statuses: readonly StatusRenameResult["status"][] = [
			"renamed", "stale-session", "unavailable", "invalid-name", "setter-failed",
			"verification-failed", "busy", "timeout", "disconnected", "invalid-request",
		];
		if (!brokerResult || typeof brokerResult.requestId !== "string" || !statuses.includes(brokerResult.status)
			|| brokerResult.expectedSessionId !== expectedSessionId
			|| brokerResult.expectedSessionEpoch !== expectedSessionEpoch) {
			return result("verification-failed", typeof brokerResult?.requestId === "string" ? brokerResult.requestId : requestId);
		}
		return result(brokerResult.status, brokerResult.requestId);
	}

	/** Write input to the explicitly addressed known-alive child. Never a fallback. */
	write(id: string, data: string | Buffer): void {
		this.#assertUsable("write");
		if (typeof data !== "string" && !Buffer.isBuffer(data)) {
			throw new Error("session-host: instance input must be a string or Buffer");
		}
		const record = this.#records.get(id);
		if (!record) {
			throw new Error("session-host: unknown instance id; input is routed to explicit ids only");
		}
		const pty = record.pty;
		if (!pty || record.ptyExited || record.lifecycle !== "alive") {
			throw new Error(`session-host: instance ${id} is not accepting input (lifecycle ${record.lifecycle})`);
		}
		// Local user input only. There is deliberately no origin parameter: a
		// viewer cannot route input through this seam in this phase, and an opaque
		// viewer token alone would be no grant.
		if (data.length > 0) {
			// Nonempty owner-local user input is about to be handed to the child, so the
			// previous controller stops being the copy recipient NOW: a write that
			// partially reaches the child and then throws leaves nobody attributed until
			// a later input write actually returns. Empty writes and terminal protocol
			// replies never reach here and change nothing.
			record.lastInputController = undefined;
		}
		this.#writeChildInput(record, pty, data);
		// Only bytes that actually left for this child count: on ANY hosted row this
		// makes the owner the current recipient of that row's host-side copy capture.
		// A hosted Pi row whose seam is closed throws above and never reaches here.
		this.#noteHostLocalInput(record, data);
	}

	/**
	 * Update the geometry of every live instance: both instances the
	 * frontend shows and hidden ones (hiding or switching is a frontend
	 * concern; the manager never stops a child for selection or hiding). This is
	 * the host-wide operation for a host that gives every child one shared
	 * geometry; a host that sizes each session by its own viewers uses
	 * {@linkcode resizeInstance} through the viewer seam instead, and rows with no
	 * viewers of their own keep their last size.
	 */
	resize(cols: number, rows: number): void {
		this.#assertUsable("resize");
		validateDimension(cols, "cols");
		validateDimension(rows, "rows");
		this.#cols = cols;
		this.#rows = rows;
		for (const record of this.#records.values()) {
			// A finished child keeps its frozen frame; only rows that can still
			// run (or have not spawned yet) take the new geometry.
			if (record.ptyExited) {
				continue;
			}
			this.#applyGeometry(record, cols, rows);
		}
	}

	/**
	 * Adopt one host pane size as the initial-sizing rule for rows created from
	 * now on (#474). Resizes nothing: a row nobody is viewing keeps its last
	 * canonical size, while a new row that has never been viewed starts at the
	 * host's current geometry, exactly as before per-session sizing.
	 */
	setInitialGeometry(cols: number, rows: number): void {
		this.#assertUsable("setInitialGeometry");
		validateDimension(cols, "cols");
		validateDimension(rows, "rows");
		this.#cols = cols;
		this.#rows = rows;
	}

	/**
	 * Resize exactly one addressed row (#474). Never touches a sibling: per-row
	 * geometry is deliberate and addressed, and an unknown, finished, or errored
	 * row is reported as not resized rather than guessed at. A row that has not
	 * spawned yet records the geometry its spawn will use.
	 */
	resizeInstance(id: string, cols: number, rows: number): boolean {
		this.#assertUsable("resizeInstance");
		validateDimension(cols, "cols");
		validateDimension(rows, "rows");
		const record = this.#records.get(id);
		if (!isViewableRow(record)) {
			return false;
		}
		return this.#applyGeometry(record as ManagedInstance, cols, rows);
	}

	/**
	 * The canonical content geometry of one row, or undefined for an unknown row.
	 * This is the manager's own fact (the size its PTY and surface have), so a
	 * frontend can fence stale hit targets on it without a second geometry store.
	 */
	instanceGeometry(id: string): SessionGeometry | undefined {
		const record = this.#records.get(id);
		if (record === undefined) {
			return undefined;
		}
		return { cols: record.cols, rows: record.rows, revision: record.geometryRevision };
	}

	/**
	 * Register one viewing surface (#474). The registration carries no authority
	 * over input, lifecycle, or another row; ids are never reused, so a stale
	 * callback can never address a newer surface. Returns undefined once this
	 * manager is stopping or disposed.
	 *
	 * The optional local-only options bind this surface to its owning host run and
	 * give it its own native copy sink. Both are stored in this viewer's own record
	 * and are immutable for its life; the published {@linkcode viewerState} facts and
	 * the no-argument call are unchanged, and no second viewer store exists. Binding
	 * them is what makes the surface eligible for {@linkcode readViewerInputSource}
	 * and {@linkcode writeViewerInput} later — it grants nothing by itself, and a
	 * callback is never an input authority.
	 */
	openViewer(options?: ViewerOpenOptions): SessionViewerState | undefined {
		if (this.#disposed || this.#stopping) {
			return undefined;
		}
		const viewer: ManagedViewer = {
			id: `viewer-${this.#nextViewerId++}`,
			sessionId: undefined,
			cols: undefined,
			rows: undefined,
			revision: 1,
		};
		if (options !== undefined) {
			// A closed, optional options object: only these two facts exist, and both are
			// immutable for the life of this viewer record.
			if (!isPlainRecord(options)
				|| !Object.keys(options).every((key) => key === "hostRunId" || key === "nativeClipboardSink")) {
				throw new Error("session-host: viewer registration options must be an absent or closed options object");
			}
			const hostRunId = options.hostRunId;
			if (hostRunId !== undefined) {
				if (typeof hostRunId !== "string" || !VIEWER_FACT_FIELD.test(hostRunId)) {
					throw new Error("session-host: viewer host run identity must be bounded printable text");
				}
				viewer.hostRunId = hostRunId;
			}
			const sink = options.nativeClipboardSink;
			if (sink !== undefined) {
				if (typeof sink !== "function") {
					throw new Error("session-host: viewer native clipboard sink must be a function");
				}
				viewer.nativeClipboardSink = (receipt) => { sink(receipt); };
			}
		}
		this.#viewers.set(viewer.id, viewer);
		return viewerState(viewer);
	}

	/** Current facts of one registered surface, or undefined once it is gone. */
	viewerState(viewerId: string): SessionViewerState | undefined {
		const viewer = this.#viewers.get(viewerId);
		return viewer === undefined ? undefined : viewerState(viewer);
	}

	/** Every registered surface currently displaying one row (copied facts). */
	sessionViewers(sessionId: string): SessionViewerState[] {
		const states: SessionViewerState[] = [];
		for (const viewer of this.#viewers.values()) {
			if (viewer.sessionId === sessionId) states.push(viewerState(viewer));
		}
		return states;
	}

	/**
	 * Change one surface's content target and/or pane size, then recompute only
	 * the sessions its change could affect: its previous target and its new one.
	 * A row's canonical geometry becomes the independent minimum columns and
	 * minimum rows over the surfaces that display it and contribute dimensions;
	 * with no contributing surface the row keeps its last size. No other row is
	 * ever resized, and no viewer gets exclusive control of anything.
	 */
	updateViewer(viewerId: string, update: SessionViewerUpdate = {}): SessionViewerUpdateResult {
		if (this.#disposed) {
			return { applied: false, reason: "disposed" };
		}
		const viewer = this.#viewers.get(viewerId);
		if (viewer === undefined) {
			return { applied: false, reason: "unknown-viewer" };
		}
		if (update.expectedRevision !== undefined && update.expectedRevision !== viewer.revision) {
			return { applied: false, reason: "stale" };
		}
		const target = update.sessionId === null ? undefined : update.sessionId ?? viewer.sessionId;
		const cols = update.cols === undefined ? viewer.cols : update.cols;
		const rows = update.rows === undefined ? viewer.rows : update.rows;
		if ((cols === undefined) !== (rows === undefined)) {
			return { applied: false, reason: "invalid-geometry" };
		}
		if (cols !== undefined) {
			try {
				validateDimension(cols, "cols");
				validateDimension(rows as number, "rows");
			} catch {
				return { applied: false, reason: "invalid-geometry" };
			}
		}
		if (target !== undefined && !isViewableRow(this.#records.get(target))) {
			// An unknown, exited, or errored row is never a content target, so a
			// late completion cannot resurrect a finished view or hold geometry for it.
			return { applied: false, reason: "unknown-session" };
		}
		const previous = viewer.sessionId;
		viewer.sessionId = target;
		viewer.cols = cols;
		viewer.rows = rows;
		viewer.revision += 1;
		if (previous !== undefined) this.#recomputeViewerGeometry(previous);
		if (target !== undefined && target !== previous) this.#recomputeViewerGeometry(target);
		return { applied: true, state: viewerState(viewer) };
	}

	/** Retire one surface. Its previous session keeps its last size for any viewer left. */
	closeViewer(viewerId: string): boolean {
		const viewer = this.#viewers.get(viewerId);
		if (viewer === undefined) {
			return false;
		}
		this.#viewers.delete(viewerId);
		if (viewer.sessionId !== undefined) this.#recomputeViewerGeometry(viewer.sessionId);
		return true;
	}

	/**
	 * The CURRENT immutable input scope of one registered surface, or undefined when
	 * this surface cannot take viewer input right now: it is unknown or retired, was
	 * registered without this host's run identity (or, for a Pi row, without its own
	 * copy sink), shows no row or a row that is gone/finished/stopping, is a Pi row
	 * whose registration is missing or released, or has no
	 * current native conversation outside its explicit startup phase. A hosted
	 * provider CLI row yields its process-incarnation source only while this manager
	 * still owns its live PTY and surface. Resolving never writes, resizes, queues,
	 * spawns, or changes any state, and the returned token describes the facts rather
	 * than granting anything.
	 *
	 * There is no terminal-text field on purpose: the input owner is the surface and
	 * its conversation, not the newest line on screen.
	 */
	readViewerInputSource(viewerId: string): NativeViewerAnyInputSource | undefined {
		const scope = this.#viewerInputScope(viewerId);
		return scope.ok ? scope.source : undefined;
	}

	/**
	 * Write viewer-origin input to exactly the row this viewer displays.
	 *
	 * Fail-closed order, all of it before any possible PTY write and with no await
	 * anywhere:
	 * 1. the request shape (a malformed request, empty bytes, or a dispatch larger
	 *    than the child's technical whole-dispatch assembly bound is refused);
	 * 2. the CURRENT scope — same manager, live row, exact unreleased registration,
	 *    known native tuple, and a mintable scope token; or, for a
	 *    hosted provider CLI row, this manager's live ownership of its PTY and surface
	 *    and that process incarnation's current private scope key;
	 * 3. EVERY expected source fact against the current one, including the canonical
	 *    geometry revision, this viewer's revision, the native tuple (or the native
	 *    CLI backend), the registration identity/generation, and the host run — an ABA
	 *    change (resized away and back, reselected, new run, new registration, new
	 *    epoch, a replaced child process, row exit, stop, release) is a refusal, and
	 *    nothing is ever inferred from the bytes;
	 * 4. the CURRENT input modes against the modes the bytes were made for, because
	 *    the same bytes mean something else in another mode (modes, descriptors, and
	 *    tokens are freshness evidence, never authority);
	 * 5. one more core-scope recheck after the modes read, in case a reentrant
	 *    observer changed the facts in between.
	 *
	 * Every hosted row's bytes — a Pi row's and a hosted provider CLI row's alike —
	 * are then written RAW to that row's own PTY. Nothing is framed and no child-side
	 * fence travels with them; what admits a write is the host's own proof, re-checked
	 * immediately before the write, that this viewer's scope token still verifies
	 * under the CURRENT key (the current native tuple for a Pi conversation source,
	 * the still-open startup phase for a Pi startup source, the current process
	 * incarnation for a provider source) and that this manager still owns the live
	 * row. A refusal never touches the child. Once the write seam was invoked, a throw
	 * is reported as `unknown` — never retried, queued, replayed, or re-routed.
	 */
	writeViewerInput(viewerId: string, request: NativeViewerInputRequest): NativeViewerInputResult {
		if (invalidViewerInputRequest(request)) {
			return { status: "refused", reason: "invalid-input" };
		}
		const scope = this.#viewerInputScope(viewerId);
		if (!scope.ok) {
			return { status: "refused", reason: scope.reason };
		}
		if (!sameAnyViewerInputSource(scope.source, request.expectedSource)) {
			return { status: "refused", reason: "stale-source" };
		}
		const modes = this.#readViewerInputModes(scope.record);
		if (modes === undefined) {
			return { status: "refused", reason: "modes-unavailable" };
		}
		if (!sameViewerInputModes(modes, request.expectedInputModes)) {
			return { status: "refused", reason: "stale-input-modes" };
		}
		const current = this.#viewerInputScope(viewerId);
		if (!current.ok) {
			return { status: "refused", reason: current.reason };
		}
		if (!sameAnyViewerInputSource(current.source, scope.source)
			|| current.source.sourceToken !== request.expectedSource.sourceToken) {
			return { status: "refused", reason: "stale-source" };
		}
		const pty = current.record.pty;
		if (pty === undefined) {
			return { status: "refused", reason: "row-unavailable" };
		}
		if (isNativeViewerNativeCliInputSource(current.source)) {
			// A hosted provider child takes its bytes RAW: there is no Pi registration,
			// no per-registration encoder, no framed origin, and no child-side fence for
			// it. The remaining fences are the owner's own: the current incarnation key,
			// live ownership of this exact handle, and a non-stopping row.
			return this.#writeNativeCliViewerInput(current.viewer, current.record, pty, current.source, request.data);
		}
		// A hosted Pi row's bytes go out RAW too — the same mechanism a hosted
		// provider row uses. There is no encoder, no framed origin, and no child-side
		// fence: every remaining fence is host-side and is re-checked immediately
		// before the write, exactly as the provider path does it.
		return this.#writePiViewerInput(
			current.viewer, current.record, pty, current.source, request.data,
		);
	}

	/**
	 * One read of the row's own current input modes, or undefined when they cannot be
	 * observed (no surface, or a throwing read). A refused modes read is never a
	 * guess: the caller writes nothing rather than send bytes whose meaning it cannot
	 * check.
	 */
	#readViewerInputModes(record: ManagedInstance): TerminalInputModes | undefined {
		const surface = record.surface;
		if (surface === undefined) {
			return undefined;
		}
		try {
			const modes = surface.inputModes();
			return isViewerInputModes(modes) ? modes : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Resolve one viewer's current input scope and mint its scope token from the
	 * exact registration this row holds. Every unresolvable case is a truthful
	 * refusal reason; nothing here mutates a row, a viewer, a surface, or a queue.
	 */
	#viewerInputScope(viewerId: string):
		| { readonly ok: true; readonly viewer: ManagedViewer; readonly record: ManagedInstance; readonly source: NativeViewerAnyInputSource }
		| { readonly ok: false; readonly reason: NativeViewerInputRefusal } {
		if (this.#disposed || this.#stopping) {
			return { ok: false, reason: "disposed" };
		}
		const viewer = this.#viewers.get(viewerId);
		if (viewer === undefined) {
			return { ok: false, reason: "unknown-viewer" };
		}
		// The row is read first only to learn whether this is a hosted provider row:
		// a hosted child has no copy producer, so requiring a copy destination of it
		// would be a rule about a thing that cannot exist. For every Pi row the
		// verifiable-scope requirement below is exactly what it always was.
		const rowId = viewer.sessionId;
		const record = rowId === undefined ? undefined : this.#records.get(rowId);
		const hostedCli = record !== undefined && isNativeCliBackend(record.backend);
		if (viewer.hostRunId === undefined || (!hostedCli && viewer.nativeClipboardSink === undefined)) {
			// Without this host's own run identity (and, for a Pi row, its own copy
			// destination) there is no verifiable scope at all.
			return { ok: false, reason: "no-input-source" };
		}
		if (rowId === undefined) {
			return { ok: false, reason: "row-unavailable" };
		}
		if (record === undefined) {
			return { ok: false, reason: "row-unavailable" };
		}
		if (hostedCli) {
			// A hosted provider child has no Pi registration, no bootstrap, no input
			// framing, and no copy producer, so every registration-based check below is
			// meaningless for it. Its scope is proven against this manager's own
			// ownership of the live PTY and the private key of that process incarnation.
			return this.#nativeCliViewerScope(viewer, record);
		}
		const registration = record.registration;
		if (registration === undefined || record.registrationReleased) {
			return { ok: false, reason: "row-unavailable" };
		}
		if (record.pty === undefined || record.ptyExited || record.lifecycle !== "alive" || record.stopAdmissionClosed) {
			return { ok: false, reason: "row-unavailable" };
		}
		if (record.nativeSession === null) {
			// The ONLY tuple-less source: this exact live, unreleased registration is
			// still in its sticky startup phase (before its first accepted status) and
			// the manager has never observed a conversation for this row. A missing,
			// cleared, or lost tuple is never reinterpreted as startup.
			if (!record.startupInputOpen
				|| record.knownNativeSessionId !== undefined
				|| record.lastNativeSession !== undefined) {
				return { ok: false, reason: "unknown-native-tuple" };
			}
			const startup = this.#viewerStartupInputSource(viewer, record, registration);
			if (startup === undefined) {
				return { ok: false, reason: "no-input-source" };
			}
			return { ok: true, viewer, record, source: startup };
		}
		const source = this.#viewerInputSource(viewer, record, registration);
		if (source === undefined) {
			// The current facts could not be described at all (for example a viewer
			// identity outside the bounded scope shape): no scope, no input.
			return { ok: false, reason: "no-input-source" };
		}
		return { ok: true, viewer, record, source };
	}

	/**
	 * Resolve one viewer's current input scope on a hosted provider CLI row and mint
	 * its `nvcli1` scope token (issue 277 native remote-input slice).
	 *
	 * A source exists only while every one of these is true of THIS record: the row's
	 * own recorded backend is a native CLI backend (never inferred from output or
	 * from a missing Pi tuple), the manager still holds its live, unexited PTY, the
	 * row has a surface whose modes can be read, the row is running and not inside a
	 * stop, the viewer has this host's run identity, and this incarnation's private
	 * scope key exists. A replacement child, an exit, a stop, a removed row, or a
	 * retired viewer yields no source. Nothing here writes, resizes, queues, spawns,
	 * or changes any state, and the returned token describes these facts instead of
	 * granting anything.
	 */
	#nativeCliViewerScope(
		viewer: ManagedViewer,
		record: ManagedInstance,
	):
		| { readonly ok: true; readonly viewer: ManagedViewer; readonly record: ManagedInstance; readonly source: NativeViewerNativeCliInputSource }
		| { readonly ok: false; readonly reason: NativeViewerInputRefusal } {
		if (this.#disposed || this.#stopping) {
			return { ok: false, reason: "disposed" };
		}
		if (record.pty === undefined || record.ptyExited || record.lifecycle !== "alive"
			|| record.stopAdmissionClosed || record.surface === undefined) {
			return { ok: false, reason: "row-unavailable" };
		}
		const incarnation = record.nativeCliIncarnation;
		if (incarnation === undefined) {
			// No private key for the current process incarnation means no describable
			// scope: this is a refusal, never a source with a placeholder identity.
			return { ok: false, reason: "row-unavailable" };
		}
		const facts = this.#viewerNativeCliScopeFacts(viewer, record);
		if (facts === undefined) {
			return { ok: false, reason: "no-input-source" };
		}
		const sourceToken = mintNativeViewerNativeCliScopeToken(incarnation, facts);
		if (sourceToken === undefined) {
			return { ok: false, reason: "no-input-source" };
		}
		const source: NativeViewerNativeCliInputSource = Object.freeze({
			hostRunId: facts.hostRunId,
			viewerId: facts.viewerId,
			viewerRevision: facts.viewerRevision,
			rowId: facts.rowId,
			phase: NATIVE_CLI_INPUT_PHASE,
			backend: facts.backend,
			geometry: Object.freeze({
				cols: facts.cols,
				rows: facts.rows,
				revision: facts.geometryRevision,
			}),
			sourceToken,
		});
		return { ok: true, viewer, record, source };
	}

	/**
	 * The immutable facts one viewer's native CLI scope commits to, read from the
	 * CURRENT record: run, viewer and revision, row, the row's own recorded backend,
	 * and canonical geometry and revision. Undefined when the row is not positively a
	 * native CLI row or the viewer carries no run identity. There is deliberately no
	 * conversation, registration, or PID field: a hosted provider child has none of
	 * those as public facts, and the process itself is bound only through the
	 * owner-private incarnation key these facts are committed under.
	 */
	#viewerNativeCliScopeFacts(
		viewer: ManagedViewer,
		record: ManagedInstance,
	): NativeViewerNativeCliScopeFacts | undefined {
		const hostRunId = viewer.hostRunId;
		const backend = record.backend;
		if (hostRunId === undefined || !isNativeCliBackend(backend)) {
			return undefined;
		}
		return Object.freeze({
			hostRunId,
			viewerId: viewer.id,
			viewerRevision: viewer.revision,
			rowId: record.id,
			backend,
			cols: record.cols,
			rows: record.rows,
			geometryRevision: record.geometryRevision,
		});
	}

	/**
	 * The one raw handoff of viewer input to a hosted provider child, reached only
	 * after the shared scope, source-equality, and mode fences have passed.
	 *
	 * The token is re-proved under the CURRENT incarnation key immediately before the
	 * write, so a source minted for an earlier child — or carrying a backend the row
	 * never recorded — verifies to false even when every public fact still matches.
	 * Ownership is then re-proved against the live record and this exact handle.
	 * Bytes go to the PTY exactly as the caller's translator produced them: no Pi
	 * framing, no encoder, and no child-side fence exists for this child. A throw
	 * after the write was invoked is `unknown`, never a retry.
	 */
	#writeNativeCliViewerInput(
		viewer: ManagedViewer,
		record: ManagedInstance,
		pty: InstancePty,
		source: NativeViewerNativeCliInputSource,
		data: string | Buffer,
	): NativeViewerInputResult {
		const incarnation = record.nativeCliIncarnation;
		const facts = this.#viewerNativeCliScopeFacts(viewer, record);
		if (incarnation === undefined || facts === undefined
			|| !verifyNativeViewerNativeCliScopeToken(incarnation, source.sourceToken, facts)) {
			return { status: "refused", reason: "stale-source" };
		}
		if (!this.#nativeCliInputAdmissible(record, pty)) {
			return { status: "refused", reason: "row-unavailable" };
		}
		// Every refusal is behind us and this nonempty user input is about to be handed
		// to the child, so the previous controller stops being the copy recipient NOW:
		// a write that partially reaches the child and then throws must not leave a
		// stale surface attributed for whatever the child copies next. A recipient is
		// established again only once a write actually returns.
		record.lastInputController = undefined;
		try {
			pty.write(data);
		} catch {
			// The seam was open when it was last checked and the write was invoked, so
			// whether the child received the bytes is genuinely unknown, and no surface
			// is attributed until a later input write succeeds.
			return { status: "unknown" };
		}
		// The bytes were handed to THIS child, so this surface is now the recipient of
		// any later copy capture on this incarnation. A refusal above never reaches here.
		this.#noteHostViewerInput(record, viewer.id, source.sourceToken, "native-cli", data);
		return { status: "submitted" };
	}

	/**
	 * The one raw handoff of viewer input to a hosted Pi child, reached only after the
	 * shared scope, source-equality, and mode fences have passed. It is the exact
	 * shape of {@linkcode #writeNativeCliViewerInput}: re-prove the token under the
	 * CURRENT key, re-check admission, clear the previous recipient, write RAW bytes,
	 * and only then record this viewer as the copy recipient.
	 *
	 * There is no encoder, no framed origin, and no child-side conversation fence for
	 * this child. The conversation-equivalent fences are host-side and immediate: a
	 * STARTUP token verifies only while this registration's startup phase is still
	 * open with no tuple ever observed, and a conversation token verifies against the
	 * CURRENT native tuple — so a `/new`, `/resume`, reload, replaced registration,
	 * closed startup phase, or retired viewer revision refuses before any byte moves.
	 * A throw after the write was invoked is `unknown`, never a retry.
	 */
	#writePiViewerInput(
		viewer: ManagedViewer,
		record: ManagedInstance,
		pty: InstancePty,
		source: NativeViewerInputSource | NativeViewerStartupInputSource,
		data: string | Buffer,
	): NativeViewerInputResult {
		const registration = record.registration;
		if (registration === undefined || record.registrationReleased) {
			return { status: "refused", reason: "row-unavailable" };
		}
		let scope: "conversation" | "startup";
		if (isNativeViewerStartupInputSource(source)) {
			// The startup phase is a host-side fact, never a tuple: the row must STILL
			// be before its first accepted status with no observed tuple at this exact
			// instant; a once-known or lost tuple never qualifies.
			if (!record.startupInputOpen || record.nativeSession !== null) {
				return { status: "refused", reason: "stale-source" };
			}
			const facts = this.#viewerStartupScopeFacts(viewer, record, registration);
			if (facts === undefined
				|| !verifyNativeViewerStartupScopeToken(registration.bootstrap, source.sourceToken, facts)) {
				return { status: "refused", reason: "stale-source" };
			}
			scope = "startup";
		} else {
			const facts = this.#viewerScopeFacts(viewer, record, registration);
			if (facts === undefined
				|| !verifyNativeViewerScopeToken(registration.bootstrap, source.sourceToken, facts)) {
				return { status: "refused", reason: "stale-source" };
			}
			scope = "conversation";
		}
		if (!this.#hostInputAdmissible(record, pty)) {
			return { status: "refused", reason: "row-unavailable" };
		}
		// Every refusal is behind us and this nonempty user input is about to be handed
		// to the child, so the previous controller stops being the copy recipient NOW.
		record.lastInputController = undefined;
		try {
			pty.write(data);
		} catch {
			// The seam was open when it was last checked and the write was invoked, so
			// whether the child received the bytes is genuinely unknown, and no surface
			// is attributed until a later input write succeeds.
			return { status: "unknown" };
		}
		// The bytes were handed to THIS child, so this viewer is now the recipient of
		// any later copy capture on this row. A refusal above never reaches here.
		this.#noteHostViewerInput(record, viewer.id, source.sourceToken, scope, data);
		return { status: "submitted" };
	}

	/**
	 * Ownership admission evaluated immediately before one raw native CLI write, and
	 * re-evaluated on every native status submit and invalidation: still the current
	 * record for its id, still holding this exact live PTY, not
	 * exited, not inside a stop, still a positively recorded native CLI row, and with
	 * this incarnation's private key still in hand. `false` means no byte leaves now and
	 * no observation is recorded; nothing is queued, retried, or retargeted.
	 */
	#nativeCliInputAdmissible(record: ManagedInstance, pty: InstancePty): boolean {
		return !this.#disposed && !this.#stopping
			&& this.#records.get(record.id) === record
			&& record.pty === pty && !record.ptyExited
			&& !record.stopAdmissionClosed
			&& record.lifecycle === "alive"
			&& isNativeCliBackend(record.backend)
			&& record.nativeCliIncarnation !== undefined;
	}

	/**
	 * The backend-neutral ownership admission evaluated immediately before one raw
	 * write to ANY hosted child and on every host-side copy capture: still the current
	 * record for its id, still holding this exact live PTY, not exited, not inside a
	 * stop, alive, and still holding THIS row's own process-identity key — the hosted
	 * provider incarnation's private secret, or this Pi row's own unreleased status
	 * registration. `false` means no byte leaves now and no recipient is recorded;
	 * nothing is queued, retried, or retargeted.
	 */
	#hostInputAdmissible(record: ManagedInstance, pty: InstancePty): boolean {
		if (this.#disposed || this.#stopping
			|| this.#records.get(record.id) !== record
			|| record.pty !== pty || record.ptyExited
			|| record.stopAdmissionClosed
			|| record.lifecycle !== "alive") {
			return false;
		}
		return isNativeCliBackend(record.backend)
			? record.nativeCliIncarnation !== undefined
			: record.registration !== undefined && !record.registrationReleased;
	}

	/**
	 * Record that nonempty bytes actually left for one hosted child as owner-local
	 * input, making the owner the recipient of any later copy capture on THIS
	 * incarnation. Called only after the write seam was invoked; an empty write, a
	 * refused write, or a terminal protocol reply never reaches it, and a prior viewer
	 * recipient is replaced rather than kept as a fallback.
	 */
	#noteHostLocalInput(record: ManagedInstance, data: string | Buffer): void {
		if (data.length === 0) {
			return;
		}
		const pty = record.pty;
		if (pty === undefined || !this.#hostInputAdmissible(record, pty)) {
			return;
		}
		record.lastInputOrdinal += 1;
		if (!isPointerOrFocusReport(data)) record.userInputSeen = true;
		record.lastInputController = Object.freeze({ kind: "local" as const, ordinal: record.lastInputOrdinal });
	}

	/**
	 * Record that one viewer's verified nonempty input actually left for this hosted
	 * child, making that viewer the recipient of any later copy capture on THIS
	 * incarnation. The viewer id, the exact scope token its input verified under, and
	 * the scope FAMILY of that token are kept so a later copy re-proves the CURRENT
	 * facts instead of trusting this cached destination and never carries a
	 * provider-family token onto the Pi copy lane (or the reverse).
	 */
	#noteHostViewerInput(
		record: ManagedInstance,
		viewerId: string,
		sourceToken: string,
		scope: HostCopyViewerController["scope"],
		data: string | Buffer,
	): void {
		const pty = record.pty;
		if (pty === undefined || !this.#hostInputAdmissible(record, pty)) {
			return;
		}
		if (!isPointerOrFocusReport(data)) record.userInputSeen = true;
		record.lastInputOrdinal += 1;
		record.lastInputController = Object.freeze({
			kind: "viewer" as const,
			viewerId,
			sourceToken,
			scope,
			ordinal: record.lastInputOrdinal,
		});
	}

	/**
	 * This row's own CLOSED OSC 52 TEXT capture sink, attached to every hosted row's
	 * surface — a hosted provider row's and a hosted Pi row's alike. The incarnation
	 * whose private key a captured provider copy is bound to is captured here, once,
	 * beside the exact PTY handle this surface parses; a Pi row's capture is bound to
	 * that row's own registration instead, which the submit path re-reads.
	 */
	#hostOsc52Sink(record: ManagedInstance, pty: InstancePty): (encoded: string) => void {
		const incarnation = record.nativeCliIncarnation;
		const nativeCli = isNativeCliBackend(record.backend);
		return (encoded) => {
			try {
				if (nativeCli) {
					this.#submitNativeCliCopy(record, pty, incarnation, encoded);
				} else {
					this.#submitPiCopy(record, pty, encoded);
				}
			} catch {
				// Containment: a capture or routing failure never escapes into xterm's
				// parser, and nothing here ever becomes a clipboard action by accident.
			}
		};
	}

	/**
	 * Mint the capture/submit seam of ONE live hosted provider run for the host code
	 * that already owns this manager (the dependent provider copy-path adapter).
	 *
	 * The returned object is bound to this exact record, this exact PTY handle, and
	 * this exact process-incarnation key: every submit re-proves all three plus the
	 * row's live ownership, so a replaced child, an exited or stopping row, a removed
	 * row, or a disposed manager submits nothing. It cannot address any other row, it
	 * is never reachable from a peer or a wire frame, and it performs no clipboard
	 * write and no destination choice beyond this row's own last accepted input.
	 * `undefined` means no live run to bind to — never a late-binding handle.
	 */
	nativeCliCopyCapture(instanceId: string): NativeCliCopyCapture | undefined {
		const record = this.#records.get(instanceId);
		if (record === undefined || !isNativeCliBackend(record.backend)) {
			return undefined;
		}
		const pty = record.pty;
		const incarnation = record.nativeCliIncarnation;
		if (pty === undefined || incarnation === undefined) {
			return undefined;
		}
		const backend = record.backend;
		return Object.freeze({
			rowId: record.id,
			backend,
			submit: (encoded: string): boolean => this.#submitNativeCliCopy(record, pty, incarnation, encoded),
		});
	}

	/**
	 * Mint the STATUS capture/submit/invalidate seam of ONE live hosted provider run
	 * for the host code that already owns this manager (the dependent provider status
	 * observer adapter).
	 *
	 * The returned object is bound to this exact record, this exact PTY handle, and
	 * this exact process-incarnation key: every call re-proves all three plus the
	 * row's live ownership through the SAME provider-run ownership fence the row's
	 * input and copy paths use, so a replaced child, an exited or erroring row, a
	 * stop in progress, a removed row, or a disposed manager accepts nothing. It
	 * cannot address another row, it is never reachable from a peer or a wire frame,
	 * and it never becomes a status registration: no Pi bootstrap, token, broker
	 * namespace, native conversation tuple, or startup payload is
	 * created, consulted, or changed by anything here. `undefined` means there is no
	 * live hosted run to bind to — never a late-binding handle.
	 */
	nativeStatusCapture(instanceId: string): NativeStatusCapture | undefined {
		const record = this.#records.get(instanceId);
		if (record === undefined || !isNativeCliBackend(record.backend)) {
			return undefined;
		}
		const pty = record.pty;
		const incarnation = record.nativeCliIncarnation;
		if (pty === undefined || incarnation === undefined) {
			return undefined;
		}
		const backend = record.backend;
		const observerGeneration = record.nativeStatusObserverGeneration;
		return Object.freeze({
			rowId: record.id,
			backend,
			submit: (observation: NativeStatusObservation): NativeStatusSubmitResult =>
				this.#submitNativeCliStatus(record, pty, incarnation, observerGeneration, observation),
			invalidate: (): NativeStatusSubmitResult =>
				this.#invalidateNativeCliStatus(record, pty, incarnation, observerGeneration),
		});
	}

	/**
	 * Apply one hosted provider observation, or nothing at all.
	 *
	 * Everything is re-proved here, at delivery time: the row is still the current
	 * record holding this exact live, unexited, un-stopping PTY under this exact
	 * incarnation key AND under the observer generation this capture was minted against,
	 * and the observation itself is well-shaped. A malformed
	 * observation (a wrongly typed field, an unknown field such as an ownership count
	 * or a native conversation tuple, or a malformed applicability declaration) is
	 * refused as a whole and leaves the row exactly as it was — it never becomes zero,
	 * idle, or a partial update. A value for a category this row declared
	 * unreportable is not a value: the declaration wins, so that one category stays
	 * unknown (and renders N/A) while the rest of the snapshot still lands.
	 *
	 * An accepted observation replaces the row's observed agent state, pending input,
	 * activity lines, and this provider harness's own task and shell counts, through
	 * the SAME normalization and sanitization the Pi status path uses, so a category
	 * the observer omitted or reported as unknown is unknown rather than stale. The
	 * conservative OWNERSHIP pair is never written from here: a hosted provider child
	 * owns no Pi background work, so it stays unknown and a stop keeps requiring its
	 * explicit confirmation no matter what a provider reports about its own jobs.
	 */
	#submitNativeCliStatus(
		record: ManagedInstance,
		pty: InstancePty,
		incarnation: Buffer,
		observerGeneration: number,
		observation: NativeStatusObservation,
	): NativeStatusSubmitResult {
		if (record.nativeCliIncarnation !== incarnation
			|| !this.#nativeCliInputAdmissible(record, pty)) {
			return nativeStatusRejected("no-live-run");
		}
		// The observer-generation fence is separate from the run fence on purpose: the
		// row can be perfectly live while THIS capture's generation is already retired by
		// an invalidation, which is exactly when a queued pre-failure callback arrives.
		if (record.nativeStatusObserverGeneration !== observerGeneration) {
			return nativeStatusRejected("retired-capture");
		}
		const read = readNativeStatusObservation(observation, record.nativeStatusSupport);
		if (read.status !== "valid") {
			return nativeStatusRejected("malformed-observation");
		}
		const snapshot = read.snapshot;
		// #1020: keep the RAW hook census on the exact run. The merged row
		// projection below can overwrite `record.pendingInput` with the daemon's
		// value; a peer guard must still see a hook question that has not closed.
		const statusRun = record.nativeStatusRun;
		if (statusRun?.backend === "claude") statusRun.claudeHookPendingInput = snapshot.pendingInput;
		record.busy = snapshot.busy ?? record.claudeDaemonForeground?.busy ?? null;
		record.pendingInput = snapshot.pendingInput ?? record.claudeDaemonForeground?.pendingInput ?? null;
		record.activeTasks = snapshot.activeTasks;
		record.activeShells = snapshot.activeShells;
		record.activity = boundedActivity(snapshot.activity);
		if (snapshot.support !== undefined) {
			record.nativeStatusSupport = mergeNativeStatusSupport(record.nativeStatusSupport, snapshot.support);
		}
		// The same revision fence the Pi status path uses: an observation this row
		// accepted is never reinterpreted by an older one's later failure.
		record.statusRevision += 1;
		// #903: an accepted observation is exactly where a Codex row's proved name scope
		// can have moved (its first workspace-proved read, a renewed proof, a successor
		// selection). Re-mint or withdraw the row's ephemeral peer token here, BEFORE the
		// ordinary notice below, so that notice carries the value the next `list()`
		// reports. This is what publishes a first token with no title change at all, and
		// withdraws it the moment the proof stops being this row's current one.
		this.#nativeNameSelectionToken(record, this.#readOwnedCodexNameScope(record));
		if (record.statusRevision === 1) {
			this.#logSession(record, { event: "session.attach", outcome: "connected", reason: "native-observation" });
		}
		this.#logStatus(record, "native-observation");
		this.#safeChanged(record.id);
		return nativeStatusAccepted();
	}

	/**
	 * One hosted provider observer's honest failure statement about the run it just
	 * lost track of. The row's observed values collapse to unknown — never a kept-over
	 * "Ready", never a zero, never not-applicable — while the row's declared
	 * applicability stays, because a backend's inability to report a category is a
	 * fact about the backend, not about this lost observation. A replaced, exited,
	 * stopping, removed, or disposed run changes nothing at all.
	 */
	#invalidateNativeCliStatus(
		record: ManagedInstance,
		pty: InstancePty,
		incarnation: Buffer,
		observerGeneration: number,
	): NativeStatusSubmitResult {
		if (record.nativeCliIncarnation !== incarnation
			|| !this.#nativeCliInputAdmissible(record, pty)) {
			return nativeStatusRejected("no-live-run");
		}
		if (record.nativeStatusObserverGeneration !== observerGeneration) {
			return nativeStatusRejected("retired-capture");
		}
		record.busy = null;
		record.pendingInput = null;
		// The census is no longer being observed: unknown, never a stale clear.
		const lostRun = record.nativeStatusRun;
		if (lostRun?.backend === "claude") lostRun.claudeHookPendingInput = null;
		record.activeTasks = null;
		record.activeShells = null;
		record.activity = [];
		// This is loss of the live observation generation, not an ordinary unknown
		// status snapshot. Once it can no longer track conversation switches, its
		// last proved identity cannot remain a current restart target. A run that
		// never confirmed its restore keeps the admitted id for retry instead.
		const lostConversationId = record.nativeConversationLive === true ? record.nativeConversationId : undefined;
		if (record.nativeConversationLive === true) {
			record.nativeConversationLive = false;
			// The proved conversation is no longer something this generation can
			// attribute a title to, so its automatic title goes with it.
			this.#withdrawNativeConversationTitle(record);
			delete record.nativeConversationId;
		}
		// Retiring the generation is part of the accepted invalidation, not a later step:
		// no callback of this generation — submit or invalidate — can land after it.
		record.nativeStatusObserverGeneration += 1;
		record.statusRevision += 1;
		// Logged before the lane is revoked: that abort re-enters this row's managed
		// activity notice, which would otherwise claim this change as its own.
		this.#logSession(record, { event: "session.attach", level: "warn", outcome: "disconnected", reason: "observer-lost" });
		if (lostConversationId !== undefined) this.#logIdentityLoss(record, lostConversationId, "observer-lost");
		this.#logStatus(record, "observer-lost");
		record.nativeStatusRun?.reviewLane?.captureLifetime?.abort();
		// That generation was the MCP lane's only proof source (#682), and the Claude
		// inbox slot's too.
		this.#revokeNativeMcpLane(record.nativeStatusRun?.mcpLane);
		this.#revokeClaudeInbox(record.nativeStatusRun?.claudeInbox);
		// #903: this generation can no longer prove a live name scope, so the row's
		// ephemeral peer token goes with it before the notice below republishes the row.
		this.#nativeNameSelectionToken(record, this.#readOwnedCodexNameScope(record));
		this.#safeChanged(record.id);
		return nativeStatusAccepted();
	}

	/* --------------------------------------------------------------------- *
	 * The OPTIONAL owner-side native status source (issue #277 owner slice)   *
	 *                                                                         *
	 * Everything in this block is inert for a manager built without the       *
	 * optional registrar/observer pair — which is every existing host, every   *
	 * Pi row, and every existing native test. Where it IS active it adds one   *
	 * thing and only one thing: this manager becomes the owner of one broker   *
	 * registration, one host-supplied observer, and one status capture per     *
	 * hosted provider run. It adds no listener, socket, token, registry,       *
	 * retry, resume, or adoption path, and it never touches what the child is  *
	 * actually spawned with.                                                  *
	 * --------------------------------------------------------------------- */

	/**
	 * Arm this row's optional native status source, BEFORE its provider child exists.
	 *
	 * The order is the whole point: the broker registration must be issued before the
	 * spawn so its fresh bootstrap can travel to the launch provider in the launch
	 * request, and so no child can ever exist whose hook source is not already bound
	 * to this exact record. The observer is created in the same stretch, so the
	 * broker's later dispatch reaches `acceptHook`/`acceptFailure` DIRECTLY — no
	 * promise, queue, or microtask stands between an authenticated hook callback and
	 * the observer's own synchronous read barrier.
	 *
	 * Every failure here is contained and leaves the interactive launch untouched: a
	 * registrar that throws, a registration without a usable bootstrap, a bootstrap for
	 * another backend or another row, and a factory that throws all mean "this row is
	 * unobserved", never "this row failed".
	 */
	#armNativeStatusRun(
		record: ManagedInstance,
		backend: NativeCliBackend,
		preparedReview?: PreparedNativeReviewCheckpoint,
	): OwnedNativeStatusRun | undefined {
		const registrar = this.#nativeHookRegistrar;
		const observerFactory = this.#nativeStatusObserverFactory;
		if (registrar === undefined || observerFactory === undefined) {
			// No optional source was configured: no registration, no launch option, no
			// artifact, and no observation path.
			return undefined;
		}
		const run: OwnedNativeStatusRun = {
			rowId: record.id,
			backend,
			retired: false,
			activated: false,
			supportPublished: false,
			artifactsReleased: false,
			abandoned: false,
			reviewRequested: false,
		};
		// Published before the source exists so every routing guard below has one
		// authority for "this run is still this row's current one".
		record.nativeStatusRun = run;
		// The OPTIONAL native Claude inbox slot (#682) of this same run: armed only on
		// the trusted host's explicit opt-in and only for Claude, before the
		// registration so the broker's existing owner callback is stored with it.
		const inbox: OwnedNativeClaudeInbox | undefined = this.#nativeClaudeInbox && backend === "claude"
			? { workspace: record.workspace, revoked: false }
			: undefined;
		if (inbox !== undefined) {
			run.claudeInbox = inbox;
		}
		let registration: NativeHookRegistration;
		try {
			registration = registrar.registerNativeHookSource(record.id, backend, {
				onEvent: (event) => this.#routeNativeHookEvent(record, run, event),
				onFailure: (failure) => this.#routeNativeHookFailure(record, run, failure),
				...(backend !== "claude" ? {} : {
					onClaudeStatusLine: (observation: ClaudeStatusLineObservation) => {
						if (run.claudeStatusLinePrepared !== true || run.retired
							|| record.nativeStatusRun !== run || this.#records.get(record.id) !== record
							|| (run.activated && run.captureGeneration !== record.nativeStatusObserverGeneration)) return;
						// No hook/status side effects, even if this optional consumer throws.
						run.observer?.acceptClaudeStatusLine?.(observation);
					},
				}),
				...(inbox === undefined
					? {}
					: {
						onClaudeInboxAnnouncement: (candidate: ClaudeInboxAnnouncementCandidate) =>
							this.#acceptClaudeInboxAnnouncement(record, run, inbox, candidate),
						...(this.#shutdownPlatform !== "win32" ? {} : {
							onWindowsClaudeDaemonInboxAnnouncement: (candidate: WindowsClaudeDaemonInboxAnnouncementCandidate) =>
								this.#acceptWindowsClaudeDaemonInbox(record, run, inbox, candidate, true),
						}),
					}),
			});
		} catch {
			this.#retireNativeStatusRun(run);
			return undefined;
		}
		const bootstrap = registration?.bootstrap;
		if (typeof registration?.release !== "function"
			|| bootstrap === undefined
			|| bootstrap.backend !== backend
			|| bootstrap.instanceId !== record.id) {
			// A half-built, foreign, or cross-backend registration can never route here, so
			// it is released rather than trusted, and this provider receives no hook option.
			// The release is direct: this run never adopted that registration.
			try {
				registration?.release();
			} catch {
				// The broker owns its own refusal to release.
			}
			this.#retireNativeStatusRun(run);
			return undefined;
		}
		run.registration = registration;
		run.bootstrap = bootstrap;
		// The OPTIONAL automatic review lane (#736) of this SAME run, armed in this same
		// pre-spawn stretch and ONLY for a backend this build arms a review hook for.
		// Like the status source above, every failure here is contained: no directory,
		// no factory answer, no registration, and no launch preparation can retire this
		// run's status source or fail this launch — the worst case is a row with no
		// automatic review, which is exactly the row it was before this feature.
		// The lane's checkpoint directory was prepared ASYNCHRONOUSLY by the launch
		// path before this arming (#1055) and is used here unchanged. Consumption
		// is recorded on the prepared object, not on this run, because this method
		// can still answer `no run` after the lane consumed the checkpoint.
		const reviewCheckpointConsumed = this.#armNativeReviewLane(record, run, backend, preparedReview);
		if (preparedReview !== undefined) {
			preparedReview.consumed = reviewCheckpointConsumed;
		}
		let created: NativeStatusObserver | Promise<NativeStatusObserver>;
		try {
			created = observerFactory({
				rowId: record.id,
				backend,
				emit: (observation) => this.#emitNativeStatus(record, run, observation),
				workspace: record.workspace,
				...(record.nativeResumeConversationId === undefined
					? {}
					: { resumeConversationId: record.nativeResumeConversationId }),
				emitConversationIdentity: (conversationId) =>
					this.#emitNativeConversationIdentity(record, run, conversationId),
				emitConversationTitle: (conversationId, title) =>
					this.#emitNativeConversationTitle(record, run, conversationId, title),
				emitRootToolActivity: (threadId, category) =>
					this.#noteNativeReviewCodexToolActivity(record, run, threadId, category),
				emitRootToolRequest: (conversationId, toolUseId, toolName) =>
					this.#emitNativeRootToolRequest(record, run, conversationId, toolUseId, toolName),
				emitRootTranscriptRebound: (conversationId) =>
					this.#noteNativeRootTranscriptRebound(record, run, conversationId),
				notifyNativeNameScope: () => {
					this.#noteNativeCodexNameScope(record, run);
				},
			});
		} catch {
			this.#retireNativeStatusRun(run);
			return undefined;
		}
		if (typeof (created as PromiseLike<NativeStatusObserver> | undefined)?.then === "function") {
			// An asynchronous observer may answer after its row was stopped, removed, or
			// replaced; the binding fence below disposes it rather than adopting it.
			void Promise.resolve(created).then(
				(observer) => {
					this.#bindNativeStatusObserver(record, run, observer);
				},
				() => {
					this.#retireNativeStatusRun(run);
				},
			);
			return run;
		}
		this.#bindNativeStatusObserver(record, run, created as NativeStatusObserver);
		if (run.observer === undefined) {
			// A factory that answered with nothing usable leaves this row unobserved, so
			// the provider is not asked to stage artifacts nobody will read.
			this.#retireNativeStatusRun(run);
			return undefined;
		}
		return run;
	}

	/**
	 * Adopt one factory answer. A malformed observer leaves the row unobserved; an
	 * answer for a run that was retired, replaced, or removed in the meantime is
	 * disposed and never bound, so it can neither receive nor write anything.
	 */
	#bindNativeStatusObserver(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		observer: NativeStatusObserver,
	): void {
		const usable = observer !== null
			&& typeof observer === "object"
			&& typeof observer.acceptHook === "function"
			&& typeof observer.acceptFailure === "function"
			&& typeof observer.dispose === "function";
		if (!usable) {
			return;
		}
		if (run.retired || record.nativeStatusRun !== run || this.#records.get(record.id) !== record) {
			try {
				observer.dispose();
			} catch {
				// A stale observer's own teardown cannot affect anything.
			}
			return;
		}
		run.observer = observer;
		// A run that activated while the factory was still answering publishes its static
		// declaration now; otherwise activation does it.
		this.#publishNativeStatusSupport(run);
		// And it is offered this run's owned-backend facts now, once, only while the run,
		// its backend, and its capture are all still the current ones.
		this.#deliverOwnedCodexBackendObservation(record, run, record.nativeCodexBackend);
	}

	/**
	 * The broker's authenticated event callback for this run: verify the owner
	 * lifecycle token and the run's own backend, then dispatch DIRECTLY into the
	 * observer. Nothing is queued, retried, or replayed for a row that was not
	 * observable at this instant, and a throwing observer cannot disturb the row.
	 */
	#routeNativeHookEvent(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		event: NativeHookEvent,
	): void {
		// PreCompact is status evidence only, never an inbox, MCP scope, or
		// review edge. All other deliveries keep the existing inbox ordering.
		const preCompact = event?.hook_event_name === "PreCompact";
		const inbox = run.claudeInbox;
		if (inbox !== undefined && !preCompact) {
			inbox.pendingRootStart = undefined;
		}
		if (run.retired || record.nativeStatusRun !== run || this.#records.get(record.id) !== record) {
			return;
		}
		if (event === null || typeof event !== "object" || event.backend !== run.backend) {
			return;
		}
		if (preCompact) {
			try {
				run.observer?.acceptHook(event);
			} catch {
				this.#retireNativeStatusObserver(record, run);
			}
			return;
		}
		// Before the initial proof, an authenticated root PreToolUse for this server
		// reserves its key as a veto (#682) — even while an asynchronous observer is
		// still pending. It grants nothing, opens nothing, and holds no event.
		this.#reserveNativeMcpPreProofKey(run.mcpLane, event);
		const observer = run.observer;
		if (observer === undefined) {
			// Before the observer exists: claim nothing, and never hold the event.
			return;
		}
		// An authenticated root Claude SessionEnd for the bound conversation ends the
		// live session even though the observer keeps its id for restart: it ends MCP
		// authority (#682), and changes nothing else about delivery or identity. The
		// one exception is a proved `/clear` or `/resume` (#839): the old conversation
		// scope ends here at once, and only the exact successor start may open a fresh
		// scope on the same transport (see #beforeNativeMcpClaudeHook).
		const lane = run.mcpLane;
		const continuity = lane?.claudeContinuity;
		if (continuity !== undefined && continuity.providerId === undefined && record.claudeAttachRouting !== undefined
			&& event.session_id !== record.claudeAttachRouting.conversationId) return;
		if (lane !== undefined && continuity !== undefined
			&& !this.#screenClaudeMcpHook(record, run, lane, continuity, event)) {
			try {
				observer.noteRefusedHook?.(event);
			} catch {
				this.#retireNativeStatusObserver(record, run);
			}
			return;
		}
		if (lane !== undefined && continuity === undefined && this.#nativeMcpStaleRevisitEnd(record, run, lane, event)) {
			// #839: the earlier activation's own end, delivered after the row returned to
			// its conversation: neither the lane nor the observer may act on it.
			return;
		}
		if (event.backend === "claude" && event.hook_event_name === "SessionEnd" && event.agent_id === undefined
			&& event.reason !== "clear" && event.reason !== "resume" && event.session_id === record.nativeConversationId) {
			// The observer itself decides a `clear`/`resume` end (it may be a stale one).
			run.endedClaudeConversationId = event.session_id;
		}
		const clearPhase = lane !== undefined && continuity === undefined && event.backend === "claude"
			? this.#beforeNativeMcpClaudeHook(record, run, lane, event)
			: undefined;
		// A root PreToolUse a successor scope could correlate: the observer's positive
		// per-dispatch verdict is collected here (#682).
		const toolDispatch = lane !== undefined && event.backend === "claude"
			? this.#nativeMcpToolDispatchFor(lane, event)
			: undefined;
		if (lane !== undefined && toolDispatch !== undefined) {
			lane.toolDispatch = toolDispatch;
		}
		// The OPTIONAL Claude inbox slot (#682). A root SessionEnd ends the binding of
		// ITS OWN session only (a late end of an earlier conversation never touches a
		// successor's binding, even while its endpoint capture is pending). A root
		// SessionStart's facts are read HERE, before the observer can touch the event
		// object, and a per-dispatch record collects the observer's verdict.
		let rootStart: PendingClaudeInboxRootStart | undefined;
		let dispatch: ClaudeInboxStartDispatch | undefined;
		if (inbox !== undefined) {
			const root = event.backend === "claude" && event.agent_id === undefined;
			if (root && event.hook_event_name === "SessionEnd"
				&& (continuity === undefined || lane?.scope?.ended === true
					// #1174: an end that keeps the scope still retires a pending macOS proof, so a
					// later start can never complete it with the ended session's announcement.
					|| (inbox.binding?.cancel !== undefined && inbox.binding.sender === undefined))) {
				if (inbox.binding !== undefined && event.session_id === inbox.binding.sessionId) {
					this.#dropClaudeInboxBinding(inbox, "session-end");
				}
			}
			if (!inbox.revoked && root && event.hook_event_name === "SessionStart"
				&& typeof event.session_id === "string" && typeof event.cwd === "string") {
				rootStart = Object.freeze({
					sessionId: event.session_id,
					cwd: event.cwd,
					generation: record.nativeStatusObserverGeneration,
				});
				dispatch = {};
				inbox.dispatch = dispatch;
			}
		}
		// The OPTIONAL automatic review lane (#736): a root tool activity of this exact run
		// is noted for its own coordinator, through the SAME authenticated delivery the
		// observer already received. It is a fire-and-forget fact about what this row did,
		// never a permission decision, never an approval, and never a claim about what the
		// provider is allowed to do — and a throwing coordinator can no more disturb the row
		// than a throwing observer can.
		this.#noteNativeReviewToolActivity(run, event);
		// #839: an unchanged provider ID can still name a replacement transcript.
		// Ask the observer to re-prove that start, keeping ordinary same-file
		// compaction deduplicated. Only its positive verdict below can rebind.
		const peerPath = event.transcript_path;
		const previousTranscript = lane?.scope?.claudePeerTranscript;
		const transcriptUnprovedOrChanged = rootStart !== undefined && previousTranscript !== undefined
			&& (typeof peerPath !== "string" || peerPath.length === 0
				|| previousTranscript?.key !== this.#claudePeerTranscriptKey(rootStart.sessionId, peerPath));
		const reconfirmRootStartIdentity = rootStart !== undefined && continuity !== undefined
			&& rootStart.sessionId === continuity.providerId
			&& (continuity.end !== undefined || event.source === "resume" || event.source === "clear" || transcriptUnprovedOrChanged);
		// #911 Windows: this dispatch's own root observer verdict. Only an identity the
		// observer positively emitted, and this manager accepted, for this root hook's
		// session during this exact dispatch (or its positive root tool verdict) may
		// establish or re-capture the pre-fork witness; a silent or stale hook never can.
		const windows = continuity?.windows;
		const outerWindowsDispatch = windows?.dispatch;
		const windowsDispatch: ClaudeMcpWindowsWitness["dispatch"] = windows !== undefined && event.agent_id === undefined
			? { sessionId: event.session_id }
			: undefined;
		if (windows !== undefined) windows.dispatch = windowsDispatch;
		try {
			observer.acceptHook(event, reconfirmRootStartIdentity);
		} catch {
			// A status source can never break the row it reports on — but it also cannot
			// leave that row displaying facts it just failed to produce.
			this.#retireNativeStatusObserver(record, run);
			return;
		} finally {
			if (windows !== undefined && windows.dispatch === windowsDispatch) {
				windows.dispatch = outerWindowsDispatch;
			}
			if (inbox !== undefined && dispatch !== undefined && inbox.dispatch === dispatch) {
				inbox.dispatch = undefined;
			}
			if (lane !== undefined && toolDispatch !== undefined && lane.toolDispatch === toolDispatch) {
				lane.toolDispatch = undefined;
			}
			if (lane !== undefined && clearPhase !== undefined) {
				this.#afterNativeMcpClaudeClearDispatch(lane, clearPhase);
			}
		}
		// A post-clear successor scope's one-use correlations (#682) come only from
		// hooks the observer just accepted without failing, and a PreToolUse only with
		// the observer's positive verdict from that same dispatch.
		if (lane !== undefined && event.backend === "claude") {
			this.#noteNativeMcpClearCorrelationEvent(record, run, lane, event, toolDispatch);
		}
		const rootAdmitted = windowsDispatch !== undefined && typeof event.session_id === "string"
			&& (windowsDispatch.acceptedConversationId === event.session_id
				|| (toolDispatch?.accepted === true && toolDispatch.sessionId === event.session_id));
		if (lane !== undefined && continuity !== undefined && event.hook_event_name === "SessionStart" && event.agent_id === undefined
			&& event.session_id === continuity.providerId && record.nativeConversationLive === true
			&& nativeCwdResolvesToWorkspace(event.cwd, lane.workspace)) {
			const stamp = event.relayStartedAtMs;
			if (stamp !== undefined && Number.isSafeInteger(stamp) && stamp >= 0 && stamp <= nativeMcpClearNow()) {
					if (event.source !== "compact") continuity.startRelayAt = Math.max(continuity.startRelayAt ?? 0, stamp);
			}
			if (windows !== undefined) {
				if (typeof event.transcript_path === "string" && rootAdmitted) {
					const path = event.transcript_path;
					if (continuity.transcript === undefined || event.source === "resume") {
						const previous = continuity.transcript;
						const since = event.source === "startup" ? continuity.armedAt : Date.now();
						windows.capture = undefined;
						// #911 Windows: a resume of the same live conversation on the same transcript
						// path is the same file in the same logical scope, so its pinned pre-fork witness
						// carries over: a fork arriving before any recapture is still refused a
						// replacement file the original proof would reject. The fresh object still
						// fences every read that began against the old binding, and the fresh floor
						// refuses the earlier activation's record. A changed or omitted path was
						// already invalidated by the screen, so nothing stale is ever carried across a
						// rebind, and an unpinned lane stays unpinned for the capture to fill in.
						continuity.transcript = previous?.path === path && previous.windowsIdentity !== undefined
							? { path, since, windowsIdentity: previous.windowsIdentity }
							: { path, since };
					}
					const bound = continuity.transcript;
					if (bound.path === path && bound.windowsIdentity === undefined) {
						void this.#captureClaudeMcpWindowsWitness(record, run, lane, continuity, windows, bound);
					}
				}
			} else if (typeof event.transcript_path === "string") {
				const path = event.transcript_path;
				const previous = continuity.transcript;
				if (previous === undefined || event.source === "resume") {
					continuity.transcript = { path, since: event.source === "startup" ? continuity.armedAt : Date.now() };
				}
				const bound = continuity.transcript;
				if (bound?.path === path && bound.identity === undefined) {
					void this.#pinClaudeMcpTranscript(continuity, bound);
				}
			}
			this.#publishNativeClaudeRoute(record, run);
		}
		if (lane !== undefined && continuity !== undefined && windows !== undefined && rootAdmitted
			&& event.hook_event_name !== "SessionStart" && event.hook_event_name !== "SessionEnd"
			&& event.session_id === continuity.providerId
			&& (event.cwd === undefined || nativeCwdResolvesToWorkspace(event.cwd, lane.workspace))) {
			// #911 Windows: an ordinary root hook re-captures an unpinned witness only on
			// this dispatch's own positive root observer verdict, for the bound transcript
			// (never adopting another path); a stale `Stop` or any other hook the observer
			// did not positively admit re-arms nothing. The capture re-proves the exact
			// run, scope, live predecessor, and transcript itself.
			const bound = continuity.transcript;
			if (bound !== undefined && (event.transcript_path === undefined || event.transcript_path === bound.path)) {
				void this.#captureClaudeMcpWindowsWitness(record, run, lane, continuity, windows, bound);
			}
		}
		// Only a root SessionStart whose identity the CURRENT observer positively
		// emitted, and this manager accepted, DURING this exact dispatch may replace
		// the binding and back the announcement the broker hands over next. A silent
		// return (a duplicate the observer deduplicated or refused) changes nothing:
		// an existing binding stays exactly as it was.
		if (rootStart !== undefined && inbox !== undefined && dispatch?.acceptedConversationId === rootStart.sessionId
			&& !inbox.revoked && run.claudeInbox === inbox && run.observer === observer && !run.retired) {
			const scope = lane?.scope;
			if (scope && !scope.ended && (continuity?.providerId ?? scope.conversationId) === rootStart.sessionId) {
				// The clear end retired the old ID. The start may name another ID
				// that was already used, so independently retire its old address.
				if (event.source === "clear") this.#claudePeerClears.set(rootStart.sessionId, randomUUID());
				// Without a transcript path the address lasts only for this proof.
				const key = typeof peerPath === "string" && peerPath.length > 0
					? this.#claudePeerTranscriptKey(rootStart.sessionId, peerPath) : randomUUID();
				if (scope.claudePeerTranscript?.key !== key) scope.claudePeerTranscript = { key };
			}
			inbox.pendingRootStart = rootStart;
			if (continuity === undefined) {
				this.#dropClaudeInboxBinding(inbox, "root-start-unpaired");
			}
		}
	}

	#claudePeerTranscriptKey(sessionId: string, path: string): string {
		return createHash("sha256").update(this.#claudePeerClears.get(sessionId) ?? "").update(path).digest("base64url");
	}

	/** The same direct dispatch for the relay's closed failure reports. */
	#routeNativeHookFailure(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		failure: NativeHookFailure,
	): void {
		if (run.claudeInbox !== undefined) {
			// A failure is never a root SessionStart: nothing it carries backs an announcement.
			run.claudeInbox.pendingRootStart = undefined;
		}
		if (run.retired || record.nativeStatusRun !== run || this.#records.get(record.id) !== record) {
			return;
		}
		if (failure === null || typeof failure !== "object" || failure.backend !== run.backend) {
			return;
		}
		if (run.mcpLane?.clear !== undefined) {
			// A lost delivery while a clear is pending leaves its ordering unproved (#682).
			this.#revokeNativeMcpLane(run.mcpLane);
		}
		const observer = run.observer;
		if (observer === undefined) {
			return;
		}
		try {
			observer.acceptFailure(failure);
		} catch {
			this.#retireNativeStatusObserver(record, run);
		}
	}

	/**
	 * Retire a throwing observer's lifetime even before its capture exists.
	 * Callback retirement preserves static support, child ownership, and artifacts.
	 */
	#retireNativeStatusObserver(record: ManagedInstance, run: OwnedNativeStatusRun): void {
		if (run.retired || record.nativeStatusRun !== run) {
			return;
		}
		this.#retireNativeStatusRun(run);
	}

	/**
	 * The ONLY write path this run's observer has: one COMPLETE observation through
	 * this run's own capture. Before the capture exists — and after the run is retired
	 * — it claims nothing and never queues, so a source can neither pre-load a row nor
	 * resurrect one. The capture re-proves the record, the exact live PTY, the process
	 * incarnation, and the observation generation on every call; this adds nothing to
	 * those fences and weakens none of them.
	 */
	#emitNativeStatus(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		observation: NativeStatusObservation,
	): NativeStatusSubmitResult {
		if (run.retired || record.nativeStatusRun !== run || this.#records.get(record.id) !== record) {
			return nativeStatusRejected("no-live-run");
		}
		const capture = run.capture;
		if (capture === undefined) {
			return nativeStatusRejected("no-live-run");
		}
		// A Codex root withdrawal keeps the observer's saved identity (no identity loss
		// is emitted), but its MCP lane ends here (#682) when the observer publishes.
		const lane = run.mcpLane;
		const resource = lane?.ownedBackend;
		if (lane !== undefined && resource !== undefined && record.nativeCodexBackend === resource
			&& nativeMcpCodexRootWithdrawn(resource)) {
			this.#revokeNativeMcpLane(lane);
		}
		return capture.submit(observation);
	}

	/**
	 * The ONLY write path for this run's provider conversation IDENTITY (issue #277
	 * restart restoration). It is fenced exactly like {@linkcode #emitNativeStatus}
	 * and its capture: the current record and run, an activated capture, and that
	 * capture's own live PTY handle, process incarnation, and observer generation, on
	 * an unexited, un-stopping, undisposed row. Anything else claims nothing and is
	 * never queued, retried, or replayed.
	 *
	 * A string must be one exact provider UUID. A restoring row whose expected id is
	 * not yet proved accepts only that id (which confirms it), or (#839) an owned
	 * Codex row's in-session successor of that exact restore; once confirmed, a
	 * later positively proved id follows the provider's own current conversation.
	 * An unconfirmed fresh named launch only accepts its receipt's exact UUID or
	 * the current successor of its exact initial TUI resume.
	 * An explicit `null` clears the remembered identity only while a proved identity is
	 * active in this live run; before any proof it changes nothing, so a restoring
	 * row keeps its admitted id for a durable retry. Normal retirement never clears.
	 */
	#emitNativeConversationIdentity(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		conversationId: string | null,
	): boolean {
		if (run.retired || !run.activated || record.nativeStatusRun !== run
			|| this.#records.get(record.id) !== record) {
			return false;
		}
		const pty = run.capturePty;
		if (run.capture === undefined || pty === undefined
			|| record.nativeCliIncarnation !== run.captureIncarnation
			|| record.nativeStatusObserverGeneration !== run.captureGeneration
			|| !this.#nativeCliInputAdmissible(record, pty)) {
			return false;
		}
		if (conversationId === null) {
			if (record.nativeConversationLive !== true) {
				return false;
			}
			record.nativeConversationLive = false;
			this.#logIdentityLoss(record, record.nativeConversationId, "lost");
			// An observed identity loss ends this run's MCP lane for good (#682), except
			// the observer's own withdrawal inside an accepted `/clear` end dispatch.
			this.#noteNativeMcpConversationLoss(record, run);
			// And it ends this run's current Claude inbox binding (#682).
			const continuity = run.mcpLane?.claudeContinuity;
			if (continuity === undefined) {
				this.#dropClaudeInboxBinding(run.claudeInbox, "conversation-lost");
			} else if (continuity.end === undefined) {
				// The restart identity survives an observation gap, even though new
				// tool admission waits for fresh authenticated evidence.
				return true;
			}
			if (record.nativeConversationId === undefined) {
				return true;
			}
			// The conversation this title was proved for is gone, so the title goes
			// with it; the publish below carries the row's new effective text.
			this.#withdrawNativeConversationTitle(record);
			delete record.nativeConversationId;
			this.#logStatus(record, "identity-change");
			this.#safeChanged(record.id);
			return true;
		}
		if (!isNativeConversationId(conversationId)) {
			return false;
		}
		const namedStartupId = record.nativeCodexBackend?.observationSource?.namedStartupConversationId;
		if (namedStartupId !== undefined && record.nativeConversationConfirmed !== true && conversationId !== namedStartupId
			&& !this.#nativeCodexExactResumeSuccessorIdentity(record, run, conversationId)) {
			this.#logIdentityRejection(record, conversationId);
			return false;
		}
		const expected = record.nativeResumeConversationId;
		if (expected !== undefined && record.nativeConversationConfirmed !== true && conversationId !== expected
			&& !this.#nativeCodexExactResumeSuccessorIdentity(record, run, conversationId)) {
			this.#logIdentityRejection(record, conversationId);
			return false;
		}
		const firstProof = record.nativeConversationConfirmed !== true;
		const held = record.nativeConversationLive === true;
		record.nativeConversationConfirmed = true;
		record.nativeConversationLive = true;
		run.endedClaudeConversationId = undefined;
		// The MCP lane binds once to this run's first accepted proof and is revoked by
		// any different one (#682); it never follows a conversation change, except the
		// exact successor of a proved Claude `/clear` or `/resume`, or (#839) an owned Codex
		// relay's in-session successor root, which opens a fresh scope.
		this.#noteNativeMcpConversation(record, run, conversationId);
		// A Claude inbox binding belongs to exactly one conversation (#682), and an
		// accepted identity during a root SessionStart dispatch is that event's verdict.
		const inbox = run.claudeInbox;
		if (inbox?.binding !== undefined && inbox.binding.sessionId !== conversationId) {
			this.#dropClaudeInboxBinding(inbox, "conversation-changed");
		}
		if (inbox?.dispatch !== undefined) {
			inbox.dispatch.acceptedConversationId = conversationId;
		}
		// #911 Windows: the same accepted identity is the current root dispatch's
		// positive verdict for its pre-fork witness, and only inside that dispatch.
		const windowsDispatch = run.mcpLane?.claudeContinuity?.windows?.dispatch;
		if (windowsDispatch !== undefined && windowsDispatch.sessionId === conversationId) {
			windowsDispatch.acceptedConversationId = conversationId;
		}
		if (record.nativeConversationId === conversationId) {
			this.#logIdentity(record, conversationId, held, firstProof && conversationId === expected);
			if (firstProof && record.claudeAttachRouting?.attached !== true) this.#safeChanged(record.id);
			return true;
		}
		// A genuine rebind to another conversation: whatever title the previous one
		// carried describes a conversation this row no longer runs, and carrying it
		// over would name this row after a foreign conversation.
		this.#withdrawNativeConversationTitle(record);
		const previousId = record.nativeConversationId;
		record.nativeConversationId = conversationId;
		this.#logIdentity(record, previousId, held, false);
		this.#logStatus(record, "identity-change");
		this.#safeChanged(record.id);
		return true;
	}

	/**
	 * Drop this row's provider title and return to the stable provider label.
	 * Returns whether the row's published label changed.
	 */
	#withdrawNativeConversationTitle(record: ManagedInstance): boolean {
		if (record.nativeConversationTitle === undefined) return false;
		delete record.nativeConversationTitle;
		const provider = sessionBackendDisplayLabel(record.backend ?? "pi");
		if (record.label === provider) return false;
		record.label = provider;
		return true;
	}

	/**
	 * The ONLY write path for one row's automatic provider conversation TITLE
	 * (issue #690). It is fenced exactly like
	 * {@linkcode #emitNativeConversationIdentity} — the current record and run, an
	 * activated capture, that capture's own live PTY handle, process incarnation, and
	 * observer generation, on an unexited, un-stopping, undisposed row — and never
	 * queues, retries, or replays.
	 *
	 * On top of those fences a title belongs to ONE conversation: it is accepted only
	 * for the exact id this row currently has proved and holds live, so a late,
	 * stale-generation, cross-row, or foreign-conversation title can never name this
	 * row.
	 *
	 * Keep the exact provider title privately for the current conversation and
	 * project it to the bounded published label. `null` withdraws it; invalid titles
	 * change nothing. The manager never persists it or sends it back to a provider;
	 * the owner may privately remember a Claude projection for the exact saved slot.
	 */
	#emitNativeConversationTitle(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		conversationId: string,
		title: string | null,
	): boolean {
		if (run.retired || !run.activated || record.nativeStatusRun !== run
			|| this.#records.get(record.id) !== record) {
			return false;
		}
		const pty = run.capturePty;
		if (run.capture === undefined || pty === undefined
			|| record.nativeCliIncarnation !== run.captureIncarnation
			|| record.nativeStatusObserverGeneration !== run.captureGeneration
			|| !this.#nativeCliInputAdmissible(record, pty)) {
			return false;
		}
		// Attribution first: a title is only ever about the conversation this row has
		// positively proved and still holds live.
		if (!isNativeConversationId(conversationId)
			|| record.nativeConversationId !== conversationId
			|| record.nativeConversationLive !== true) {
			return false;
		}
		// A Claude row's owner keeps a private fallback that a held verified title
		// suppresses or replaces, so gaining or losing one is a change for the owner
		// even when the published label (for example a title of `Claude`) is unchanged.
		const ownerVisible = record.backend === "claude";
		if (title === null) {
			if (record.nativeConversationTitle === undefined) return false;
			const changed = this.#withdrawNativeConversationTitle(record);
			if (changed || ownerVisible) this.#safeChanged(record.id);
			return true;
		}
		const label = projectNativeProviderTitleLabel(title);
		if (label === undefined) return false;
		if (record.nativeConversationTitle === title) return true;
		const previous = record.nativeConversationTitle;
		record.nativeConversationTitle = title;
		if (record.label !== label) {
			record.label = label;
			this.#safeChanged(record.id);
		} else if (ownerVisible && previous === undefined) {
			this.#safeChanged(record.id);
		}
		return true;
	}

	/**
	 * #903: this row's CURRENT opaque peer selection proof, minted from the exact live
	 * scope {@linkcode readOwnedCodexNameScope} just read for it.
	 *
	 * The value is a fresh UUID of THIS host's own minting: it encodes no provider
	 * conversation id, no name, and no ordering, and nothing derives it from either.
	 * It is stable while the row keeps proving the SAME scope — so a row's repeated
	 * lists and every later title update publish one value — and it is a different
	 * value as soon as the proof is renewed, the selection or run changes, or the
	 * operator visits another conversation and comes back. The superseded value is not
	 * kept anywhere: this manager stores only the token that is current, so an old
	 * token is simply unknown rather than remembered and re-checkable.
	 *
	 * `undefined` (with nothing stored) is what a Pi row, a Claude row, a Codex row
	 * that does not currently hold its visit/read proof, and an exited row publish.
	 */
	#nativeNameSelectionToken(
		record: ManagedInstance | undefined,
		scope: OwnedCodexNameScope | undefined,
	): string | undefined {
		if (record === undefined) return undefined;
		if (scope === undefined) {
			// Nothing may keep a token published for a scope this row no longer proves.
			if (record.nativeNameSelection !== undefined) {
				delete record.nativeNameSelection;
				delete record.nativeNameSelectionScope;
			}
			return undefined;
		}
		const minted = record.nativeNameSelectionScope;
		if (record.nativeNameSelection !== undefined && minted !== undefined
			&& minted.run === scope.run && minted.observer === scope.observer
			&& minted.resource === scope.resource && minted.threadId === scope.threadId
			&& minted.connectionId === scope.connectionId && minted.selection === scope.selection
			&& minted.proof === scope.proof) {
			return record.nativeNameSelection;
		}
		record.nativeNameSelection = randomUUID();
		record.nativeNameSelectionScope = Object.freeze({
			run: scope.run,
			observer: scope.observer,
			resource: scope.resource,
			threadId: scope.threadId,
			connectionId: scope.connectionId,
			selection: scope.selection,
			proof: scope.proof,
		});
		return record.nativeNameSelection;
	}

	/**
	 * #903: the owner-private edge a hosted Codex source reports when its live name
	 * scope may have moved. The row's ephemeral peer selection token is re-read
	 * through the SAME exact live scope the owner's own Edit admission pins, and the
	 * row gets its ordinary change notice ONLY when that token actually moved.
	 *
	 * This path exists because a proof can change with nothing else changed: a root
	 * read or a renewed one can leave every published value identical — and a walk
	 * that is superseded publishes nothing at all — in which case the observer's own
	 * snapshot deduplication owes the row no notice whatsoever. Without this edge a
	 * subscriber could keep a retired token forever and never be handed its
	 * replacement. Nothing here reads the provider, publishes a value, or touches a
	 * status axis.
	 */
	#noteNativeCodexNameScope(record: ManagedInstance, run: OwnedNativeStatusRun): void {
		if (run.retired || !run.activated || record.nativeStatusRun !== run
			|| this.#records.get(record.id) !== record) {
			return;
		}
		const previous = record.nativeNameSelection;
		const next = this.#nativeNameSelectionToken(record, this.#readOwnedCodexNameScope(record));
		if (previous !== next && this.#records.get(record.id) === record) this.#safeChanged(record.id);
	}

	/**
	 * #903: pin an editor to this row's exact live provider selection at open, not
	 * submit.
	 *
	 * With no `expectedSelection` this stays the untouched local seam: the row's
	 * current proved scope is pinned, or nothing is. A peer integration hands back the
	 * opaque `nativeNameSelection` token its roster was given, and that token then
	 * becomes part of the admission: it must name this exact current scope. A token from a
	 * superseded selection, a renewed proof, or an away-and-back visit is refused here
	 * — it never silently renames onto whatever thread is running now — and the row is
	 * given its ordinary notice so the peer converges on the current proof instead of
	 * replaying the old one. A token is never a capability: an unproved row, a Claude
	 * or Pi row, and an exited row still answer `undefined`, and no provider
	 * conversation id crosses this seam in either direction.
	 */
	openOwnedCodexNameEdit(instanceId: string, expectedSelection?: string): NativeCodexNameEdit | undefined {
		const record = this.#records.get(instanceId);
		const scope = this.#readOwnedCodexNameScope(record);
		const previous = record?.nativeNameSelection;
		const token = this.#nativeNameSelectionToken(record, scope);
		if (scope === undefined || record === undefined
			|| (expectedSelection !== undefined && (token === undefined || expectedSelection !== token))) {
			if (record !== undefined && previous !== token && this.#records.get(record.id) === record) {
				// Evidence moved out from under whatever this row last published.
				this.#safeChanged(record.id);
			}
			return undefined;
		}
		const admission = Object.freeze({}) as NativeCodexNameEdit;
		this.#codexNameEdits.set(admission, scope);
		return admission;
	}

	/**
	 * #903: at most one exact provider write, never a local caption or a TUI edit.
	 *
	 * `guard` is the optional peer-side reauthorization edge: a
	 * remote edit is admitted on the owner, but the grant that justified it can be
	 * revoked while the initiator's form is open. The guard is folded into the SAME
	 * synchronous current-scope fence the write already requires — at admission,
	 * immediately before the single `thread/name/set` is handed to the socket, on the
	 * provider's ACK, and again before the observed read-back is reported — so a
	 * revocation (or a guard that throws) BEFORE the frame leaves answers `refused` with
	 * nothing sent, and one AFTER it left answers `unconfirmed` instead of ever claiming
	 * `renamed`. A local caller that passes no guard behaves exactly as before.
	 */
	async submitOwnedCodexNameEdit(
		admission: NativeCodexNameEdit,
		name: string,
		guard?: () => boolean,
	): Promise<NativeCodexNameEditResult> {
		const scope = this.#codexNameEdits.get(admission);
		if (scope === undefined) return "refused";
		// An uncallable guard has authorized nothing; fail closed before any write.
		if (guard !== undefined && typeof guard !== "function") return "refused";
		this.#codexNameEdits.delete(admission);
		const { record, resource, threadId, proof } = scope;
		const authorized = (): boolean => {
			if (guard === undefined) return true;
			try {
				return guard() === true;
			} catch {
				// A guard that cannot answer has not authorized anything, and its own
				// failure never escapes to the caller.
				return false;
			}
		};
		const isCurrent = (): boolean => {
			if (!authorized()) return false;
			const current = this.#readOwnedCodexNameScope(record);
			return current !== undefined && current.run === scope.run && current.observer === scope.observer
				&& current.resource === resource && current.threadId === threadId
				&& current.connectionId === scope.connectionId && current.selection === scope.selection
				&& current.proof === proof;
		};
		// Reserve this row BEFORE anything can call the caller's guard. A synchronous
		// The guard is host code: if it submitted another admission for this
		// same row, an in-flight check that ran first would let that nested attempt
		// reserve the row and start its own provider write, and whichever attempt
		// finished first would then clear the other's reservation. Reservation first
		// makes the nested attempt answer `refused` and leaves exactly one write.
		if (this.#codexNameEditsInFlight.has(record)) return "refused";
		this.#codexNameEditsInFlight.add(record);
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, resource.controller.signal]);
		const timeoutMs = NATIVE_CODEX_RPC_DEFAULT_REQUEST_TIMEOUT_MS;
		const deadline = performance.now() + timeoutMs;
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const currentBeforeDeadline = () => !signal.aborted && isCurrent() && performance.now() < deadline;
		try {
			// The scope and authorization fence runs INSIDE the reservation, so a
			// refusal here still releases the reservation on the way out.
			if (!isCurrent()) return "refused";
			const attempt = renameNativeCodexThread({ lease: resource.lease, threadId, name, isCurrent: currentBeforeDeadline, signal });
			const result = await attempt.outcome;
			await attempt.socketClosed;
			if (result.kind === "not-sent") return "refused";
			if (result.kind !== "accepted" || !currentBeforeDeadline()) return "unconfirmed";
			// Even if a notification/read preceded the ACK (or the title didn't change),
			// require one ordinary read started AFTER it. Never promote the requested text.
			const title = await proof.refreshTitle(signal);
			return title === name && currentBeforeDeadline() ? "renamed" : "unconfirmed";
		} catch {
			return "unconfirmed";
		} finally {
			clearTimeout(timer);
			controller.abort();
			this.#codexNameEditsInFlight.delete(record);
		}
	}

	#readOwnedCodexNameScope(record: ManagedInstance | undefined): OwnedCodexNameScope | undefined {
		const run = record?.nativeStatusRun;
		const observer = run?.observer;
		const resource = record?.nativeCodexBackend;
		const source = resource?.observationSource;
		const facts = source?.tuiRootFacts;
		const pty = run?.capturePty;
		if (record === undefined || record.backend !== "codex" || run?.backend !== "codex"
			|| observer === undefined || resource === undefined || source === undefined || facts === undefined
			|| pty === undefined || !this.#nativeCliInputAdmissible(record, pty)) return undefined;
		try {
			if (typeof observer.readOwnedCodexNameProof !== "function") return undefined;
			const status = resource.lease.status();
			if (status.identity.leaseId !== resource.identity.leaseId || status.identity.generation !== resource.identity.generation
				|| status.phase !== "ready" || status.ready !== true || status.stopRequested !== false
				|| status.exitObserved !== false || status.settled !== false) return undefined;
			const snapshot = facts.current();
			const threadId = snapshot.phase === "bound" ? snapshot.rootThreadId
				: snapshot.phase === "candidate" ? snapshot.candidateThreadId : undefined;
			const { connectionId } = snapshot;
			const selection = snapshot.selection === undefined ? 0 : snapshot.selection;
			if (!isNativeConversationId(threadId) || typeof connectionId !== "string" || connectionId.length === 0
				|| !Number.isSafeInteger(selection) || selection < 0) return undefined;
			const proof = observer.readOwnedCodexNameProof(source, threadId, connectionId, selection);
			if (proof === undefined || record.nativeConversationLive !== true || record.nativeConversationId !== threadId
				|| record.nativeStatusRun !== run || run.observer !== observer || run.retired || !run.activated
				|| run.capture === undefined || record.nativeCliIncarnation !== run.captureIncarnation
				|| record.nativeStatusObserverGeneration !== run.captureGeneration || !this.#nativeCliInputAdmissible(record, pty)
				|| record.nativeCodexBackend !== resource || !resource.ready || resource.retired || resource.settled) return undefined;
			return { record, run, observer, resource, threadId, connectionId, selection, proof };
		} catch {
			return undefined;
		}
	}

	/**
	 * Owner-only restart identity of one local native CLI row (issue #277): the exact
	 * launch-target id and, when known, the last exact provider conversation UUID this
	 * host may durably remember for it (including a restoring row's admitted id while
	 * its proof is still pending — a retry fact, never a live status claim). Exited
	 * rows still answer; a Pi row or an absent row answers `undefined`. It is for the
	 * owner's own roster projection only and is never part of a public, peer, or
	 * network view.
	 */
	readNativeConversationIdentity(instanceId: string): {
		readonly targetId: string;
		readonly conversationId?: string;
		readonly claudeAttachLaunchId?: string;
	} | undefined {
		const record = this.#records.get(instanceId);
		if (record === undefined || !isNativeCliBackend(record.backend) || record.nativeCliTarget === undefined) {
			return undefined;
		}
		return Object.freeze({
			targetId: record.nativeCliTarget,
			...(record.nativeConversationId === undefined ? {} : { conversationId: record.nativeConversationId }),
			...(record.claudeAttachLaunchId === undefined ? {} : { claudeAttachLaunchId: record.claudeAttachLaunchId }),
		});
	}

	/**
	 * Owner-only proof fact of one local native CLI row (issue #277): `true` once
	 * this row's own live run positively proved a conversation identity (for a
	 * restoring row, its exact admitted id), `false` while that proof is still
	 * pending or never arrived, and `false` for a Pi or absent row. It distinguishes
	 * a restoring row's still-unproved retry intent from a proved identity for the
	 * owner's own presentation only; it is never persisted, never a status value,
	 * and never part of a public, peer, or network view.
	 */
	hasProvedNativeConversation(instanceId: string): boolean {
		const record = this.#records.get(instanceId);
		return record !== undefined && isNativeCliBackend(record.backend) && record.nativeConversationConfirmed === true
			&& (record.claudeAttachRouting?.attached !== true || record.claudeAttachMcpProved === true);
	}

	/**
	 * Whether anyone typed into this exact row's child, locally or from a viewer.
	 * The host uses it only to leave a restored row that a user may have closed
	 * (Ctrl+D, `/quit`) for a deliberate Retry instead of restarting it (#922).
	 */
	receivedUserInput(instanceId: string): boolean {
		return this.#records.get(instanceId)?.userInputSeen === true;
	}

	/**
	 * Owner-only read of one local Claude row's CURRENT verified title: the bounded
	 * display projection of the title {@linkcode #emitNativeConversationTitle}
	 * accepted for the exact conversation this row proved and still holds live, paired
	 * with that conversation's UUID. `undefined` whenever no such title is held now,
	 * which never claims the provider has no title. It is for the owner's own private
	 * roster presentation fallback only: never a view, status, peer, wire, launch, or
	 * diagnostic value.
	 */
	readVerifiedClaudeTitle(instanceId: string): { readonly conversationId: string; readonly label: string } | undefined {
		const record = this.#records.get(instanceId);
		if (record === undefined || record.backend !== "claude" || record.nativeConversationTitle === undefined
			|| record.nativeConversationLive !== true || !isNativeConversationId(record.nativeConversationId)
			|| !this.hasProvedNativeConversation(instanceId)) {
			return undefined;
		}
		const label = projectNativeProviderTitleLabel(record.nativeConversationTitle);
		if (label === undefined) return undefined;
		return Object.freeze({ conversationId: record.nativeConversationId, label });
	}

	/** Owner-only snapshot for Review settings. Staging is not evidence of
	 * provider trust: count a prepared lane as observed only after a request
	 * reaches this run. Never query the provider or disk for presentation. */
	nativeReviewHooks(): readonly NativeReviewHookFact[] {
		const facts: NativeReviewHookFact[] = [];
		for (const record of this.#records.values()) {
			const backend = record.backend;
			if (backend !== "claude" && backend !== "codex") continue;
			if (record.lifecycle !== "alive" || record.pty === undefined || record.ptyExited) continue;
			const run = record.nativeStatusRun;
			const lane = run !== undefined && !run.retired && run.backend === backend ? run.reviewLane : undefined;
			const prepared = lane !== undefined && !lane.retired && lane.registration !== undefined
				&& (backend === "claude" ? lane.claudeEvidencePrepared === true : lane.codexEvidencePrepared === true);
			const observed = prepared && lane.reviewRequestObserved === true;
			facts.push(Object.freeze({ backend, prepared, observed }));
		}
		return Object.freeze(facts);
	}

	/** Owner-only SessionSpawn outcome evidence: settlement cannot undo a possible native thread creation. */
	mayHaveCreatedNamedCodexThread(instanceId: string): boolean {
		return this.#records.get(instanceId)?.nativeNamedStartupMayHaveCreatedThread === true;
	}

	/**
	 * #682: the trusted owner-only accessor of one local Claude row's bound native
	 * inbox sender, for later wake composition — or `undefined` when there is none
	 * right now. A sender exists only on a manager built with
	 * {@linkcode InstanceManagerOptions.nativeClaudeInbox}, and only while every fence
	 * of its binding holds (see {@linkcode NativeClaudeInboxSender.isCurrent}). It
	 * sends nothing, is never part of a view, status, wire, or log, and a run or
	 * conversation loss ends it for good; a successor run must prove its own.
	 */
	nativeClaudeInboxSender(instanceId: string): NativeClaudeInboxSender | undefined {
		const record = this.#records.get(instanceId);
		const run = record?.nativeStatusRun;
		const inbox = run?.claudeInbox;
		const binding = inbox?.binding;
		const sender = binding?.sender;
		if (record === undefined || run === undefined || inbox === undefined || binding === undefined
			|| sender === undefined || !this.#claudeInboxBindingCurrent(record, run, inbox, binding)) {
			return undefined;
		}
		return sender;
	}

	readonly #claudeManagedSenders = new WeakMap<NativeClaudeInboxSender, NativeClaudeInboxSender>();

	/** Resolve a callback for its logical owner, never for the visible Claude pane. */
	nativeManagedClaudeInboxSender(instanceId: string, conversationId: string): NativeClaudeInboxSender | undefined {
		const record = this.#records.get(instanceId);
		const run = record?.nativeStatusRun;
		const lane = run?.mcpLane;
		const state = lane?.claudeContinuity;
		if (state === undefined) {
			const sender = this.nativeClaudeInboxSender(instanceId);
			// A Windows sender without a continuity binding still belongs to its
			// exact provider session, not to a requested successor UUID.
			return this.#shutdownPlatform !== "win32" || sender?.conversationId === conversationId ? sender : undefined;
		}
		const scope = lane?.scope;
		if (record === undefined || run === undefined || lane === undefined || scope?.conversationId !== conversationId) return undefined;
		const live = (): boolean => state.forks.size === 0 && state.end === undefined
			&& this.#nativeMcpOwnerScopeCurrent(record, run, lane, scope);
		if (!live()) return undefined;
		const sender = this.nativeClaudeInboxSender(instanceId);
		if (sender === undefined || sender.conversationId !== state.providerId) return undefined;
		if (sender.conversationId === conversationId) return sender;
		const cached = this.#claudeManagedSenders.get(sender);
		if (cached !== undefined) return cached;
		const alias: NativeClaudeInboxSender = Object.freeze({
			...sender, conversationId, isCurrent: () => live() && sender.conversationId === state.providerId && sender.isCurrent(),
		});
		this.#claudeManagedSenders.set(sender, alias);
		return alias;
	}

	/** Wait only for a temporarily uncertain Claude route, before any delivery attempt. */
	async waitForManagedClaudeInboxSender(instanceId: string, conversationId: string, signal: AbortSignal): Promise<void> {
		const record = this.#records.get(instanceId);
		const run = record?.nativeStatusRun;
		const lane = run?.mcpLane;
		const state = lane?.claudeContinuity;
		const scope = lane?.scope;
		if (record === undefined || run === undefined || lane === undefined || state === undefined
			|| scope?.conversationId !== conversationId || run.claudeInbox?.version === undefined) return;
		const deadline = performance.now() + CLAUDE_MCP_HANDOFF_MS;
		const inbox = run.claudeInbox;
		while (!signal.aborted && performance.now() < deadline && this.#nativeMcpOwnerScopeCurrent(record, run, lane, scope)
			&& (state.forks.size > 0 || state.end !== undefined
				|| (inbox.binding !== undefined && inbox.binding.sender === undefined))) {
			if (this.nativeManagedClaudeInboxSender(instanceId, conversationId) !== undefined) return;
			await delay(25, undefined, { signal, ref: false }).catch(() => undefined);
		}
	}

	/**
	 * #822: set (or, with `undefined`, clear) one hosted provider row's
	 * callback-delivery state (degraded or paused), shown on its session card and carried to viewers that
	 * negotiated it. A state is taken only by a native CLI row whose live run has a
	 * current MCP conversation scope, and it is bound to that exact scope: when the
	 * scope ends (a proved /clear, /resume, or Codex successor root) the state is
	 * cleared, so a successor conversation never inherits its predecessor's state.
	 * An unknown, Pi, or ended row is left unchanged. A change notifies like any row
	 * fact; an identical state notifies nothing. Never throws.
	 */
	setNativeCallbackDelivery(instanceId: string, state: NativeCallbackDeliveryState | undefined): void {
		try {
			const record = this.#records.get(instanceId);
			if (record === undefined || !isNativeCliBackend(record.backend)) return;
			let next: NativeCallbackDeliveryState | undefined;
			let scope: OwnedNativeMcpLaneScope | undefined;
			if (state !== undefined) {
				const run = record.nativeStatusRun;
				const lane = run?.mcpLane;
				if (run === undefined || run.retired || lane === undefined) return;
				scope = this.#nativeMcpLaneCurrentScope(record, run, lane);
				if (scope === undefined) return;
				const read = readNativeCallbackDelivery(state);
				if (read.status !== "valid") return;
				next = read.value;
			}
			const previous = record.callbackDelivery;
			const same = previous?.state === next?.state && previous?.undelivered === next?.undelivered;
			if (same && record.callbackDeliveryScope === scope) return;
			record.callbackDelivery = next;
			record.callbackDeliveryScope = scope;
			if (same) return;
			this.#safeChanged(record.id);
		} catch {
			// A display fact never escapes into the caller.
		}
	}

	/**
	 * #822: a diagnostic label for why {@linkcode nativeClaudeInboxSender} has no
	 * sender for this row right now, or `undefined` when it has one. Labels only:
	 * it re-reads the same in-memory facts in a fixed order and names the first one
	 * that fails. It is never consulted as a fence, sends and changes nothing, and
	 * carries no conversation text, endpoint, or credential.
	 */
	nativeClaudeInboxSenderLoss(instanceId: string): NativeCallbackSenderLoss | undefined {
		const record = this.#records.get(instanceId);
		if (record === undefined) return { reason: "row-unknown" };
		const run = record.nativeStatusRun;
		if (run === undefined) return { reason: "no-run" };
		const inbox = run.claudeInbox;
		if (inbox === undefined) return { reason: "no-inbox" };
		if (inbox.revoked) return { reason: "inbox-revoked" };
		if (inbox.version === undefined) return { reason: "version-unverified" };
		if (!this.#claudeInboxRunCurrent(record, run, inbox)) return { reason: "run-not-current" };
		const binding = inbox.binding;
		if (binding === undefined) {
			return inbox.lastDrop === undefined
				? { reason: "unbound" }
				: { reason: `dropped-${inbox.lastDrop.reason}`, lostAt: inbox.lastDrop.at };
		}
		if (binding.sender === undefined) return { reason: "binding-pending" };
		if (record.nativeConversationLive !== true) return { reason: "conversation-not-live" };
		if (record.nativeConversationId !== binding.sessionId) return { reason: "conversation-changed" };
		return undefined;
	}

	/**
	 * #682: the session-tool scope for ONE proved native MCP lane call, built from
	 * this manager's own records, or `undefined` when neither SessionHosts nor
	 * SessionSpawn is available for it. It is the host resolver the native
	 * session-tool delegate consumes; it activates nothing by itself.
	 *
	 * Authority. The context must be the exact frozen object THIS manager issued
	 * for a call that is still in flight and whose every lane fence still holds.
	 * Field values are never trusted: a copied, forged, or foreign-manager context,
	 * a settled call's retained context, and a stale or revoked lane all answer
	 * `undefined`. The owner identity is this manager's recorded row, backend,
	 * canonical workspace, bound conversation, and the lane's one exact-run scope.
	 *
	 * Capability. Only the existing ROUTED reporter authority is reused, with the
	 * same callbacks Pi registrations use: `onRoutedSpawnRequest` for SessionSpawn
	 * and `onSessionHostsRequest` for inspection, each with this row's id as the
	 * parent and a per-call `parentStillCurrent` that re-proves this exact lane call
	 * plus the request signal. Without a routed handler there is no scope at all:
	 * the legacy Pi-only `onSpawnRequest` is never a fallback. Inspection exists only
	 * beside routed spawn, exactly as for Pi; `createWorkspace` is declared only from
	 * the host's existing declaration, and the title-space snapshot is the manager's
	 * existing sidebar snapshot (0, which withholds SessionSpawn, when there is none).
	 *
	 * A request naming a paired `host` reaches that route's submission fence with
	 * `parentStillCurrent`. An omitted `host` (this host's ordinary own-host
	 * SessionSpawn: Pi, or a native kind after the host's fresh launch probe) is
	 * dispatched ONLY when the host declared `routedSpawnOwnHostParentProof`, i.e.
	 * that its routed handler re-reads the same proof as the last admission of
	 * its local create (Main passes it into `OwningHostService.spawnRequestedChild`,
	 * after any awaited probe and in the same synchronous stretch as the manager
	 * create that posts the row), so a fallen lane or a cancelled request before
	 * that moment admits no row, workspace, or process. With that declaration,
	 * inspection reports the host's own `ownKinds` unchanged; without it, a
	 * host-omitted request is refused with `failed` before the handler runs and
	 * inspection reports no own-host kind, since nothing proves the handler's
	 * local branch honors this lane's proof.
	 *
	 * Outcomes follow the broker's Pi semantics: a refusal before the handler runs
	 * is a definite `failed`; a handler that throws or answers anything but a closed
	 * outcome is `unknown`. Cancellation is a request to stop, never a rollback.
	 */
	nativeSessionToolScope(context: NativeMcpLaneContext): NativeSessionToolScope | undefined {
		const binding = typeof context === "object" && context !== null
			? this.#nativeMcpLaneCalls.get(context)
			: undefined;
		const routed = this.#onRoutedSpawnRequest;
		if (binding === undefined || routed === undefined) {
			return undefined;
		}
		const callCurrent = (): boolean => {
			try {
				return binding.active && this.#nativeMcpLaneCalls.get(context) === binding
					&& binding.lane.scope === binding.scope
					&& binding.scope.runScope === binding.runScope && binding.isCurrent();
			} catch {
				return false;
			}
		};
		if (!callCurrent()) {
			return undefined;
		}
		const { record, run, lane, conversationId, runScope } = binding;
		const parentId = record.id;
		const proofFor = (signal: AbortSignal | undefined): (() => boolean) =>
			(): boolean => callCurrent() && signal?.aborted !== true;
		const requestSignal = (signal: unknown): AbortSignal | undefined =>
			signal instanceof AbortSignal ? signal : undefined;

		const spawn = async (input: SessionSpawnInput, signal?: AbortSignal): Promise<SessionSpawnOutcome> => {
			const parentStillCurrent = proofFor(requestSignal(signal));
			let request: SessionSpawnInput;
			try {
				// The owner's own exact copy, under the canonical contract.
				request = parseSessionSpawnInput(input);
			} catch {
				return "failed";
			}
			if (request.host === undefined && !this.#routedSpawnOwnHostParentProof) {
				// Without the host's declaration, nothing proves the own-host branch
				// re-reads this lane's proof at its create: refused, never dispatched.
				return "failed";
			}
			if ((request.createWorkspace === true && !this.#routedSpawnCreateWorkspace)
				|| (typeof request.createWorkspace === "object" && !this.#routedSpawnCloneWorkspace)) {
				// Undeclared creation is refused before anything is sent, never dropped.
				return "failed";
			}
			if (!parentStillCurrent()) {
				return "failed";
			}
			let outcome: unknown;
			try {
				outcome = await routed(parentId, request, parentStillCurrent);
			} catch {
				return "unknown";
			}
			return parseSessionSpawnOutcome(outcome, { clone: typeof request.createWorkspace === "object" }) ?? "unknown";
		};

		const inspect = this.#onSessionHostsRequest;
		const inspectHosts = inspect === undefined ? undefined : async (signal?: AbortSignal): Promise<SessionHostsInspection> => {
			const unavailable = (reason: "cancelled" | "host-unavailable"): SessionHostsInspection =>
				Object.freeze({ outcome: "unavailable", reason });
			const external = requestSignal(signal);
			// Read live each time: the request or the lane call may end while waiting.
			const cancelled = (): boolean => external?.aborted === true || binding.signal.aborted;
			if (external?.aborted === true) {
				return unavailable("cancelled");
			}
			// Aborted when this inspection stops waiting, the request is cancelled, or
			// the lane call falls — the broker's own "stopped waiting" contract.
			const controller = new AbortController();
			const handlerSignal = AbortSignal.any(external === undefined
				? [controller.signal, binding.signal]
				: [controller.signal, binding.signal, external]);
			const parentStillCurrent = proofFor(handlerSignal);
			if (!parentStillCurrent()) {
				return unavailable("host-unavailable");
			}
			let raw: unknown;
			try {
				raw = await inspect(parentId, { signal: handlerSignal }, parentStillCurrent);
			} catch {
				raw = undefined;
			} finally {
				controller.abort();
			}
			if (cancelled()) {
				return unavailable("cancelled");
			}
			// A missing or malformed snapshot is unavailable, never an empty listing.
			const snapshot = parseSessionHostsSnapshot(raw);
			if (snapshot === undefined) {
				return unavailable("host-unavailable");
			}
			// The host's own kinds are offered only when own-host spawn carries this
			// lane's proof to its create; otherwise they name a capability it lacks.
			return Object.freeze({
				outcome: "complete",
				snapshot: this.#routedSpawnOwnHostParentProof
					? snapshot
					: Object.freeze({ ownKinds: Object.freeze([]), hosts: snapshot.hosts }),
			});
		};

		// #1020: the host's peer messaging client, offered only for a call that
		// carries its backend's root proof: a Codex call naming its bound root
		// thread, or a Claude call that consumed the correlation of its own
		// accepted root `PreToolUse` (a successor-scope call as before, or a
		// first-scope call of one of the two peer tools). A subagent's or
		// worker's call never has it. `callCurrent` is the exact fresh call
		// fence the host client re-proves on every effect; a factory that
		// throws answers nothing. Absent messaging leaves the capability
		// byte-identical to every existing lane.
		const messaging = this.#peerMessagingFor(binding, callCurrent);
		const capability: SessionHostSpawnCapability = Object.freeze({
			titleColumns: this.#sidebarTitleColumnsSnapshot() ?? 0,
			routing: true,
			...(this.#routedSpawnCreateWorkspace ? { createWorkspace: true } : {}),
			...(this.#routedSpawnCloneWorkspace ? { cloneWorkspace: true } : {}),
			...(messaging === undefined ? {} : { messaging }),
			spawn,
			...(inspectHosts === undefined ? {} : { inspectHosts }),
		});
		return Object.freeze({
			owner: Object.freeze({
				rowId: parentId,
				backend: run.backend,
				workspace: lane.workspace,
				conversationId,
				run: runScope,
			}),
			capability,
		});
	}

	/**
	 * #1020: the host's peer messaging client for ONE proved lane call, or
	 * `undefined` — the only path through which {@linkcode
	 * InstanceManagerOptions.sessionMessaging} reaches a native capability. It
	 * answers only for a root-proved call (see the capability above), and the
	 * `current` proof handed to the host re-proves this exact in-flight call on
	 * every effect, so a settled, revoked, or replaced call's client does
	 * nothing. A host factory that throws answers nothing; nothing here
	 * constructs, publishes, or widens a client.
	 */
	#peerMessagingFor(
		binding: NativeMcpLaneCallBinding,
		callCurrent: () => boolean,
	): SessionPeerClient | undefined {
		const host = this.#sessionMessaging;
		if (host === undefined) {
			return undefined;
		}
		if (binding.rootProved !== true) {
			// Discovery and unfenced requests still see the two peer tools: the
			// metadata-only client lists them and refuses everything it is asked
			// to do. Execution authority exists only beside a root-proved call.
			return METADATA_ONLY_SESSION_PEER_CLIENT;
		}
		try {
			return host(binding.record.id, callCurrent);
		} catch {
			// A host that cannot answer for this row keeps its tools listed and
			// refuses everything: never a half-built authority.
			return METADATA_ONLY_SESSION_PEER_CLIENT;
		}
	}

	/**
	 * #1020: the trusted owner-only receiving peer target of one row — or
	 * `undefined` when the row has no eligible FRESH root right now. Only a
	 * top-level hosted row answers: a Pi row through its current live
	 * registration's broker-implemented {@linkcode
	 * InstanceStatusRegistration.sessionPeerTarget}, and a native CLI row only
	 * through its lane's CURRENT proved root scope, over a fresh read of the
	 * row's own host-owned callback sender — never a PTY, never a retry, and
	 * independently of any previous managed tool call.
	 *
	 * Identity. A native target's `conversationId` is the stable native provider
	 * ROOT id: unchanged across verified resumes, and distinct after a proved
	 * clear or fork, because the successor scope is a different conversation and
	 * the old target's fence falls with its scope. Subagents and workers are
	 * permanently excluded: they are never a row's root scope, a Claude peer
	 * call additionally needs a consumed root `PreToolUse` correlation, and a
	 * Codex one must name its bound root thread. A stopped, exited, replaced,
	 * or disposing row has no target, and a missing or replaced sender makes
	 * every use of a captured target refuse. The target never travels to a
	 * tool: only the host's scoped {@linkcode SessionPeerClient} does.
	 */
	sessionPeerTarget(instanceId: string): SessionPeerTarget | undefined {
		const record = this.#records.get(instanceId);
		if (record === undefined || this.#stopping || this.#disposed) {
			return undefined;
		}
		if (isNativeCliBackend(record.backend)) {
			return this.#nativeRowSessionPeerTarget(record);
		}
		return this.#piRowSessionPeerTarget(record);
	}

	/**
	 * #1020: the Pi half of {@linkcode sessionPeerTarget}: a pass-through of
	 * the CURRENT registration's broker target, fenced on this exact record,
	 * its exact unreleased registration, and a live un-stopped child. The
	 * broker's own `current()` is re-proved through the pass-through on every
	 * use; a malformed or not-current broker answer is no target, and a
	 * delivery that throws is `unknown`, never retried.
	 */
	#piRowSessionPeerTarget(record: ManagedInstance): SessionPeerTarget | undefined {
		const registration = record.registration;
		// A Pi row carries no recorded backend or the explicit "pi" backend; only
		// the native backends are excluded here.
		if ((record.backend !== undefined && record.backend !== "pi")
			|| registration === undefined || record.registrationReleased
			|| record.pty === undefined || record.ptyExited || record.stopAdmissionClosed) {
			return undefined;
		}
		const mint = registration.sessionPeerTarget;
		if (typeof mint !== "function") {
			return undefined;
		}
		const current = (): boolean => this.#records.get(record.id) === record
			&& record.registration === registration && !record.registrationReleased
			&& record.pty !== undefined && !record.ptyExited && !record.stopAdmissionClosed
			&& !this.#stopping && !this.#disposed;
		if (!current()) {
			return undefined;
		}
		let raw: unknown;
		try {
			raw = mint.call(registration);
		} catch {
			return undefined;
		}
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
			return undefined;
		}
		const inner = raw as SessionPeerTarget;
		if (typeof inner.conversationId !== "string" || inner.conversationId === ""
			|| inner.harness !== "pi" || typeof inner.current !== "function"
			|| typeof inner.deliver !== "function") {
			return undefined;
		}
		let innerCurrent = false;
		try {
			innerCurrent = inner.current() === true;
		} catch {
			innerCurrent = false;
		}
		if (!innerCurrent) {
			return undefined;
		}
		return Object.freeze({
			conversationId: inner.conversationId,
			get sessionName() { return inner.sessionName; },
			get model() { return inner.model; },
			harness: "pi" as const,
			// The broker's own availability statement is passed through unchanged;
			// this pass-through never upgrades it.
			available: inner.available === true,
			current: (): boolean => {
				if (!current()) return false;
				try {
					return inner.current() === true;
				} catch {
					return false;
				}
			},
			deliver: async (envelope: SessionPeerEnvelope, signal: AbortSignal): Promise<SessionPeerResult> => {
				if (!current()) return "unavailable";
				if (!isSessionPeerEnvelope(envelope)) return "refused";
				if (!(signal instanceof AbortSignal) || signal.aborted) return "unavailable";
				// The broker target's own currentness is re-proved immediately before
				// the delivery, not only at mint.
				try {
					if (inner.current() !== true) return "unavailable";
				} catch {
					return "unavailable";
				}
				let result: unknown;
				try {
					result = await inner.deliver(envelope, signal);
				} catch {
					return "unknown";
				}
				return isSessionPeerResult(result) ? result : "unknown";
			},
		});
	}

	/**
	 * #1020: the native half of {@linkcode sessionPeerTarget}. The target is
	 * minted only from the lane's CURRENT proved root scope, and every use
	 * re-reads the row's host-owned callback sender fresh: a Claude row
	 * delivers over its current inbox sender (a complete inbox write is
	 * `claude_inbox_delivered`, an indeterminate one `unknown`), and a Codex row
	 * over its current owned callback sender (a provider-accepted steer, started
	 * turn, or confirmed queued row is `accepted`; nothing written is `refused`;
	 * an unprovable effect is `unknown`) — the shared #1192 rule in
	 * ./session-peer-handoff. Before any
	 * handoff the target re-proves the row fence (stop, exit, replacement) and
	 * the human-input guard: a positively observed human question — the row's
	 * pending-input fact for Claude, plus the exact Codex relay's async
	 * question queue on every write — or an unknown guard refuses with nothing
	 * written. A busy turn is never a block: busy tools are preserved and the
	 * transport delivers into the busy turn.
	 */
	#nativeRowSessionPeerTarget(record: ManagedInstance): SessionPeerTarget | undefined {
		const run = record.nativeStatusRun;
		const lane = run?.mcpLane;
		if (run === undefined || lane === undefined || run.retired
			|| record.pty === undefined || record.ptyExited || record.stopAdmissionClosed) {
			return undefined;
		}
		const scope = this.#nativeMcpLaneCurrentScope(record, run, lane);
		if (scope === undefined) {
			return undefined;
		}
		const conversationId = scope.conversationId;
		const onDelivered = (id: string, text: string, owns: () => boolean): void => {
			const review = run.reviewLane;
			if (review && !review.retired) review.handle.notePeerMessage?.(id, text, owns);
		};
		const current = (): boolean => this.#records.get(record.id) === record
			&& record.nativeStatusRun === run && !run.retired && lane.revoked !== true
			&& this.#nativeMcpLaneCurrentScope(record, run, lane) === scope
			&& record.pty !== undefined && !record.ptyExited && !record.stopAdmissionClosed
			&& !this.#stopping && !this.#disposed;
		if (record.backend === "claude") {
			// #1020 review + live provider evidence: the observer's `pendingInput`
			// census and the daemon's waiting projection are both firm refusals —
			// any observed wait on either channel refuses, even where the merged
			// row projection overwrote one channel with the other's value. But the
			// live provider (Claude Code 2.1.345, `permissions.ask` + a
			// PermissionRequest hook, observed under a synthetic model) queues an
			// inbox frame safely behind an OPEN human decision: the frame neither
			// answers nor displaces the permission prompt, the file stays absent,
			// and the model sees the frame only after the human acts. So a row
			// whose only wait-channel is the hook census is NOT disabled: the
			// census governs, and an unknown census is still unknown.
			// The target's identity is the PROVIDER root, not the managed owner's
			// logical id: a verified continuation fork deliberately keeps the
			// logical id while the provider id moves, and a peer target must never
			// follow that move onto the fork's sender.
			const providerId = lane.claudeContinuity?.providerId ?? conversationId;
			const transcript = scope.claudePeerTranscript;
			if (transcript === null) return undefined;
			// #1020 review: the daemon evidence is the peer-pinned observation,
			// not the sidebar projection — an unavailable daemon poll must not
			// erase an observed approval wait; only the daemon's own positive
			// clear does, and a wait recorded under another scope or provider
			// root governs nothing here.
			const humanInput = (): NativeSessionPeerHumanInput => {
				const daemon = run.claudeDaemonPeerInput;
				const daemonPending = daemon?.scope === scope && daemon.providerId === providerId
					? daemon.pendingInput : null;
				const hookPendingInput = run.claudeHookPendingInput;
				if (hookPendingInput === true || daemonPending === true) return "pending";
				if (hookPendingInput === false || daemonPending === false) return "none";
				return "unknown";
			};
			// The raw binding names the exact provider session it was proved for;
			// the managed accessor adds the continuity live fences (no pending
			// fork or end, current owner scope). Both must answer for THIS target.
			if (this.nativeClaudeInboxSender(record.id)?.conversationId !== providerId) {
				return undefined;
			}
			const mintedSender = this.nativeManagedClaudeInboxSender(record.id, conversationId);
			if (mintedSender === undefined) {
				return undefined;
			}
			const readSender = (): NativeSessionPeerSender | undefined => {
				// The EXACT sender this target was minted against: a missing, ended,
				// or replaced binding (a new sender object) answers none, and a
				// provider root that has moved answers none for the old provider id.
				const sender = this.nativeManagedClaudeInboxSender(record.id, conversationId);
				if (sender === undefined || sender !== mintedSender) return undefined;
				return Object.freeze({
					conversationId: providerId,
					isCurrent: (): boolean => sender.isCurrent(),
					deliver: async ({ text, signal }: {
						readonly messageId: string;
						readonly text: string;
						readonly signal: AbortSignal;
					}): Promise<SessionPeerResult> => {
						// The guard is re-read synchronously adjacent to the transport
						// call, and again — through `preWriteGuard` — immediately before
						// the socket write, beside the transport's own currency fence:
						// a wait that opened after either check refuses with nothing
						// written.
						if (humanInput() !== "none") return "refused";
						const result = await sendClaudeInboxMessage(sender.capability, text, {
							signal,
							// The peer target's exact fence rides with the human
							// guard: the underlying inbox capability does not check
							// the MCP connection or scope a peer target depends on.
							preWriteGuard: () => claudeCurrent() && humanInput() === "none",
						});
						// #1078 / #1192: the shared handoff rule — a complete inbox write
						// is `claude_inbox_delivered` (not proof the model read it); an
						// indeterminate write stays `unknown`.
						return claudeInboxSessionPeerResult(result);
					},
				});
			};
			const claudeCurrent = (): boolean => current() && scope.claudePeerTranscript === transcript
				&& (lane.claudeContinuity?.providerId ?? conversationId) === providerId
				&& this.nativeClaudeInboxSender(record.id)?.conversationId === providerId
				&& this.nativeManagedClaudeInboxSender(record.id, conversationId) === mintedSender;
			return createNativeSessionPeerTarget({
				conversationId: providerId, harness: "claude", readSender, current: claudeCurrent, humanInput, onDelivered,
				transcriptKey: transcript?.key,
				readModel: () => run.observer?.currentPeerModel?.(providerId, run.registration?.statusLineLossAt),
			});
		}
		// Codex: the owned callback sender's own currentness already fences the
		// exact ready backend, the bound root facts, and #911's open server
		// operator-input (approval, elicitation, or tool input) proof; the guard
		// below adds the relay's async question queue (#1015) at every write.
		const readSender = (): NativeSessionPeerSender | undefined => {
			const sender = this.nativeCodexCallbackSender(record.id)
				?? this.#codexStartupPeerSender(run, lane, scope, current);
			if (sender === undefined || sender.conversationId !== conversationId) return undefined;
			return Object.freeze({
				conversationId: sender.conversationId,
				isCurrent: (): boolean => sender.isCurrent(),
				deliver: async ({ messageId, text, signal }: {
					readonly messageId: string;
					readonly text: string;
					readonly signal: AbortSignal;
				}): Promise<SessionPeerResult> => {
					// The envelope's own id is the stable submission id: a second attempt
					// of the same message is refused by the sender's own no-retry guard.
					// The human-question guard travels as the sender's optional per-
					// delivery fence, so the relay's async question queue (#1015) is
					// re-read at the composer's final write edge, not only here.
					const outcome = await sender.deliver({
						clientUserMessageId: messageId,
						text,
						signal,
						extraCurrent: () => humanInput() === "none",
					});
					// #1192: the shared handoff rule, including a provider-confirmed
					// queued row whose start alone is uncertain.
					return codexCallbackSessionPeerResult(outcome);
				},
			});
		};
		const humanInput = (): NativeSessionPeerHumanInput => {
			if (record.pendingInput === true) return "pending";
			const facts = lane.ownedBackend?.observationSource?.tuiRootFacts;
			if (facts === undefined || typeof facts.current !== "function") return "unknown";
			try {
				const snapshot = facts.current();
				if (snapshot.phase === "bound" ? snapshot.rootThreadId !== conversationId
					: snapshot.phase !== "candidate" || snapshot.candidateThreadId !== conversationId) return "unknown";
				return snapshot.asyncInput === "none" ? "none"
					: snapshot.asyncInput === "pending" ? "pending" : "unknown";
			} catch {
				return "unknown";
			}
		};
		const readModel = (): string | undefined => {
			const facts = lane.ownedBackend?.observationSource?.tuiRootFacts;
			const snapshot = facts?.current();
			if (!snapshot?.connectionId) return undefined;
			const selected = snapshot.phase === "bound" ? snapshot.rootThreadId
				: snapshot.phase === "candidate" ? snapshot.candidateThreadId : undefined;
			return selected === conversationId ? facts?.peerModel?.(snapshot.connectionId, conversationId) : undefined;
		};
		const target = createNativeSessionPeerTarget({ conversationId, harness: "codex", readSender, current, humanInput, readModel, onDelivered });
		if (target !== undefined) return target;

		// The workspace-validated TUI selection can precede the first turn.
		// The same selection also survives temporary callback restrictions.
		// Only publish metadata for this exact live scope and supported backend.
		// Never promote a captured listing into a sender or a delivery target.
		const visible = (): boolean => lane.codexContinuity === true && current()
			&& (this.#nativeMcpDeliveryReceiptHeld(record, run, lane)
				|| this.#codexCandidateDiscovery(record, run, lane)?.scope === scope);
		if (!visible()) return undefined;
		return Object.freeze({
			conversationId, harness: "codex" as const, discoveryOnly: true as const,
			get model() { return readNativePeerModel(visible, readModel); },
			current: visible, available: false, deliver: async () => "unavailable" as const,
		});
	}

	/**
	 * A peer can wake a newly opened or explicitly restored Codex row before
	 * its first human turn. The TUI selection and the live observer must agree
	 * on that original thread, workspace and generation. The sender is private
	 * to SessionSend and never arms Watch or binds the general callback lane.
	 */
	#codexStartupPeerSender(
		run: OwnedNativeStatusRun, lane: OwnedNativeMcpLane, scope: OwnedNativeMcpLaneScope, current: () => boolean,
	): Pick<NativeCodexCallbackSender, "conversationId" | "isCurrent" | "deliver"> | undefined {
		const resource = lane.ownedBackend;
		const runId = scope.codexInitialConnection;
		const threadId = scope.conversationId;
		if (!this.#nativeCodexCallback || lane.codexContinuity !== true || !resource || !runId
			|| scope.codexSelection !== 0 || !current()) return undefined;
		const reader = this.#codexCallbackFacts.get(resource);
		if (!reader?.peerStartupFacts) return undefined;
		const readFacts = () => {
			try {
				if (!current()) return null;
				const proof = reader.peerStartupFacts?.();
				if (!proof || proof.threadId !== threadId || proof.runId !== runId
					|| !isCodexCallbackSupportedCliVersion(proof.version)) return null;
				const receipt = this.#codexCallbackVersions.get(run);
				if (receipt !== undefined ? receipt !== proof.version
					: !this.#nativeCodexCallbackHandshakeVersion || !this.#codexCallbackHandshakeRuns.has(run)) return null;
				const activity = proof.activity.state === "initial"
					? { state: "idle" as const, lastTurnId: null } : proof.activity;
				if (!this.#codexRecoveredWorkspaceProved(run, resource, threadId, runId, 0, activity.state === "idle")) return null;
				return { threadId, runId, activity, userStop: "none" as const };
			} catch {
				return null;
			}
		};
		const isCurrent = () => readFacts() !== null;
		if (!isCurrent()) return undefined;
		return {
			conversationId: threadId,
			isCurrent,
			deliver: ({ clientUserMessageId, text, signal, extraCurrent }) => {
				const lifetime = signal ? AbortSignal.any([signal, lane.controller.signal]) : lane.controller.signal;
				return deliverNativeCodexManagedCallback({
					lease: resource.lease, owned: { threadId, runId }, readFacts,
					isOwnedRunCurrent: () => !lifetime.aborted && isCurrent() && extraCurrent?.() === true,
					attestation: { expectedTurnSteer: true }, signal: lifetime, clientUserMessageId, text,
				});
			},
		};
	}

	/**
	 * Bind this run to the live child, in the same synchronous stretch as the spawn:
	 * mint the ONE status capture of this run from the exact record, the actual raw
	 * PTY handle, and this incarnation, and record this handle's required reader (if
	 * any) for the single artifact-release decision this run may later make. A run
	 * whose child never became live is simply never activated.
	 */
	#activateNativeStatusRun(
		record: ManagedInstance,
		run: OwnedNativeStatusRun | undefined,
		ownedBackend?: OwnedNativeCodexBackendResource,
	): void {
		if (run === undefined || run.retired || record.nativeStatusRun !== run) {
			return;
		}
		if (this.#records.get(record.id) !== record || record.pty === undefined || record.ptyExited) {
			return;
		}
		const capture = this.nativeStatusCapture(record.id);
		if (capture === undefined) {
			return;
		}
		run.capture = capture;
		// Remembered alongside it, so every later use of this capture can re-prove that
		// THIS generation of THIS handle is still what the row is running.
		run.capturePty = record.pty;
		run.captureIncarnation = record.nativeCliIncarnation;
		run.captureGeneration = record.nativeStatusObserverGeneration;
		if (run.reviewLane?.codexEvidencePrepared) run.reviewLane.captureLifetime ??= new AbortController();
		run.activated = true;
		this.#publishNativeStatusSupport(run);
		// The capture is bound to this exact live handle and incarnation, so this is the
		// first moment an owned backend's facts can be qualified, and it comes before any
		// baseline claim: a source that can state "started idle" must first know whether the
		// backend behind this row is genuinely this host's own.
		this.#deliverOwnedCodexBackendObservation(record, run, ownedBackend ?? record.nativeCodexBackend);
		// The child exists, this run's capture is bound to this exact handle and
		// incarnation, and nothing has been typed into the row: that is the only
		// moment a source may state its launch-time baseline, and the only fact the
		// manager contributes to it — that it owns this spawn. A source without the
		// hook, and a source that refuses because it already observed work, change
		// nothing, and a throw here can never disturb the live run.
		try {
			// A new attach client tells us nothing about the already-running job's
			// foreground state or its background membership.
			if (record.claudeAttachRouting?.attached !== true) run.observer?.observeOwnedStartup?.();
		} catch {
			// An observer's own baseline claim is contained: the run stays live.
		}
	}

	/**
	 * Publish THIS actual source's static applicability declaration, once, as the
	 * run's first observation: the declared categories are stated and every observed
	 * value stays unknown. A source that declares nothing publishes nothing, which
	 * keeps the row on exactly the legacy unknown path.
	 */
	#publishNativeStatusSupport(run: OwnedNativeStatusRun): void {
		if (run.retired || !run.activated || run.supportPublished) {
			return;
		}
		const capture = run.capture;
		const observer = run.observer;
		if (capture === undefined || observer === undefined) {
			return;
		}
		const declared = readNativeStatusSupport(observer.support);
		if (declared.status !== "declared" || Object.keys(declared.support).length === 0) {
			return;
		}
		run.supportPublished = true;
		capture.submit({ support: declared.support });
	}

	/**
	 * Account for the private files THIS launch's hook preparation staged, on EVERY
	 * provider fulfillment — including a fulfillment this launch never waited for.
	 *
	 * A provider may stage files long before it answers, and this launch may be
	 * abandoned, or its descriptor refused, in between. Those files are this manager's
	 * ownership from the moment the provider hands them over, so this handler is
	 * attached to the provider promise itself and adopts them exactly once. It releases
	 * them only when this launch is already known to be abandoned (no child of it can
	 * ever exist); otherwise ownership passes to the run, which follows that child's
	 * actual settlement. A run whose OBSERVATION SOURCE was retired still owns them:
	 * the child it is about to spawn may have been told to read them.
	 */
	#adoptNativeHookLease(
		record: ManagedInstance,
		run: OwnedNativeStatusRun | undefined,
		descriptor: unknown,
	): void {
		if (run === undefined || run.artifactsReleased) {
			// No source was armed for this launch, so nothing here was staged by us and
			// nothing here is ours to delete.
			return;
		}
		let adopted = false;
		const outcome = readNativeHookLaunchOutcome(descriptor);
		if (outcome !== undefined && outcome.observation === "prepared" && run.lease === undefined) {
			run.lease = outcome.lease;
			adopted = true;
		}
		// The MCP preparation's staged files (#682) are adopted by the same decision,
		// but only for a run this manager actually armed a lane for: a lease nobody
		// asked for is not ours to delete.
		const mcp = run.mcpLane === undefined ? undefined : readNativeMcpLaunchOutcome(descriptor);
		if (mcp !== undefined && mcp.mcp === "prepared" && run.mcpLease === undefined) {
			run.mcpLease = mcp.lease;
			adopted = true;
			// #911: a revoked lane must not leave a startup catalog a relay could still
			// answer from; one revoked before this adoption withdraws it at once.
			const lease = mcp.lease;
			const withdraw: unknown = (lease as { withdrawStartupCatalog?: unknown }).withdrawStartupCatalog;
			const lane = run.mcpLane;
			if (typeof withdraw === "function" && lane !== undefined) {
				const once = (): void => {
					try {
						(withdraw as () => unknown).call(lease);
					} catch {
						// The lease keeps the file for its own cleanup to report.
					}
				};
				if (lane.revoked) once();
				else lane.withdrawStartupCatalog = once;
			}
		}
		// The review lane's staged files (#736) are adopted by the same decision, and for
		// the same reason: only what THIS launch asked the provider to stage is ours to
		// delete. The live lane is NOT the question — a Stop or a shutdown clears it while
		// the provider is still preparing, and the plugin directory that preparation
		// already staged would otherwise be adopted by nobody and left behind forever.
		const review = run.reviewRequested ? readNativeReviewLaunchOutcome(descriptor) : undefined;
		if (review !== undefined && review.review === "prepared" && run.reviewLease === undefined) {
			run.reviewLease = review.lease;
			adopted = true;
		}
		if (adopted && run.abandoned) {
			this.#releaseNativeStatusArtifacts(record, run);
		}
	}

	/**
	 * Record what this launch's provider made of the bootstrap it was handed, for the
	 * OBSERVATION SOURCE only (the staged files are adopted separately, on every
	 * fulfillment).
	 *
	 * `prepared` says the child was given its own instruction to invoke the relay, and
	 * nothing else changes here. An explicit `unavailable` means this launch armed
	 * nothing: the source and observer are released, this row's provider status stays
	 * truthfully unknown, and its interactive launch (argv, environment, cwd) is exactly
	 * what the provider composed without status.
	 *
	 * Saying NOTHING is the legacy descriptor shape rather than a refusal: this run
	 * keeps its source and its observer and stays unknown until and unless actual
	 * observations arrive. Only an explicit refusal retires a run this early.
	 *
	 * That is also the load-bearing rule for an OWNED Codex launch, which composes no
	 * status hook of this host's own at all (the provider declines it, because the
	 * approved relay and its read-only RPC are that row's metadata channel): its
	 * descriptor says NOTHING by design, so the run, its capture, and its one private
	 * backend capability stay live exactly as they would for a hook-bearing run. An
	 * explicit `unavailable` or `failed` outcome keeps its existing fail-closed meaning
	 * even there, and in no case does any of this touch the row's two processes.
	 */
	#applyNativeHookOutcome(run: OwnedNativeStatusRun | undefined, descriptor: unknown): void {
		if (run === undefined || run.retired) {
			return;
		}
		const outcome = readNativeHookLaunchOutcome(descriptor);
		if (outcome === undefined) return;
		if (outcome.observation === "prepared") {
			if (run.backend === "claude" && outcome.backend === "claude" && outcome.route === "claude-settings-file"
				&& outcome.claudeStatusLinePrepared === true) run.claudeStatusLinePrepared = true;
			return;
		}
		this.#retireNativeStatusRun(run);
	}

	/* --------------------------------------------------------------------- *
	 * The OPTIONAL automatic review lane of one observed run (#736)          *
	 *                                                                        *
	 * Inert for a manager built without `nativeReviewLane`, and inert for     *
	 * every backend this slice does not arm a review hook for. Where it IS    *
	 * active it adds exactly three things to one run: one broker review-family*
	 * registration issued before the child exists, one extra review-only      *
	 * plugin directory and one extra child-environment marker on THAT launch, *
	 * and one forwarded root tool-activity note from the run's own observer   *
	 * lane. It adds no listener, socket, token store, queue, retry, review    *
	 * policy, persistence, or provider control — and it can never retire the  *
	 * run's status source or fail the launch.                                 *
	 * --------------------------------------------------------------------- */

	/**
	 * Arm this run's automatic review lane BEFORE its provider child exists, in the
	 * same pre-spawn stretch as its status source. The return value reports only
	 * whether this arming took responsibility for the launch's prepared review
	 * checkpoint (see {@linkcode PreparedNativeReviewCheckpoint.consumed});
	 * what the launch
	 * request carries is read back from `run.reviewLane`, so a lane that failed
	 * halfway simply is not there.
	 *
	 * The order is deliberate and is the whole safety story:
	 *
	 * 1. Only a backend this host arms review hooks for reaches the factory at all:
	 *    Claude Code and Codex both do, and any other backend is not consulted, not
	 *    registered, and not changed.
	 * 2. The lane's own directory is created first, exclusively and private as a best
	 *    effort; anything already standing at that path (a symlink included) is never
	 *    adopted. Permissions are never a reason to refuse.
	 * 3. Only then is the host's factory consulted. `undefined` (the host's own
	 *    per-backend opt-in is off) or a throw means no lane, and the directory this
	 *    call made is removed again.
	 * 4. Only then does the broker registration happen, so no review source can exist
	 *    for a row with no coordinator, and no coordinator can exist for a row with no
	 *    directory to work in.
	 *
	 * Every step that can fail is individually contained, and its failure means one
	 * thing only: this row has no automatic review.
	 */
	#armNativeReviewLane(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		backend: NativeCliBackend,
		preparedReview?: PreparedNativeReviewCheckpoint,
	): boolean {
		const owner = this.#nativeReviewLane;
		if (owner === undefined || run.retired || record.nativeStatusRun !== run
			|| run.reviewLane !== undefined || run.registration === undefined) {
			return false;
		}
		// Claude and Codex both arm here. Whether a Codex launch can actually carry the
		// hooks (only on the host-owned app-server backend, and only without an operator
		// hook override) is decided by the launch provider, which answers `unavailable`
		// otherwise — and that outcome retires this review lane alone, never the row's
		// status run.
		if (backend !== "claude" && backend !== "codex") {
			return false;
		}
		const registrar = this.#nativeHookRegistrar;
		const register = registrar?.registerNativeReviewSource;
		if (registrar === undefined || typeof register !== "function") {
			return false;
		}
		// The checkpoint directory is prepared ASYNCHRONOUSLY by the launch path
		// before this arming (#1055), so the Windows protected-directory creator never
		// blocks this host's event loop. The launch path gates that preparation on the
		// same three preconditions checked above, so reaching this point without a
		// prepared checkpoint means the preparation was attempted and failed — which
		// is answered exactly the way a failed synchronous creation always was: no
		// lane, and this launch unchanged.
		const checkpoint = preparedReview?.checkpoint;
		if (checkpoint === undefined) {
			return false;
		}
		let handle: NativeReviewCoordinatorHandle | undefined;
		const workspace = record.workspace;
		// The chain starts at the canonical agent directory.
		const agentDir = checkpoint.chain[0]?.path;
		try {
			handle = owner.create({
				rowId: record.id,
				backend,
				workspace,
				checkpointAgentDir: checkpoint.path,
				backgroundCensus: async (request) => {
					const observer = run.observer;
					const owned = (): boolean => !run.retired && record.nativeStatusRun === run
						&& run.observer === observer && this.#records.get(record.id) === record;
					if (!owned()) return { tasks: null, shells: null };
					try {
						const reading = await observer?.readReviewBackground?.(request);
						return owned() ? reading : { tasks: null, shells: null };
					} catch {
						return { tasks: null, shells: null };
					}
				},
				managedTaskCensus: (sessionId: string): Promise<number | null> =>
					this.#nativeReviewManagedTaskCensus(record, run, sessionId),
				managedTaskRevision: (sessionId: string): string =>
					this.#nativeReviewManagedTaskRevision(run, sessionId),
				pendingTaskResults: sessionId => this.#reviewContinuations(run, sessionId)?.tasks ?? [],
				landingConflicts: sessionId => {
					const scope = run.mcpLane?.scope;
					return scope?.runScope && this.#reviewContinuations(run, sessionId)
						? this.#nativeMcpLaneActivity?.landingConflicts?.(scope.runScope) ?? [] : [];
				},
				confirmQueuedReviewPrompt: async (sessionId, previous, next, prompt) => {
					const observer = run.observer;
					const current = () => backend === "claude" && run.observer === observer
						&& this.#nativeReviewConversationVerified(record, run, workspace, sessionId);
					return current() && await observer?.confirmQueuedReviewPrompt?.(sessionId, previous, next, prompt) === true && current();
				},
				...(agentDir === undefined ? {} : { recovery: {
					agentDir,
					verified: (sessionId: string): boolean =>
						this.#nativeReviewConversationVerified(record, run, workspace, sessionId),
				} }),
			});
		} catch {
			handle = undefined;
		}
		if (handle === null || typeof handle !== "object") {
			// No lane (the host's opt-in is off): there is nothing to dispose, so the
			// directory this call created simply goes back with it.
			this.#removeNativeReviewDirectory(checkpoint);
			return true;
		}
		const lane: OwnedNativeReviewLane = {
			handle,
			checkpoint,
			retired: false,
		};
		if (backend === "codex") {
			// The feature root is the checkpoint chain's third level, recorded by this same
			// arming. The stable hook directory is created private as a best effort and
			// used as it is when it exists — and, like the checkpoint itself, it was
			// prepared ASYNCHRONOUSLY by the launch path before this arming (#1055).
			// Without a usable directory at all the Codex lane has nowhere to keep the
			// shim its trusted hook names: no lane.
			const hookDirectory = preparedReview?.codexHookDirectory;
			if (hookDirectory === undefined) {
				this.#retireNativeReviewLane(lane);
				return true;
			}
			lane.codexHookDirectory = hookDirectory.path;
		}
		// Reading a method off a returned object is NOT a safe operation. A factory may
		// hand back a class instance or a proxy whose method getter throws, and this
		// object is as foreign as anything else the host injects. So the shape check is
		// contained, and an object this manager cannot drive is retired through the same
		// tracked path as any other unusable lane — one disposal, its checkpoint removed
		// only after that disposal settles — instead of throwing into the launch and
		// leaving a freshly created checkpoint directory unmanaged behind.
		let usable = false;
		try {
			usable = typeof handle.onReviewRequest === "function"
				&& typeof handle.noteToolActivity === "function"
				&& typeof handle.dispose === "function";
		} catch {
			// An injected method getter can fail before this lane is ever armed.
		}
		if (!usable) {
			this.#retireNativeReviewLane(lane);
			return true;
		}
		run.reviewLane = lane;
		let codexSelectionObserved = false;
		let registration: NativeReviewRegistration;
		try {
			registration = register.call(registrar, record.id, backend, {
				// The broker's authenticated callback, forwarded DIRECTLY: no promise,
				// queue, or retry stands between one held provider turn and this run's own
				// coordinator. A run that retired mid-await can only be answered by the
				// broker's own abort signal, which this manager never owns.
				onReviewRequest: (request: NativeReviewRequest, signal: AbortSignal): Promise<NativeReviewVerdict> => {
					if (lane.retired || run.retired || record.nativeStatusRun !== run
						|| run.reviewLane !== lane || this.#records.get(record.id) !== record) {
						return Promise.reject(new Error("session-host: this run's native review lane is retired"));
					}
					// #1219: this exact live lane has now received an authenticated review
					// request of its own. Presentation-only; nothing here reads it.
					lane.reviewRequestObserved = true;
					let captureScope: NativeReviewCaptureScope | undefined;
					let conflictsWithLiveTurn: ((protectedTurn?: string, pending?: boolean) => boolean) | undefined;
					const ownsCapture = () => run.activated === true && run.captureGeneration === record.nativeStatusObserverGeneration
						&& run.captureIncarnation === record.nativeCliIncarnation && run.capturePty === record.pty;
					if (lane.claudeEvidencePrepared) captureScope = ownsCapture() ? true : "unproved";
					if (lane.codexEvidencePrepared) {
						captureScope = "unproved";
						const resource = record.nativeCodexBackend;
						const readSelection = () => {
							const selection = resource !== undefined && record.nativeCodexBackend === resource
								? nativeCodexRootSelection(resource) : undefined;
							if (selection !== undefined) codexSelectionObserved = true;
							return selection;
						};
						const receivedSelection = readSelection();
						const conflictsWithSelection = (current: ReturnType<typeof readSelection>): boolean => current === undefined
							? codexSelectionObserved
							: current.threadId !== request.sessionId
								|| (receivedSelection !== undefined && current.selection !== receivedSelection.selection);
						// Authentication owns the row, not its current conversation. Even a
						// candidate selects the route; it does not grant exact turn scope.
						if (conflictsWithSelection(receivedSelection)) return Promise.resolve({ action: "allow" });
						if (resource !== undefined) try {
							const ownsResource = () => !lane.retired && !run.retired && run.reviewLane === lane
								&& record.nativeStatusRun === run && this.#records.get(record.id) === record
								&& !this.#stopping && !this.#disposed && record.backend === "codex" && run.backend === "codex"
								&& !record.stopAdmissionClosed && record.nativeCodexBackend === resource && ownsCapture()
								&& run.capturePty !== undefined && this.#nativeCliInputAdmissible(record, run.capturePty)
								&& nativeMcpOwnedBackendLive(resource);
							if (ownsResource()) {
								conflictsWithLiveTurn = (protectedTurn, pending) => {
									try {
										if (!ownsResource()) return protectedTurn !== undefined;
										const root = resource.observationSource?.tuiRootFacts?.current();
										const other = root?.rootTurnId;
										if (root?.phase === "bound" && root.rootThreadId === request.sessionId
											&& other !== undefined && other !== request.turnId
											&& resource.reviewTurnSignal?.(request.sessionId, other)?.aborted === false) return true;
										const facts = resource.reviewCallbackFacts?.();
										const activity = facts?.threadId === request.sessionId ? facts.activity : undefined;
										// A root turn/started can precede correlation. Busy activity
										// vetoes another turn, or lets the matching prompt arm
										// provisionally; only the strict signal grants exact scope.
										if (activity?.state === "busy") return activity.turnId !== request.turnId;
										if (protectedTurn !== undefined) return pending === true || activity?.state !== "idle"
											|| activity.lastTurnId !== protectedTurn;
										// A delayed first prompt can have no local replay record at all.
										return request.event === "UserPromptSubmit" && activity?.state === "idle"
											&& activity.lastTurnId === request.turnId;
									} catch {
										return protectedTurn !== undefined;
									}
								};
								const turn = request.turnId === undefined ? undefined : resource.reviewTurnSignal?.(request.sessionId, request.turnId);
								const captureLifetime = lane.captureLifetime?.signal;
								if (turn && !turn.aborted && captureLifetime && !captureLifetime.aborted) {
									const fence = AbortSignal.any([turn, captureLifetime, resource.controller.signal]);
									captureScope = { signal: fence, isLive: () => !fence.aborted && ownsResource() };
								} else if (request.event === "UserPromptSubmit") {
									// The prompt can be held before turn/start's reply. The
									// thread permits arming, but grants no turn proof or latch.
									const root = resource.observationSource?.tuiRootFacts?.current();
									if ((root?.phase === "candidate" && root.candidateThreadId === request.sessionId)
										|| (root?.phase === "bound" && root.rootThreadId === request.sessionId
											&& root.rootTurnId !== request.turnId)) captureScope = "provisional";
								}
							}
						} catch {
							// Can't prove capture scope; never fall through to context-only.
						}
						// Recheck selection at the coordinator's existing queue/settlement
						// fences. Losing proof after observing it is not a legacy route;
						// a source that never names a selection keeps its unproved path.
						const conflictsWithTurn = conflictsWithLiveTurn;
						if (receivedSelection !== undefined || conflictsWithTurn !== undefined) {
							conflictsWithLiveTurn = (turn, pending) => conflictsWithSelection(readSelection())
								|| conflictsWithTurn?.(turn, pending) === true;
						}
					}
					if (!signal.aborted) this.#reviewContinuations(run, request.sessionId)?.observe(request);
					return handle.onReviewRequest(request, signal, captureScope, conflictsWithLiveTurn);
				},
				...(backend === "claude" ? {
					onToolObservation: (observation: NativeReviewToolObservation): void => {
						if (lane.retired || run.retired || record.nativeStatusRun !== run
							|| run.reviewLane !== lane || this.#records.get(record.id) !== record
							|| record.backend !== backend || run.backend !== backend) {
							return;
						}
						try {
							// Record synchronously before the broker acknowledges receipt. A legacy
							// handle without this optional sink still answers review requests.
							// #961: a managed MCP payload survives only for this host's own
							// exact server name; anything else is identity and outcome only.
							return handle.noteToolObservation?.(
								restrictClaudeReviewManagedEvidence(observation, this.#nativeMcpLane?.serverName),
							);
						} catch {
							// Best-effort evidence cannot affect activity, the row, or a verdict.
						}
					},
				} : {}),
			});
		} catch {
			// `run.reviewLane` was already set above, so this path clears it: a launch
			// that reads the slot after a failed registration would otherwise carry a
			// lane with no broker registration behind it.
			run.reviewLane = undefined;
			this.#retireNativeReviewLane(lane);
			return true;
		}
		// The registration is a foreign object, so EVERY fact read from it — including
		// reading them at all — happens inside this contained block. A null registration,
		// a null or missing bootstrap, or a bootstrap of the right row and backend with a
		// malformed token, socket, generation, or version all answer the same way: release
		// what the broker handed us, dispose the handle this run created, and launch with
		// no review lane. Nothing here may throw into the launch.
		let trusted: NativeReviewBootstrap | undefined;
		try {
			const release = (registration as { release?: unknown } | null | undefined)?.release;
			const candidate = parseNativeReviewBootstrap(
				(registration as { bootstrap?: unknown } | null | undefined)?.bootstrap,
			);
			if (typeof release === "function" && candidate !== undefined
				&& candidate.backend === backend && candidate.instanceId === record.id) {
				trusted = candidate;
			}
		} catch {
			trusted = undefined;
		}
		if (trusted === undefined) {
			// A half-built, foreign, cross-backend, or malformed registration can never
			// route here, so it is released rather than trusted, and this launch gets no
			// review option.
			try {
				(registration as { release?: () => void } | null | undefined)?.release?.();
			} catch {
				// The broker owns its own refusal to release.
			}
			this.#retireNativeReviewLane(lane);
			return true;
		}
		lane.registration = registration;
		lane.bootstrap = trusted;
		return true;
	}

/**
 * This run's own review directory: `<session-host state dir>/native-review/
 * <sha256 of the row id>`, created exclusively and, where the platform allows,
 * privately.
 *
 * The row id is digested, never interpolated: an identifier never becomes a path
 * component here, whatever it holds.
 *
 * Permissions are never a reason to refuse. Pi itself keeps its credentials, settings,
 * and session logs in the same agent directory without checking who else can write
 * there, and a default Codex Windows sandbox install grants its sandbox users write
 * access to exactly that directory. This review is advisory, so the lane follows Pi's
 * own rule: its own directories are created private as a best effort (POSIX `0700`;
 * Windows a protected DACL through the host's state-directory creator), and existing
 * directories — Pi's agent directory, the shared session-host state directory, and an
 * existing `native-review` root — are used as they are, never inspected for ownership,
 * mode, or ACLs, and never repaired. Only a real failure (a path that is not a real
 * directory, or a directory that cannot be created) means no lane, and `undefined` is
 * the only failure answer; it changes nothing else about this row.
 *
 * What is returned is an OWNERSHIP RECORD for cleanup, not a permission proof: removal
 * must only ever delete what this lane created. The record starts at the OUTERMOST
 * directory this host can name — the canonical Pi agent directory — so a whole agent
 * tree moved away with a link left at its old path never "matches" and is never deleted
 * through. Outermost first:
 *
 *   1. the canonical agent directory,
 *   2. the session-host state directory it directly contains,
 *   3. this feature's `native-review` root,
 *   4. this lane's leaf.
 *
 * Every level is recorded by canonical path plus `lstat` device and inode. On top of
 * that, a sentinel file only this manager could have created is recorded inside the
 * leaf, because a filesystem reuses a just-freed inode and an inode match alone cannot
 * tell "still ours" from "deleted and recreated under the same name".
 *
 * This creation is ASYNCHRONOUS (#1055): the launch path awaits it before the
 * unchanged synchronous arming, so the Windows protected-directory creator runs
 * as a spawned child off the event loop. The chain recording, identity checks,
 * exclusive leaf, sentinel, and rollback rules are exactly the ones the
 * synchronous creation always had.
 */
async #createNativeReviewDirectoryAsync(record: ManagedInstance): Promise<OwnedNativeReviewDirectory | undefined> {
	const agentDir = typeof record.agentDir === "string" ? record.agentDir : "";
	if (agentDir.length === 0 || !isAbsolute(agentDir)) {
		return undefined;
	}
	const leaf = createHash("sha256").update(record.id, "utf8").digest("hex");
	const chain: OwnedNativeReviewDirectoryIdentity[] = [];
	try {
		// Level 1. The canonical agent directory, recorded by its CANONICAL path. Every
		// path below is built from this one, so a chain that still matches after the agent
		// directory itself was replaced by a link is a chain this method never records.
		const canonicalAgentDir = realpathSync(agentDir);
		const agentIdentity = this.#recordNativeReviewIdentity(canonicalAgentDir);
		if (agentIdentity === undefined) return undefined;
		chain.push(agentIdentity);
		// The host's own shared state-directory helper, the one the roster, ownership,
		// and shortcut stores already use; it creates an absent state directory
		// privately as a best effort and never inspects an existing one.
		const stateDir = ensureHostStateDir(canonicalAgentDir);
		// The state directory must be a DIRECT child of the agent directory this chain
		// recorded. Anything else means the two were not the pair this call observed.
		if (dirname(stateDir) !== canonicalAgentDir) return undefined;
		// Level 2. The shared state directory, used as it is.
		const stateIdentity = this.#recordNativeReviewIdentity(stateDir);
		if (stateIdentity === undefined) return undefined;
		chain.push(stateIdentity);
		// Level 3. This feature's own root: created private when absent, used as it is
		// when it already exists.
		const root = join(stateDir, NATIVE_REVIEW_DIR_NAME);
		const rootIdentity = await this.#ensureNativeReviewDirectoryAsync(root, false);
		if (rootIdentity === undefined) return undefined;
		chain.push(rootIdentity);
		// Level 4. The leaf, created exclusively and never adopted: an existing entry
		// there is by definition not one this call made.
		const leafIdentity = await this.#ensureNativeReviewDirectoryAsync(join(root, leaf), true);
		if (leafIdentity === undefined) return undefined;
		chain.push(leafIdentity);
		// The ownership sentinel: exclusive, unguessable, and never touched again. Its
		// recorded identity is what distinguishes this directory from a new one that later
		// inherits the same name, the same path, and even the same inode.
		const sentinel = this.#createNativeReviewSentinel(leafIdentity.path);
		if (sentinel === undefined) {
			// No sentinel means there is no recursive ownership record to be had, so this
			// rollback never asks for one. It removes the leaf it just created with the one
			// call that cannot recurse — `rmdir` fails on a non-empty directory — and only
			// after re-checking the chain down to that leaf.
			if (this.#nativeReviewDirectoryChainIsOurs(chain)) rmdirSync(leafIdentity.path);
			return undefined;
		}
		return { path: leafIdentity.path, chain, sentinel };
	} catch {
		// Nothing is guessed at here: the lane is simply not armed, and no path this
		// call may have touched is treated as ours.
		return undefined;
	}
}

/**
 * Whether this launch would arm a review lane at all: the same three
 * preconditions {@link #armNativeReviewLane} checks before it touches the
 * filesystem (a lane owner, a registrar that supports the review family, and a
 * backend this host arms review hooks for). The launch path prepares the lane's
 * checkpoint directory asynchronously only when this answers true, so a
 * manager or a backend that never arms a lane gains no new await on the
 * launch path.
 */
#nativeReviewLaneWouldArm(backend: NativeCliBackend): boolean {
	if (this.#nativeReviewLane === undefined) {
		return false;
	}
	const registrar = this.#nativeHookRegistrar;
	if (registrar === undefined || typeof registrar.registerNativeReviewSource !== "function") {
		return false;
	}
	return backend === "claude" || backend === "codex";
}

/**
 * Prepare one launch's review checkpoint — and, for a Codex launch, its stable
 * hook directory — ASYNCHRONOUSLY, before the unchanged synchronous arming
 * (#1055): on Windows the protected-directory creator runs as a spawned child
 * awaited here instead of blocking the arming stretch. The rules are the
 * synchronous creation's rules verbatim — same chain, identity checks,
 * exclusive leaf, sentinel, and rollback — and the result is the ownership
 * record the synchronous arming would have made itself.
 *
 * `undefined` means no lane for this launch: the preparation failed, which is
 * the contained "no automatic review" answer a failed creation has always
 * produced, with the launch itself unchanged. A checkpoint this method made but
 * cannot hand over (a failed Codex hook directory) goes back through the same
 * identity-checked removal before returning; a prepared directory is never
 * leaked here.
 */
async #prepareNativeReviewCheckpoint(
	record: ManagedInstance,
	backend: NativeCliBackend,
): Promise<PreparedNativeReviewCheckpoint | undefined> {
	const checkpoint = await this.#createNativeReviewDirectoryAsync(record);
	if (checkpoint === undefined) {
		return undefined;
	}
	if (backend !== "codex") {
		return { checkpoint, consumed: false };
	}
	// The stable hook directory is the one other directory a Codex launch creates
	// per launch on first use; it is prepared here for the same reason and by the
	// same rules as the checkpoint's own root. It is shared by every Codex row
	// and outlives every lane, so a preparation that fails after it exists
	// leaves it in place — it is never this preparation's to remove — and only
	// the checkpoint goes back through the ownership check.
	const root = checkpoint.chain[2]?.path;
	const codexHookDirectory = root === undefined
		? undefined
		: await this.#ensureNativeReviewDirectoryAsync(join(root, NATIVE_REVIEW_CODEX_HOOK_DIR_NAME), false);
	if (codexHookDirectory === undefined) {
		this.#removeNativeReviewDirectory(checkpoint);
		return undefined;
	}
	return { checkpoint, codexHookDirectory, consumed: false };
}

/**
 * Create this lane's ownership sentinel inside its own directory: exclusively (never
 * over anything), at mode `0600` where the platform honours it, under a name carrying
 * fresh entropy, and then re-inspected with `lstat` so a symlink or a non-file standing
 * there is refused rather than trusted. `undefined` means this lane has no ownership
 * record and so no lane. The sentinel's permissions are not checked: it holds nothing,
 * and only its identity matters.
 */
#createNativeReviewSentinel(directory: string): OwnedNativeReviewDirectoryIdentity | undefined {
	const path = join(directory, `${NATIVE_REVIEW_SENTINEL_PREFIX}${randomBytes(16).toString("hex")}`);
	try {
		writeFileSync(path, "", { mode: 0o600, flag: "wx" });
		const stats = lstatSync(path, { bigint: true });
		if (stats.isSymbolicLink() || !stats.isFile()) return undefined;
		return { path, dev: stats.dev, ino: stats.ino };
	} catch {
		return undefined;
	}
}

/**
 * Record what one directory in this lane's chain IS right now, from `lstat` alone —
 * never `stat`, which follows a symlink and would report the target it points at as
 * though it stood here — and confirm the path is its OWN canonical path, so no level
 * of this chain can be a link standing where a real directory was recorded.
 *
 * This is identity, not permission: who owns the directory and what its mode or ACL
 * grants is deliberately never asked (see {@link #createNativeReviewDirectoryAsync}).
 */
#recordNativeReviewIdentity(path: string): OwnedNativeReviewDirectoryIdentity | undefined {
	let stats: BigIntStats;
	try {
		stats = lstatSync(path, { bigint: true });
	} catch {
		return undefined;
	}
	if (stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
	try {
		if (realpathSync(path) !== path) return undefined;
	} catch {
		return undefined;
	}
	return { path, dev: stats.dev, ino: stats.ino };
}

/**
 * The asynchronous twin of this lane's per-level creation: identical rules —
 * the protected-directory creator is attempted first and an ordinary
 * `mkdir(0700)` stands in when it cannot claim protection; an existing entry
 * is ordinary for the shared root and a refusal for the exclusive leaf;
 * identity is recorded from `lstat` alone — with only the creator awaited
 * instead of blocking the event loop.
 *
 * On Windows the creation is first attempted through the host's protected-directory
 * creator, which sets a private DACL at creation; when that creator is unavailable or
 * cannot verify its result, an ordinary directory is what this lane gets, and that is
 * not a refusal. On POSIX the awaited creator performs the same exclusive `0700`
 * creation the plain `mkdir` performed, so every outcome and filesystem effect is
 * the same on every platform; an existing directory's mode is never changed.
 */
async #ensureNativeReviewDirectoryAsync(
	path: string,
	exclusive: boolean,
): Promise<OwnedNativeReviewDirectoryIdentity | undefined> {
	let created = false;
	const { outcome } = await createSessionHostStateDirectoryAsync(path);
	if (outcome === "existing") {
		if (exclusive) return undefined;
		return this.#recordNativeReviewIdentity(path);
	}
	created = outcome === "created-protected" || outcome === "created-unverified";
	if (!created) {
		// `0700` at creation: the umask can only narrow it, so no follow-up `chmod`
		// (which would follow a link swapped in after `mkdir`) is needed.
		try {
			mkdirSync(path, { mode: 0o700 });
		} catch (error) {
			if (exclusive || (error as NodeJS.ErrnoException)?.code !== "EEXIST") return undefined;
		}
	}
	return this.#recordNativeReviewIdentity(path);
}

/**
 * True only while EVERY directory of a recorded chain is still exactly the directory
 * this manager recorded: at each level, `lstat` (never a following `stat`), the recorded
 * CANONICAL path itself rather than a link wearing that name, and the same device and
 * inode. Anywhere in that chain a replacement of any kind ends the match, and an
 * unmatched chain is never removed. Permissions play no part, so a grant added to any
 * of these directories after arming never strands a lane's directory at cleanup.
 *
 * A chain of any other length than the fixed four levels matches nothing.
 */
#nativeReviewDirectoryChainIsOurs(chain: readonly OwnedNativeReviewDirectoryIdentity[]): boolean {
	if (chain.length !== 4) return false;
	for (const level of chain) {
		const current = this.#recordNativeReviewIdentity(level.path);
		if (current === undefined) return false;
		if (current.dev !== level.dev || current.ino !== level.ino) return false;
	}
	return true;
}

/**
 * The full ownership proof for one lane: the directory chain above, plus the sentinel.
 * The chain alone is not enough, because a filesystem reuses a just-freed inode — the
 * lane's ownership sentinel must also still be there, a regular file at the same device
 * and inode. A directory deleted and recreated under the same name, with
 * the same device and inode, has no sentinel, so it fails here and is preserved.
 */
#nativeReviewChainIsOurs(directory: OwnedNativeReviewDirectory): boolean {
	if (!this.#nativeReviewDirectoryChainIsOurs(directory.chain)) return false;
	let sentinel: BigIntStats;
	try {
		sentinel = lstatSync(directory.sentinel.path, { bigint: true });
	} catch {
		return false;
	}
	if (sentinel.isSymbolicLink() || !sentinel.isFile()) return false;
	if (sentinel.dev !== directory.sentinel.dev || sentinel.ino !== directory.sentinel.ino) return false;
	return true;
}

/**
 * Remove one review lane's directory, best effort and ONLY on a completed ownership
 * match. The whole chain is re-checked first, without following a symlink at
 * any level, so a leaf that was replaced is preserved rather than deleted, and a
 * symlinked or otherwise replaced ancestor can never turn this removal into a
 * recursive delete of a directory outside this lane's tree. Nothing outside the leaf is
 * ever reached, and a preserved replacement is never a row failure.
 */
#removeNativeReviewDirectory(directory: OwnedNativeReviewDirectory | undefined): void {
	if (directory === undefined) return;
	try {
		if (!this.#nativeReviewChainIsOurs(directory)) return;
		rmSync(directory.path, { recursive: true, force: false, maxRetries: 0 });
	} catch {
		// A cleanup failure is never a row failure, and never a reason to reach
		// further: the lane is already retired and its token is already gone.
	}
}

	/**
	 * Retire one review lane exactly once, synchronously, and never throw.
	 *
	 * The registration goes first (no later request can arrive), then the handle's own
	 * disposal, then — only after that disposal settles — the private directory. The
	 * disposal promise is tracked so manager disposal waits for it; retirement itself
	 * never awaits, because it runs on stop, exit, removal, and disposal paths that must
	 * not gain a new suspension point.
	 */
	#retireNativeReviewLane(lane: OwnedNativeReviewLane | undefined): void {
		if (lane === undefined || lane.retired) {
			return;
		}
		lane.retired = true;
		lane.captureLifetime?.abort();
		const registration = lane.registration;
		lane.registration = undefined;
		if (registration !== undefined) {
			try {
				registration.release();
			} catch {
				// The broker owns its own refusal to release; the token is gone either way.
			}
		}
		let disposal: Promise<unknown>;
		try {
			disposal = Promise.resolve(lane.handle.dispose());
		} catch {
			disposal = Promise.resolve();
		}
		const tracked: Promise<void> = Promise.resolve(disposal).then(
			() => undefined,
			() => undefined,
		).then(() => {
			this.#nativeReviewLaneDisposals.delete(tracked);
			// Only now — after the coordinator said it is done — may its private
			// directory go, and only if it is still the directory this manager made.
			this.#removeNativeReviewDirectory(lane.checkpoint);
		});
		this.#nativeReviewLaneDisposals.add(tracked);
	}

	/**
	 * Wait for every review-lane disposal this manager started and has not seen settle
	 * (#736), including the private directory removal each one schedules. Retirement is
	 * synchronous by design, so this is the one place that obligation is honored: an
	 * idempotent loop, because a coordinator that disposes by retiring another row's
	 * lane can add to the set while this waits.
	 */
	async #awaitNativeReviewLaneDisposals(): Promise<void> {
		while (this.#nativeReviewLaneDisposals.size > 0) {
			const outstanding = [...this.#nativeReviewLaneDisposals];
			await Promise.allSettled(outstanding);
			// A disposal whose own settle handler never ran (a coordinator that never
			// answers) must not spin forever: drop what this round already awaited.
			for (const settled of outstanding) this.#nativeReviewLaneDisposals.delete(settled);
		}
	}

	/**
	 * Record what this launch's provider made of the review bootstrap it was handed.
	 *
	 * `prepared` says the child was given this family's own hook instruction, and
	 * nothing else changes here. Anything else — an explicit `unavailable`, or a
	 * descriptor that says nothing about a lane this manager armed — drops ONLY this
	 * run's review lane: its status source, its observer, its MCP lane, its inbox, and
	 * its interactive launch all stay exactly as they are. This is the deliberate
	 * opposite of {@linkcode InstanceManager.#applyNativeHookOutcome}, whose explicit
	 * refusal retires the whole status run: a review lane is an added capability, and
	 * losing it is never a reason to stop observing a row or to fail its launch.
	 */
	#applyNativeReviewOutcome(
		record: ManagedInstance,
		run: OwnedNativeStatusRun | undefined,
		descriptor: unknown,
	): void {
		if (run === undefined || run.retired || run.reviewLane === undefined
			|| record.nativeStatusRun !== run || this.#records.get(record.id) !== record) {
			return;
		}
		const outcome = readNativeReviewLaunchOutcome(descriptor);
		if (outcome !== undefined && outcome.review === "prepared") {
			const lane = run.reviewLane;
			try {
				if (run.reviewRequested && record.backend === "codex" && run.backend === "codex"
					&& outcome.backend === "codex" && outcome.route === "codex-owned-backend-config") {
					lane.codexEvidencePrepared = true;
				}
				if (run.reviewRequested && record.backend === "claude" && run.backend === "claude"
					&& outcome.backend === "claude" && outcome.route === "claude-plugin-dir") {
					lane.claudeEvidencePrepared = true;
				}
			} catch {
				// An unreadable private evidence receipt changes no existing launch outcome.
			}
			return;
		}
		// The staged files this fulfillment carried (if any) were adopted by the same
		// decision that adopts every other artifact of this launch, so dropping the lane
		// here never strands them: `#releaseNativeStatusArtifacts` still owns them.
		const lane = run.reviewLane;
		run.reviewLane = undefined;
		this.#retireNativeReviewLane(lane);
	}

	/**
	 * Note one ROOT tool item of an owned Codex run for its own review coordinator
	 * (#736). The item reached here through the run's own owned status consumer, which
	 * reports only a bound root thread's newly started item, once per item. #754: every
	 * category is actual tool activity; whether it was a write is decided only from
	 * positive observation findings or the workspace delta, never from the category.
	 * Fire-and-forget and contained, like the Claude half below.
	 */
	#noteNativeReviewCodexToolActivity(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		threadId: string,
		category: string,
	): void {
		const lane = run.reviewLane;
		if (lane === undefined || lane.retired || run.retired || record.nativeStatusRun !== run
			|| this.#records.get(record.id) !== record || record.backend !== "codex") {
			return;
		}
		if (typeof threadId !== "string" || threadId.length === 0
			|| typeof category !== "string" || category.length === 0) {
			return;
		}
		try {
			lane.handle.noteToolActivity(threadId, { toolName: category });
		} catch {
			// Fire-and-forget: a coordinator that throws never disturbs this run.
		}
	}

	/**
	 * Note one ROOT tool activity of this run for its own review coordinator (#736).
	 *
	 * Only a root event of this exact run's backend qualifies: `agent_id === undefined`
	 * is the provider's own root scope, and a child/subagent event is never root
	 * activity. Only the two post-tool events count, and only with a usable
	 * `tool_name` and `session_id`. #754: the note is activity only; the tool name is
	 * never a read-only exemption or a write finding.
	 *
	 * Nothing is queued, retried, or replayed, and a throw is contained: this note can
	 * never disturb the delivery, the row, or the observer that received the same event.
	 */
	#noteNativeReviewToolActivity(run: OwnedNativeStatusRun, event: NativeHookEvent): void {
		const lane = run.reviewLane;
		if (lane === undefined || lane.retired) {
			return;
		}
		if (event.backend !== "claude" || event.agent_id !== undefined) {
			return;
		}
		if (event.hook_event_name !== "PostToolUse" && event.hook_event_name !== "PostToolUseFailure") {
			return;
		}
		const toolName = event.tool_name;
		const sessionId = event.session_id;
		if (typeof toolName !== "string" || toolName.length === 0
			|| typeof sessionId !== "string" || sessionId.length === 0) {
			return;
		}
		try {
			lane.handle.noteToolActivity(sessionId, { toolName });
		} catch {
			// A review lane's own activity note is advisory and contained.
		}
	}

	/**
	 * The launch-request half of this run's review lane, or `undefined` (absence, which
	 * is every existing launch). Read from the armed lane rather than passed along, so
	 * a lane that failed between arming and this read cannot smuggle a stale bootstrap
	 * into a request.
	 */
	#nativeReviewLaunchOption(
		run: OwnedNativeStatusRun | undefined,
		backend: NativeCliBackend,
	): NativeCliNativeReviewLaunchOption | undefined {
		if (run === undefined || run.retired || (backend !== "claude" && backend !== "codex")) {
			return undefined;
		}
		// The lane's OWN parsed copy, never the registration's raw `bootstrap` again.
		// That registration is a foreign object: the same property read a second time,
		// outside the contained validation path, is free to throw, to answer null, or to
		// answer something else entirely — and this runs on the launch path, where any of
		// those would abort the row. The value handed to the provider is exactly the one
		// this module parsed and proved, once, at arming.
		const bootstrap = run.reviewLane?.bootstrap;
		if (bootstrap === undefined || bootstrap.backend !== backend || bootstrap.instanceId !== run.rowId) {
			return undefined;
		}
		if (backend === "codex") {
			const codexHookDirectory = run.reviewLane?.codexHookDirectory;
			return codexHookDirectory === undefined ? undefined : { bootstrap, codexHookDirectory };
		}
		return { bootstrap };
	}

	/* --------------------------------------------------------------------- *
	 * The OPTIONAL native MCP lane of one observed run (#682)                *
	 *                                                                        *
	 * Inert for a manager built without `nativeMcpLane`. Where it IS active  *
	 * it adds one broker MCP source per observed local native launch, issued *
	 * before the child exists, whose endpoint reaches the injected owner     *
	 * delegate ONLY for the exact current run and the one conversation that  *
	 * run's own observer proved. It adds no listener, socket, token store,   *
	 * tool, authorization rule, persistence, or status/callback change.      *
	 * --------------------------------------------------------------------- */

	/**
	 * Arm this run's MCP lane BEFORE its provider child exists, and answer the launch
	 * option to hand the provider — or `undefined`, which leaves the request exactly
	 * as it would be without a lane. Every failure is contained: a registrar that
	 * throws, or a registration without a usable bootstrap for this exact row and
	 * backend, means "no lane", never "this row failed".
	 */
	#armNativeMcpLane(
		record: ManagedInstance,
		run: OwnedNativeStatusRun | undefined,
		backend: NativeCliBackend,
		workspace: string,
	): NativeCliNativeMcpOption | undefined {
		const owner = this.#nativeMcpLane;
		if (owner === undefined || run === undefined || run.retired || record.nativeStatusRun !== run
			|| run.mcpLane !== undefined) {
			return undefined;
		}
		const lane: OwnedNativeMcpLane = {
			...(backend === "claude" && owner.claudeContinuity === true ? {
				claudeContinuity: { armedAt: Date.now(), forks: new Map(), spent: new Map(), logicalIds: new Map(),
					...((claudeContinuityPlatformForTests ?? process.platform) === "win32"
						? { windows: { identityEpoch: 0, forkEpoch: 0, unpinnedSeen: new Set<string>() } } : {}) },
			} : {}),
			workspace,
			controller: new AbortController(),
			revoked: false,
			everBound: false,
			retiredConversations: new Set(),
			conversationEndedAt: new Map(),
			spentToolUseIds: new Set(),
			requiresOwnedBackend: backend === "codex",
			...(backend === "codex" && owner.codexContinuity === true ? { codexContinuity: true as const } : {}),
		};
		const delegate = owner.delegate;
		const endpoint: NativeMcpToolEndpoint = {
			listTools: (request) => {
				// Pre-proof discovery only (#682), or a Codex successor gap (#839):
				// never the delegate, never a call.
				const early = this.#nativeMcpPreProofCatalog(record, run, lane, request?.signal);
				if (early !== undefined) {
					return Promise.resolve(early);
				}
				// Post-clear discovery is metadata-only and never reaches the delegate.
				const successor = this.#nativeMcpSuccessorDiscovery(record, run, lane, request?.signal);
				return successor !== undefined
					? successor
					: this.#nativeMcpScopedDiscovery(record, run, lane, request?.signal, delegate);
			},
			callTool: (request) => this.#dispatchNativeMcpLane(
				record, run, lane, request?.signal,
				(context) => delegate.callTool(context, { name: request.name, arguments: request.arguments }),
				// Only a post-clear successor scope reads the tool-use id, and only a
				// Codex lane the thread id (#839), each as a matching key.
				{ name: request?.name, toolUseId: request?.toolUseId, threadId: request?.threadId },
			),
		};
		let registration: NativeMcpRegistration;
		try {
			registration = owner.registrar.registerNativeMcpSource(record.id, backend, endpoint,
				lane.claudeContinuity !== undefined ? { claudeContinuity: true }
					: backend === "codex" && owner.codexContinuity === true ? { codexContinuity: true } : undefined);
		} catch {
			return undefined;
		}
		// The same strict parser the launch adapter applies: a bootstrap it would refuse
		// (bad version, token, socket path, or extra field) must never reach it, because
		// that refusal would fail the whole interactive launch instead of omitting MCP.
		const bootstrap = parseNativeMcpBootstrap(registration?.bootstrap);
		if (typeof registration?.release !== "function"
			|| bootstrap === undefined
			|| bootstrap.backend !== backend
			|| bootstrap.instanceId !== record.id) {
			// Never adopted, so released directly; the provider receives no MCP option.
			try {
				registration?.release();
			} catch {
				// The broker owns its own refusal to release.
			}
			return undefined;
		}
		lane.registration = registration;
		run.mcpLane = lane;
		// #911: a Codex continuity launch may stage the fixed pre-proof catalog for the
		// relay's startup listing. Fresh copies only, metadata only: the delivery copy
		// rides only where this host has Codex callbacks on, and the launcher still
		// adds it only beside that launch's own verified callback receipt.
		const baseline = this.#nativeMcpPreProofTools;
		const delivery = this.#nativeCodexCallback ? this.#nativeMcpDeliveryTools : undefined;
		const startupCatalog = backend === "codex" && lane.codexContinuity === true && bootstrap.codexContinuity === true
			&& baseline !== undefined
			? {
				baseline: structuredClone(baseline) as NativeMcpToolDescriptor[],
				...(delivery === undefined ? {} : { delivery: structuredClone(delivery) as NativeMcpToolDescriptor[] }),
			}
			: undefined;
		return { bootstrap, serverName: owner.serverName, ...(startupCatalog === undefined ? {} : { startupCatalog }) };
	}

	/**
	 * Record what this launch's provider made of its MCP option. Only an explicit,
	 * usable `prepared` outcome for this run's backend keeps the lane; `unavailable`,
	 * a malformed outcome, or silence revokes it. The spawn descriptor is unaffected
	 * either way, and staged files were already adopted on fulfillment.
	 */
	#applyNativeMcpOutcome(run: OwnedNativeStatusRun | undefined, descriptor: unknown): void {
		const lane = run?.mcpLane;
		if (run === undefined || lane === undefined || lane.revoked) {
			return;
		}
		const outcome = readNativeMcpLaunchOutcome(descriptor);
		if (outcome === undefined || outcome.mcp !== "prepared" || outcome.backend !== run.backend) {
			this.#revokeNativeMcpLane(lane);
		}
	}

	/** Claude's Agents view can start an unrelated helper and a real continuation
	 * side by side. Only the current UUID, an ordinary replacement, or the exact
	 * provider-recorded continuation may affect this owned run. */
	#screenClaudeMcpHook(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		state: ClaudeMcpContinuity,
		event: NativeHookEvent,
	): boolean {
		if (lane.revoked || event.backend !== "claude" || event.agent_id !== undefined) return true;
		const sessionId = event.session_id;
		if (event.hook_event_name === "SessionStart") {
			if (!isNativeConversationId(sessionId) || !nativeCwdResolvesToWorkspace(event.cwd, lane.workspace)) return false;
			const windows = state.windows;
			if (state.promoting?.event === event) return true;
			const branched = event.source === "fork" && this.#isClaudeBranchStart(state, event);
			if (windows !== undefined && event.source === "fork") {
				// #911 Windows: every fork candidate is screened before the unbound and
				// same-UUID shortcuts, and fences any capture begun before it. A fork never
				// opens a first scope without a proved predecessor, never names the current
				// UUID, and needs the exact live predecessor with that predecessor's own bound
				// root transcript. A pinned pre-fork witness is used whenever the lane has one;
				// a startup whose proof never answered (the fresh transcript file was not ready
				// yet, and no later admitted hook re-captured it) is not refused on that account
				// alone: the same exact bounded native read of that one bound path then answers
				// with no expected file identity, and only its verdict moves any authority.
				// A successor refused while nothing was bound (or after the witness was
				// genuinely invalidated) is remembered for the lane's lifetime, so a replay
				// after a fresh pin is still refused; once the non-evicting set holds its
				// bound, every later fork is refused.
				// The vetoes compare lowercase UUID keys (the validator and the native reader
				// accept either hex case); the live-predecessor check and the proof keep the
				// exact provider strings.
				windows.forkEpoch += 1;
				const successorKey = sessionId.toLowerCase();
				// A `/branch` (#790) reads no continuation and takes over no owner, so of
				// these fences only the replay vetoes concern it.
				if (branched) {
					return successorKey !== state.providerId?.toLowerCase() && !windows.unpinnedSeen.has(successorKey)
						&& windows.unpinnedSeen.size < CLAUDE_MCP_MAX_UNPINNED_SEEN_FORKS;
				}
				// #911/#912 Windows: Agents-view successor continuity is a privilege of the
				// protected managed route alone. A row without it keeps its ordinary launch
				// and its current conversation's tools (and /clear or /resume still give a
				// fresh owner below), but a fork never starts a continuation proof, so the
				// predecessor's logical owner can never transfer.
				if (record.claudeAttachRouting?.windowsManaged !== true) return false;
				if (successorKey === state.providerId?.toLowerCase()) return false;
				if (windows.unpinnedSeen.has(successorKey)
					|| windows.unpinnedSeen.size >= CLAUDE_MCP_MAX_UNPINNED_SEEN_FORKS) return false;
				if (state.providerId === undefined || state.transcript === undefined) {
					windows.unpinnedSeen.add(successorKey);
					return false;
				}
				// #911 Windows: an accepted ordinary `SessionEnd` keeps this UUID and its
				// logical owner for a later recovery, but `state.end` already makes that owner
				// unavailable for MCP calls, so it can never start a new follow. Only an
				// admitted root that clears the end makes a follow eligible again.
				if (state.end !== undefined || record.nativeConversationLive !== true
					|| record.nativeConversationId !== state.providerId) return false;
			}
			if (state.providerId === undefined) return true;
			if (windows !== undefined && sessionId.toLowerCase() === state.providerId.toLowerCase()) {
				if (event.source !== "startup"
					&& state.transcript !== undefined && state.transcript.path !== event.transcript_path) {
					// #911 Windows: a validated same-UUID non-startup root, in either hex case,
					// naming another transcript, or none, ends the old pre-fork witness here,
					// before the exact-UUID and end-state returns, so even a root this screen or
					// the observer then drops leaves no obsolete witness usable. Only a
					// positively admitted dispatch may establish a new witness.
					this.#invalidateClaudeMcpWindowsWitness(state, windows);
				}
				// #911 Windows: the case fold is deny-only. A case-only spelling of the
				// current UUID is never the current conversation and never a different one:
				// it reaches neither the observer nor the replacement branch below.
				if (sessionId !== state.providerId) return false;
			}
			if (sessionId === state.providerId) {
				return state.end === undefined || event.source === "resume" || event.source === "startup"
					|| (state.end.reason === "clear" && event.source === "clear"
						&& (state.end.relayAt === undefined || event.relayStartedAtMs === undefined || event.relayStartedAtMs >= state.end.relayAt));
			}
			if (event.source === "fork" && !branched) {
				const transcript = state.transcript;
				const scope = lane.scope;
				const stamp = event.relayStartedAtMs;
				if (stamp !== undefined && (stamp < Math.max(state.startRelayAt ?? 0,
					nativeMcpClearNow() - CLAUDE_MCP_MAX_HOOK_AGE_MS) || stamp > nativeMcpClearNow())) return false;
				if (transcript !== undefined && scope !== undefined && !scope.ended
					&& state.forks.size < CLAUDE_MCP_MAX_PENDING_FORKS && !state.forks.has(sessionId)) {
				const fork: ClaudeMcpFork = { event: Object.freeze({ ...event }), held: [] };
					state.forks.set(sessionId, fork);
				fork.checked = this.#followClaudeMcpContinuation(record, run, lane, scope, state, state.providerId, sessionId, transcript, fork);
				}
				return false;
			}
			// /clear, /resume and /branch create a new logical owner; they never inherit the
			// predecessor's work. A resume/clear whose end hook was lost still recovers.
			return branched || event.source === "resume" || event.source === "clear";
		}
		if (state.providerId === undefined) return true;
		if (sessionId !== state.providerId) {
			const fork = typeof sessionId === "string" ? state.forks.get(sessionId) : undefined;
			if (fork !== undefined && fork.held.length < 2 * NATIVE_MCP_CLEAR_MAX_PENDING_CORRELATIONS) {
				// Claude waits for the hook ACK, not for its transcript append. Keep
				// this small set until the exact candidate is accepted or discarded.
				fork.held.push(Object.freeze({ ...event }));
			}
			return false;
		}
		if (event.hook_event_name === "SessionEnd") {
			const stamp = event.relayStartedAtMs;
			if (stamp !== undefined && state.startRelayAt !== undefined && stamp < state.startRelayAt) return false;
			if (event.reason === "clear" && !lane.scope?.ended) this.#claudePeerClears.set(sessionId, randomUUID());
			state.end = { reason: event.reason, relayAt: stamp, promptId: event.prompt_id };
			if (state.windows !== undefined) {
				// #911 Windows: an end that keeps this owner for a later recovery still ends
				// every pending continuation follow and its witness capture now, so a verdict
				// answering after the end (or after the recovery) can transfer nothing. The
				// bound transcript path and any pinned witness stay for that recovery.
				state.windows.capture = undefined;
				state.forks.clear();
			}
			this.#retireClaudeMcpKeys(lane);
			if (event.reason === "clear" || event.reason === "resume" || event.reason === "logout"
				|| event.reason === "prompt_input_exit") {
				this.#endNativeMcpLaneScope(lane, lane.scope);
			}
			return true;
		}
		// An ambiguous end can race a provider restart. Keep the owner, but do not
		// let a delayed turn or tool hook reopen it in place of a fresh root start.
		return state.end === undefined;
	}

	/**
	 * Claude reports several things as a root `SessionStart(source=fork)`. An Agents-view
	 * continuation moves the live conversation under a new id, with no `SessionEnd`, and
	 * must prove that link before it takes over the owner. A background copy is not this
	 * row's conversation at all. A `/branch` (#790) first ends the bound conversation with
	 * `reason=resume`, exactly as `/resume` does, and then starts a separate one, which
	 * gets the same fresh owner a `/resume` gets.
	 *
	 * Both `/branch` hooks carry the prompt id of that one command, which ties the start
	 * to this end: an end whose own start never came cannot admit another fork later.
	 * Both relay stamps must also show a recent start soon after the end. Anything
	 * missing leaves the fork an unproved continuation, so a `/branch` whose end is lost
	 * or arrives late stays refused until the next `/resume` or `/clear`.
	 */
	#isClaudeBranchStart(state: ClaudeMcpContinuity, event: NativeHookEvent): boolean {
		const end = state.end;
		const startedAt = event.relayStartedAtMs;
		if (end?.reason !== "resume" || end.relayAt === undefined || startedAt === undefined
			|| end.promptId === undefined || event.prompt_id !== end.promptId
			// A branch is always a new conversation, never one whose owner is remembered.
			|| event.session_id === undefined || state.logicalIds.has(event.session_id)
			|| event.session_id.toLowerCase() === state.providerId?.toLowerCase()) return false;
		const now = nativeMcpClearNow();
		return startedAt >= end.relayAt && startedAt - end.relayAt <= CLAUDE_MCP_MAX_HOOK_AGE_MS
			&& startedAt >= now - CLAUDE_MCP_MAX_HOOK_AGE_MS && startedAt <= now;
	}

	async #followClaudeMcpContinuation(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		scope: OwnedNativeMcpLaneScope,
		state: ClaudeMcpContinuity,
		fromSessionId: string,
		toSessionId: string,
		transcript: NonNullable<ClaudeMcpContinuity["transcript"]>,
		fork: ClaudeMcpFork,
	): Promise<void> {
		// #911 Windows: the exact live predecessor, with no identity loss in between,
		// before the proof is read and again after it answers. A pinned witness stays
		// current only while this exact transcript object is still the bound one, so a
		// re-pin, a rebind, or an invalidation ends the follow.
		const windows = state.windows;
		const identityEpoch = windows?.identityEpoch;
		const current = (): boolean => this.#nativeMcpLaneRunFencesHold(record, run, lane)
			&& lane.scope === scope && !scope.ended && state.providerId === fromSessionId
			&& state.transcript === transcript && state.forks.get(toSessionId) === fork
			&& (windows === undefined || (windows.identityEpoch === identityEpoch
				&& record.nativeConversationLive === true && record.nativeConversationId === fromSessionId));
		try {
			const deadline = performance.now() + CLAUDE_MCP_HANDOFF_MS;
			// #911 Windows: the same handoff window on the lane's own clock, checked before
			// each read and again after it answers; a success arriving late proves nothing.
			const windowsDeadline = nativeMcpClearNow() + CLAUDE_MCP_HANDOFF_MS;
			const inWindow = (): boolean => windows === undefined || nativeMcpClearNow() <= windowsDeadline;
			let retryMs = 25;
			while (current() && performance.now() < deadline && inWindow()) {
				const proved = windows !== undefined
					// #911 Windows: the same exact bounded native read of the one bound transcript,
					// through the pinned witness when the lane has one, else with no expected file
					// identity. Never a numeric identity, and never the successor's own transcript.
					? await this.#readClaudeMcpWindowsWitness(transcript, fromSessionId, toSessionId,
						deadline, scope.controller.signal)
					: await readClaudeConversationContinuation({ transcriptPath: transcript.path, fromSessionId, toSessionId,
						notBeforeMs: transcript.since, ...(transcript.identity === undefined ? {} : { expectIdentity: transcript.identity }) });
				if (proved) {
					if (!current()) return;
					if (windows !== undefined && (performance.now() >= deadline || !inWindow())) return;
					state.promoting = fork;
					try {
						this.#routeNativeHookEvent(record, run, fork.event);
						if (state.providerId === toSessionId && fork.announcement !== undefined && run.claudeInbox !== undefined) {
							this.#acceptClaudeInboxAnnouncement(record, run, run.claudeInbox, fork.announcement);
						}
						if (state.providerId === toSessionId && fork.windowsAnnouncement !== undefined && run.claudeInbox !== undefined) {
							this.#acceptWindowsClaudeDaemonInbox(record, run, run.claudeInbox, fork.windowsAnnouncement, true);
						}
						if (state.providerId === toSessionId) {
							for (const event of fork.held) this.#routeNativeHookEvent(record, run, event);
							if (record.claudeAttachRouting !== undefined) this.#observeNativeClaudeDaemon(record, run, record.claudeAttachRouting);
						}
					} finally {
						state.promoting = undefined;
					}
					return;
				}
				await delay(Math.min(retryMs, Math.max(0, deadline - performance.now())), undefined,
					{ signal: scope.controller.signal, ref: false });
				retryMs = Math.min(retryMs * 2, 250);
			}
		} catch {
			// A cancelled or unreadable witness cannot move authority. It also cannot
			// invalidate the original session or spend its transport registration.
		} finally {
			if (state.forks.get(toSessionId) === fork) state.forks.delete(toSessionId);
		}
	}

	#bindClaudeMcpContinuity(lane: OwnedNativeMcpLane, state: ClaudeMcpContinuity, conversationId: string): void {
		const scope = lane.scope;
		if (scope !== undefined && !scope.ended && state.providerId === conversationId) {
			state.end = undefined;
			return;
		}
		this.#retireClaudeMcpKeys(lane);
		const continued = scope !== undefined && !scope.ended && state.promoting?.event.session_id === conversationId;
		if (continued) {
			state.logicalIds.set(conversationId, scope.conversationId);
		} else {
			this.#endNativeMcpLaneScope(lane, scope);
			lane.scope = { conversationId: state.logicalIds.get(conversationId) ?? conversationId,
				controller: new AbortController(), ended: false, successor: { pending: new Map() } };
		}
		state.providerId = conversationId;
		state.transcript = undefined;
		if (state.windows !== undefined) state.windows.capture = undefined;
		state.forks.clear();
		state.startRelayAt = undefined;
		state.end = undefined;
		lane.everBound = true;
	}

	#publishNativeClaudeRoute(record: ManagedInstance, run: OwnedNativeStatusRun,
		announced?: ReturnType<typeof readClaudeInboxAnnouncement>, windowsInbox?: NativeClaudeAttachWindowsDaemonInbox): void {
		const routing = record.claudeAttachRouting;
		const state = run.mcpLane?.claudeContinuity;
		const current = state?.providerId;
		if (routing === undefined || state === undefined || current === undefined || run.retired
			|| record.nativeStatusRun !== run || !record.nativeConversationLive) return;
		if (announced?.sessionId === current) state.lastAttachInbox = announced;
		if (state.lastAttachInbox?.sessionId !== current) state.lastAttachInbox = undefined;
		const known = state.lastAttachInbox;
		const inbox = known === undefined ? undefined : { socketPath: known.socketPath, hookToken: known.hookToken };
		const owner = run.mcpLane?.scope?.conversationId;
		const publication = windowsInbox?.sessionId === current && routing.windowsManaged === true
			? routing.publish(current, state.transcript?.path, inbox, owner, windowsInbox)
			: routing.publish(current, state.transcript?.path, inbox, owner);
		void publication.then((saved) => {
			if (saved && record.claudeAttachRouting === routing && state.providerId === current && !run.retired
				&& this.#records.get(record.id) === record) {
				record.claudeAttachLaunchId = routing.launchId;
				this.#safeChanged(record.id);
			}
		}, () => undefined);
	}

	async #pinClaudeMcpTranscript(state: ClaudeMcpContinuity, transcript: NonNullable<ClaudeMcpContinuity["transcript"]>): Promise<void> {
		try {
			const stat = await lstatAsync(transcript.path, { bigint: true });
			if (stat.isFile() && state.transcript === transcript && state.forks.size === 0) {
				state.transcript = { ...transcript, identity: { dev: stat.dev, ino: stat.ino } };
			}
		} catch {
			// A fresh Claude conversation can start before its transcript exists.
		}
	}

	/**
	 * #911 Windows: capture the pre-fork witness (the bound transcript's proved
	 * handle identity) under the exact run, scope, live predecessor, and transcript,
	 * re-proved before the proof starts and when it answers. At most
	 * {@linkcode CLAUDE_MCP_WINDOWS_CAPTURE_ATTEMPTS} proofs run per capture, one at a
	 * time: a positively admitted dispatch arriving while one runs coalesces into one
	 * further attempt, which never runs if a fork arrived after it was asked for. A
	 * completion pins only while it is still the current capture and no fork arrived
	 * since it began; an identity loss, a witness change, or a rebind meanwhile leaves
	 * it without effect, even after the identity recovers.
	 */
	async #captureClaudeMcpWindowsWitness(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		state: ClaudeMcpContinuity,
		windows: ClaudeMcpWindowsWitness,
		transcript: NonNullable<ClaudeMcpContinuity["transcript"]>,
	): Promise<void> {
		const providerId = state.providerId;
		const scope = lane.scope;
		if (providerId === undefined || scope === undefined || transcript.windowsIdentity !== undefined) return;
		const current = (): boolean => this.#nativeMcpLaneRunFencesHold(record, run, lane)
			&& lane.scope === scope && !scope.ended && state.end === undefined && state.forks.size === 0
			&& state.transcript === transcript && state.providerId === providerId
			&& record.nativeConversationLive === true && record.nativeConversationId === providerId;
		if (!current()) return;
		const capture = windows.capture ??= { attempts: 0, running: false };
		if (capture.running) {
			capture.againEpoch = windows.forkEpoch;
			return;
		}
		if (capture.attempts >= CLAUDE_MCP_WINDOWS_CAPTURE_ATTEMPTS) return;
		capture.attempts += 1;
		capture.running = true;
		capture.againEpoch = undefined;
		const epoch = windows.forkEpoch;
		noteClaudeWitnessForTests("capture-started");
		try {
			const identity = await (claudeWindowsWitnessIoForTests?.prove ?? proveClaudeTranscriptWindowsIdentity)({
				transcriptPath: transcript.path, fromSessionId: providerId });
			if (identity !== undefined && windows.capture === capture && windows.forkEpoch === epoch && current()) {
				state.transcript = { ...transcript, windowsIdentity: identity };
				windows.capture = undefined;
				noteClaudeWitnessForTests("pinned");
			}
		} catch {
			// Unpinned until a later positively admitted root dispatch captures it again.
		} finally {
			capture.running = false;
			if (windows.capture === capture && capture.againEpoch === windows.forkEpoch) {
				void this.#captureClaudeMcpWindowsWitness(record, run, lane, state, windows, transcript);
			}
		}
	}

	/**
	 * #911 Windows: one continuation read of the ONE transcript this lane bound from
	 * its own authenticated root, raced against the remaining handoff deadline (the
	 * native helper's own timeout is longer) and the scope's cancellation. A late or
	 * cancelled read proves nothing. The query is always built here, from the exact
	 * transcript object the fork was screened against: while that object holds a pinned
	 * pre-fork witness every read (and every retry) presents exactly that witness, and
	 * a lane that never pinned reads the same exact bounded window with no expected
	 * file identity — the read itself opens and verifies the exact file on one handle.
	 * A pinned read is therefore never retried unpinned, and no read ever carries the
	 * POSIX `dev`/`ino` identity a Windows handle cannot map onto.
	 */
	async #readClaudeMcpWindowsWitness(
		transcript: NonNullable<ClaudeMcpContinuity["transcript"]>,
		fromSessionId: string,
		toSessionId: string,
		deadline: number,
		signal: AbortSignal,
	): Promise<boolean> {
		if (signal.aborted) return false;
		const query: Parameters<typeof readClaudeConversationContinuation>[0] = Object.freeze({
			transcriptPath: transcript.path, fromSessionId, toSessionId, notBeforeMs: transcript.since,
			...(transcript.windowsIdentity === undefined
				? {} : { expectWindowsIdentity: transcript.windowsIdentity }),
		});
		const stop = new AbortController();
		const onAbort = (): void => stop.abort();
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			const read = (claudeWindowsWitnessIoForTests?.read ?? readClaudeConversationContinuation)(query);
			return await Promise.race([read, delay(Math.max(0, deadline - performance.now()), false,
				{ signal: stop.signal, ref: false })]);
		} finally {
			signal.removeEventListener("abort", onAbort);
			stop.abort();
		}
	}

	/** #911 Windows: end the pre-fork witness, its capture, and every fork relying on it. */
	#invalidateClaudeMcpWindowsWitness(state: ClaudeMcpContinuity, windows: ClaudeMcpWindowsWitness): void {
		state.transcript = undefined;
		windows.capture = undefined;
		state.forks.clear();
	}

	#retireClaudeMcpKeys(lane: OwnedNativeMcpLane): void {
		const pending = lane.scope?.successor?.pending;
		if (pending === undefined) return;
		for (const id of pending.keys()) this.#spendNativeMcpClearCorrelation(lane, id);
		pending.clear();
	}

	/**
	 * Bind this run's lane to its first accepted conversation proof, once; any later
	 * accepted proof of a DIFFERENT conversation revokes it. The exceptions are the
	 * successor of a proved Claude `/clear` (#682) or `/resume` (#839): accepted
	 * during its exact root `SessionStart` dispatch, on the same live launch and the
	 * same live authenticated relay connection (a `/clear` successor naming a
	 * conversation this lane never served), it opens a fresh scope on the SAME
	 * transport; and (#839) an owned Codex lane's successor root, whose identity
	 * opens a fresh scope only when it names the owned relay's current, strictly
	 * newer selection (see `#beginNativeMcpCodexSuccessor`).
	 * Called only from the fenced identity channel, after acceptance.
	 */
	#noteNativeMcpConversation(record: ManagedInstance, run: OwnedNativeStatusRun, conversationId: string): void {
		const lane = run.mcpLane;
		if (lane === undefined || lane.revoked) {
			return;
		}
		if (lane.claudeContinuity !== undefined) {
			if (lane.claudeContinuity.providerId !== conversationId) record.claudeDaemonForeground = undefined;
			this.#bindClaudeMcpContinuity(lane, lane.claudeContinuity, conversationId);
			return;
		}
		const clear = lane.clear;
		if (clear !== undefined) {
			const served = lane.retiredConversations.has(conversationId);
			if (clear.startSessionId === conversationId && clear.endAccepted
				&& (clear.startSource === "resume" ? served || lane.retiredConversations.size < NATIVE_MCP_CLEAR_MAX_CONVERSATIONS
					: !served && lane.retiredConversations.size < NATIVE_MCP_CLEAR_MAX_CONVERSATIONS)
				&& this.#nativeMcpLaneRunFencesHold(record, run, lane)
				&& this.#nativeMcpLiveConnection(lane) === clear.connection) {
				lane.clear = undefined;
				lane.retiredConversations.add(conversationId);
				lane.scope = {
					conversationId,
					controller: new AbortController(),
					successor: served
						? {
							pending: new Map(),
							// A served conversation's scope always ended before; if its end
							// were somehow unrecorded, the quarantine runs from now.
							quarantineUntil: Math.max(
								nativeMcpClearNow(),
								(lane.conversationEndedAt.get(conversationId) ?? nativeMcpClearNow())
									+ NATIVE_MCP_REVISIT_QUARANTINE_MS,
							),
							...(clear.startRelayAt === undefined ? {} : { revisitStartRelayAt: clear.startRelayAt }),
						}
						: { pending: new Map() },
					connection: clear.connection,
					ended: false,
				};
				return;
			}
			// Any other proof while a clear is pending is an unproved transition.
			this.#revokeNativeMcpLane(lane);
			return;
		}
		const codexSuccessor = lane.codexSuccessor;
		if (codexSuccessor !== undefined) {
			// #839: the successor's own validated identity. It opens the next scope on
			// the SAME transport only when it is exactly the owned relay's current,
			// strictly newer selection, with every run fence holding; anything else is
			// an unproved transition.
			lane.codexSuccessor = undefined;
			const resource = lane.ownedBackend;
			const current = resource === undefined ? undefined : nativeCodexRootSelection(resource);
			const served = lane.retiredConversations.has(conversationId);
			if (lane.scope?.ended === true && current !== undefined && current.threadId === conversationId
				&& current.selection > codexSuccessor.afterSelection
				&& (served || lane.retiredConversations.size < NATIVE_MCP_CLEAR_MAX_CONVERSATIONS)
				&& this.#nativeMcpLaneRunFencesHold(record, run, lane)) {
				lane.scope = {
					conversationId,
					controller: new AbortController(),
					codexSelection: current.selection,
					codexInitialConnection: current.connectionId,
					ended: false,
				};
				lane.retiredConversations.add(conversationId);
				return;
			}
			this.#revokeNativeMcpLane(lane);
			return;
		}
		const scope = lane.scope;
		if (scope === undefined) {
			if (lane.requiresOwnedBackend) {
				// A Codex conversation is carried by this run's owned backend: bind only
				// while that exact backend is ready and running, and pin it.
				const resource = record.nativeCodexBackend;
				if (resource === undefined || !nativeMcpOwnedBackendLive(resource) || nativeMcpCodexRootWithdrawn(resource)) {
					this.#revokeNativeMcpLane(lane);
					return;
				}
				lane.ownedBackend = resource;
			}
			// #839: the launch's expected `--resume` id proves the restore target, not that
			// this start was the launch boundary (a missed first proof and an in-process
			// resume back to it look the same), so a Claude restore's first scope admits
			// calls only through exact per-call correlation, like a successor.
			const correlateFirstResume = run.backend === "claude"
				&& record.nativeResumeConversationId === conversationId;
			// #839: a Codex scope remembers the relay selection it serves, so an
			// in-session successor can later be told apart from a loss.
			const selected = lane.requiresOwnedBackend && lane.ownedBackend !== undefined
				? nativeCodexRootSelection(lane.ownedBackend)
				: undefined;
			lane.scope = {
				conversationId,
				controller: new AbortController(),
				ended: false,
				...(correlateFirstResume ? { successor: { pending: new Map() } } : {}),
				...(selected !== undefined && selected.threadId === conversationId
					? { codexSelection: selected.selection, codexInitialConnection: selected.connectionId }
					: {}),
			};
			lane.everBound = true;
			lane.retiredConversations.add(conversationId);
			return;
		}
		if (scope.conversationId !== conversationId) {
			this.#revokeNativeMcpLane(lane);
		}
	}

	/**
	 * An observed identity loss (#682). It revokes the lane — unless it is the
	 * observer's own withdrawal inside the very `SessionEnd(reason=clear)` dispatch
	 * this lane already accepted as the first half of a proved clear, which is the
	 * positive evidence that half requires — or (#839) a Codex lane whose owned TUI
	 * relay re-armed on an in-session successor root: its current scope ends at once
	 * (aborting its calls) and the transport stays for that successor's own identity.
	 */
	#noteNativeMcpConversationLoss(record: ManagedInstance, run: OwnedNativeStatusRun): void {
		const lane = run.mcpLane;
		if (lane?.claudeContinuity !== undefined) {
			// No current observation is not a session death. Refuse new calls until the
			// observer recovers; the authenticated launch and its managed owner stay alive.
			this.#retireClaudeMcpKeys(lane);
			const windows = lane.claudeContinuity.windows;
			if (windows !== undefined) {
				// #911 Windows: no pending fork or in-flight witness capture survives the
				// loss; their late completions cannot become current after recovery.
				windows.identityEpoch += 1;
				windows.capture = undefined;
				lane.claudeContinuity.forks.clear();
			}
			return;
		}
		const clear = lane?.clear;
		if (clear !== undefined && clear.endDispatch && !clear.endAccepted) {
			clear.endAccepted = true;
			return;
		}
		if (lane !== undefined && this.#beginNativeMcpCodexSuccessor(record, run, lane)) {
			return;
		}
		this.#revokeNativeMcpLane(lane);
	}

	/**
	 * #839: whether this identity loss is a Codex lane's in-session successor — the
	 * lane bound, no Claude transition pending, its current scope open under a known
	 * selection epoch, every run fence holding (the exact pinned owned backend live
	 * and its relay NOT withdrawn), and that relay now naming a strictly newer
	 * selection. If so the current scope ends and the lane waits for the successor.
	 */
	#beginNativeMcpCodexSuccessor(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
	): boolean {
		const scope = lane.scope;
		const resource = lane.ownedBackend;
		if (!lane.requiresOwnedBackend || run.backend !== "codex" || lane.revoked || lane.clear !== undefined
			|| lane.codexSuccessor !== undefined || scope === undefined || scope.ended
			|| scope.codexSelection === undefined || resource === undefined
			|| !this.#nativeMcpLaneRunFencesHold(record, run, lane)) {
			return false;
		}
		const current = nativeCodexRootSelection(resource);
		if (current === undefined || current.selection <= scope.codexSelection) {
			return false;
		}
		this.#endNativeMcpLaneScope(lane, scope);
		lane.codexSuccessor = { afterSelection: scope.codexSelection };
		return true;
	}

	/** The broker's opaque identity of this lane's live authenticated relay connection, if any. */
	#nativeMcpLiveConnection(lane: OwnedNativeMcpLane): object | undefined {
		const read = lane.registration?.liveConnection;
		if (typeof read !== "function") {
			return undefined;
		}
		try {
			const connection = read();
			return typeof connection === "object" && connection !== null ? connection : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * #839: the exact-initial-resume binder used by restore and fresh named startup
	 * reaches a selection above 0 only after this TUI's exact resume of the expected
	 * thread. The current relay selection corroborates the observer's independently
	 * validated successor before any initial conversation has been accepted.
	 */
	#nativeCodexExactResumeSuccessorIdentity(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		conversationId: string,
	): boolean {
		const resource = record.nativeCodexBackend;
		if (run.backend !== "codex" || record.backend !== "codex" || resource === undefined
			|| !nativeMcpOwnedBackendLive(resource) || nativeMcpCodexRootWithdrawn(resource)) {
			return false;
		}
		const current = nativeCodexRootSelection(resource);
		return current !== undefined && current.selection > 0 && current.threadId === conversationId;
	}

	/**
	 * #839: whether this Codex lane is positively between scopes for an in-session
	 * successor root: its previous scope ended for that successor and every run fence
	 * still holds. Discovery there is metadata only; calls stay refused until the
	 * successor's own scope opens.
	 */
	#nativeMcpCodexSuccessorPending(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
	): boolean {
		return lane.codexSuccessor !== undefined && lane.scope?.ended === true
			&& this.#nativeMcpLaneRunFencesHold(record, run, lane);
	}

	/**
	 * Every run fence of one lane, right now, without any conversation: the same
	 * current record, run, and lane; an activated capture whose live PTY handle,
	 * process incarnation, and observer generation are still the row's; an admissible
	 * (alive, unstopped, undisposed) row of the run's backend in the lane's canonical
	 * workspace; and, for Codex, the exact pinned owned backend still live.
	 */
	#nativeMcpLaneRunFencesHold(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
	): boolean {
		if (lane.revoked || run.mcpLane !== lane || run.retired || !run.activated
			|| record.nativeStatusRun !== run || this.#records.get(record.id) !== record) {
			return false;
		}
		const pty = run.capturePty;
		if (run.capture === undefined || pty === undefined
			|| record.nativeCliIncarnation !== run.captureIncarnation
			|| record.nativeStatusObserverGeneration !== run.captureGeneration
			|| !this.#nativeCliInputAdmissible(record, pty)) {
			return false;
		}
		if (record.backend !== run.backend || record.workspace !== lane.workspace) {
			return false;
		}
		if (lane.requiresOwnedBackend) {
			const resource = lane.ownedBackend;
			if (resource === undefined || record.nativeCodexBackend !== resource
				|| !nativeMcpOwnedBackendLive(resource) || nativeMcpCodexRootWithdrawn(resource)) {
				return false;
			}
		}
		return true;
	}

	/**
	 * The lane's current conversation scope, when — and only when — every run fence
	 * holds right now, no clear transition is pending, the scope's conversation is
	 * still the row's proved, live one, and (for a post-clear successor) the exact
	 * relay connection that spanned the clear is still the live one.
	 */
	#nativeMcpLaneCurrentScope(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
	): OwnedNativeMcpLaneScope | undefined {
		if (!this.#nativeMcpLaneRunFencesHold(record, run, lane)) {
			return undefined;
		}
		const scope = lane.scope;
		const continuity = lane.claudeContinuity;
		if (lane.clear !== undefined || scope === undefined || scope.ended
			|| continuity?.end !== undefined || record.nativeConversationLive !== true
			|| record.nativeConversationId !== (continuity?.providerId ?? scope.conversationId)) {
			return undefined;
		}
		if (scope.connection !== undefined && this.#nativeMcpLiveConnection(lane) !== scope.connection) {
			return undefined;
		}
		if (lane.codexContinuity === true && lane.ownedBackend !== undefined) {
			const current = nativeCodexRootSelection(lane.ownedBackend);
			if (current?.connectionId === undefined || current.threadId !== scope.conversationId
				|| current.selection !== scope.codexSelection) return undefined;
		}
		return scope;
	}

	/**
	 * The owner's fixed discovery catalog, as fresh copies, for a `tools/list` that
	 * arrives while this exact lane is still current but has not bound a conversation,
	 * or (#839) is positively between scopes for a Codex in-session successor root (a
	 * native Codex CLI starts one MCP server per thread, which may list only once);
	 * otherwise `undefined`, which leaves the request on the proved path unchanged (so
	 * a bound lane lists through the delegate, and a revoked, replaced, or retired lane
	 * is refused there). It reads no settings, reaches no delegate or owner code, and
	 * grants nothing: calls never come here.
	 */
	#nativeMcpPreProofCatalog(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		signal: AbortSignal | undefined,
	): NativeMcpToolDescriptor[] | undefined {
		const catalog = this.#nativeMcpPreProofTools;
		const reconnecting = lane.codexContinuity === true && nativeMcpCodexRootReconnecting(lane.ownedBackend)
			&& this.#nativeMcpLaneRunFencesHold(record, run, lane);
		if (catalog === undefined || signal?.aborted === true
			|| (lane.everBound && lane.claudeContinuity === undefined && !reconnecting && !this.#nativeMcpCodexSuccessorPending(record, run, lane))
			|| lane.revoked || run.mcpLane !== lane || run.retired || record.nativeStatusRun !== run
			|| this.#disposed || this.#stopping || this.#records.get(record.id) !== record
			|| record.stopAdmissionClosed || record.ptyExited
			|| record.backend !== run.backend || record.workspace !== lane.workspace) {
			return undefined;
		}
		return this.#nativeMcpDiscoveryCopy(catalog, record, run, lane);
	}

	/**
	 * Fresh copies of one metadata-only discovery answer (#682): the fixed baseline
	 * catalog, then — only while {@link #nativeMcpDeliveryReceiptHeld} holds for this
	 * exact run and lane — the fixed delivery catalog. Neither copy grants anything.
	 */
	#nativeMcpDiscoveryCopy(
		catalog: readonly NativeMcpToolDescriptor[],
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
	): NativeMcpToolDescriptor[] {
		const delivery = this.#nativeMcpDeliveryTools;
		const tools = delivery !== undefined && this.#nativeMcpDeliveryReceiptHeld(record, run, lane)
			? [...catalog, ...delivery]
			: catalog;
		return structuredClone(tools) as NativeMcpToolDescriptor[];
	}

	/**
	 * Whether this exact run still holds the verified delivery receipt its own launch
	 * kept beside this exact kept lane (#682): for Claude, its unrevoked inbox slot's
	 * verified supported version (recorded only after the MCP outcome kept the lane);
	 * for Codex, the owned callback receipt recorded only beside a kept owned lane and
	 * an owned plan, or (candidate seam only) a current backend handshake proof for the
	 * lane's exact bound conversation or, before that lane ever bound, for the row's
	 * exact current owned relay generation ({@link #codexDiscoveryVersion}).
	 * Synchronous, in-memory, and authority-free: it gates discovery metadata only,
	 * never a call or a sender.
	 */
	#nativeMcpDeliveryReceiptHeld(record: ManagedInstance, run: OwnedNativeStatusRun, lane: OwnedNativeMcpLane): boolean {
		if (lane.revoked || run.mcpLane !== lane || run.retired) {
			return false;
		}
		if (run.backend === "claude") {
			const inbox = run.claudeInbox;
			return !lane.requiresOwnedBackend && inbox !== undefined && !inbox.revoked && inbox.version !== undefined;
		}
		return run.backend === "codex" && this.#nativeCodexCallback && lane.requiresOwnedBackend
			&& (this.#codexCallbackVersions.get(run) !== undefined || this.#codexHandshakeVersion(run, lane) !== undefined
				|| this.#codexDiscoveryVersion(record, run, lane) !== undefined);
	}

	/**
	 * #682 (Codex callback, candidate seam): the supported version the row's exact
	 * current owned backend reported to the genuine TUI's own `initialize` on its
	 * CURRENT relay generation, before this lane ever bound a conversation or (#839)
	 * while it is positively between scopes for a Codex in-session successor root;
	 * otherwise `undefined`. It is the handshake counterpart of the Linux launch receipt for
	 * the early (pre-bind) catalog only: a Codex client may list once at startup,
	 * before any root exists. It names no thread, so it proves no conversation:
	 * {@link #nativeMcpDeliveryReceiptHeld} is its only reader, and every call,
	 * sender, and delivery keeps requiring {@link #codexHandshakeVersion} bound to the
	 * lane's current scope. The proof's generation must be the generation the same
	 * lease's published root facts name right now, and that source must be neither
	 * empty nor withdrawn. Synchronous, in-memory, and authority-free.
	 */
	#codexDiscoveryVersion(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
	): { readonly version: string; readonly runId: string } | undefined {
		if (!this.#nativeCodexCallbackHandshakeVersion || !this.#codexCallbackHandshakeRuns.has(run)
			|| lane.revoked || run.mcpLane !== lane || run.retired || !lane.requiresOwnedBackend
			|| (lane.everBound || lane.scope !== undefined
				? !this.#nativeMcpCodexSuccessorPending(record, run, lane)
				: false)
			|| lane.clear !== undefined
			|| record.nativeStatusRun !== run || record.backend !== "codex" || this.#records.get(record.id) !== record) {
			return undefined;
		}
		const resource = record.nativeCodexBackend;
		if (resource === undefined || !nativeMcpOwnedBackendLive(resource)) return undefined;
		const reader = this.#codexCallbackFacts.get(resource);
		const source = resource.observationSource?.tuiRootFacts;
		if (reader === undefined || typeof reader.discoveryBackendVersion !== "function" || source === undefined) {
			return undefined;
		}
		let proof: unknown;
		let snapshot: unknown;
		try {
			proof = reader.discoveryBackendVersion();
			snapshot = source.current();
		} catch {
			return undefined;
		}
		if (snapshot === null || typeof snapshot !== "object") return undefined;
		const { phase, connectionId } = snapshot as { phase?: unknown; connectionId?: unknown };
		if ((phase !== "connected" && phase !== "candidate" && phase !== "bound")
			|| typeof connectionId !== "string" || connectionId.length === 0) {
			return undefined;
		}
		return readCodexBackendDiscoveryVersion(proof, { runId: connectionId });
	}

	/**
	 * A bound lane's proved `tools/list`: the owner's own answer through the
	 * delegate, exactly as without this method, except in an owned Codex row's
	 * candidate-thread startup window (#682), on the handshake seam or on the
	 * retained Linux probe receipt path (Watch parity). A genuine Codex TUI may list
	 * ONCE, right after its first `thread/start` made the lane bind candidate
	 * thread A but before A's first successful `turn/start` binds the root. The
	 * owner then omits Watch only because no sender can exist yet, so the client
	 * would cache a catalog without it. There, and only while
	 * {@link #codexCandidateDiscovery} holds both before the dispatch and again
	 * synchronously after the owner answered (the same scope, lease, relay
	 * generation, candidate thread, evidence path, and supported version), the fixed Watch
	 * descriptor of `deliveryTools` is appended to that answer — and only to an
	 * answer that is a successful array, still names every entry of the fixed
	 * baseline catalog (the owner's base pool, fixed at its preparation, resolved
	 * and its managed actions exposed when it answered), does not already name a
	 * delivery tool, and still fits one response; and only when, asked fresh at
	 * that decision with the same proved context, the delegate affirms that the
	 * exact owner that answered still has Watch configured and lacks nothing for
	 * it but a delivery sender ({@linkcode NativeMcpLaneDelegate.discoveryAwaitsDeliverySender}).
	 * A delegate without that predicate never gets Watch appended.
	 *
	 * Metadata only. It grants nothing: every `tools/call` (Watch included) is
	 * dispatched and authorized by the owner exactly as before, so a Watch call
	 * before the root binds is refused by the owner's live call policy, and one
	 * after the root bound needs the root-bound sender as always.
	 */
	#nativeMcpScopedDiscovery(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		signal: AbortSignal | undefined,
		delegate: NativeMcpLaneDelegate,
	): Promise<readonly NativeMcpToolDescriptor[]> {
		// Read in the same synchronous turn in which the dispatch reads its scope.
		const before = this.#codexCandidateDiscovery(record, run, lane);
		let proved: NativeMcpLaneContext | undefined;
		const listed = this.#dispatchNativeMcpLane(record, run, lane, signal, (context) => {
			proved = context;
			return delegate.listTools(context);
		});
		if (before === undefined) return listed;
		return listed.then((tools) => {
			const delivery = this.#nativeMcpDeliveryTools;
			const baseline = this.#nativeMcpPreProofTools;
			if (delivery === undefined || baseline === undefined || signal?.aborted === true || !Array.isArray(tools)) {
				return tools;
			}
			// Re-proved after the owner's await: every fact must be the one captured.
			const after = this.#codexCandidateDiscovery(record, run, lane);
			if (after === undefined || after.scope !== before.scope || after.resource !== before.resource
				|| after.runId !== before.runId || after.threadId !== before.threadId || after.version !== before.version
				|| after.path !== before.path) {
				return tools;
			}
			let names: Set<unknown>;
			try {
				names = new Set((tools as readonly unknown[]).map((tool) =>
					typeof tool === "object" && tool !== null ? (tool as { name?: unknown }).name : undefined));
			} catch {
				return tools;
			}
			if (names.size === 0 || !baseline.every((tool) => names.has(tool.name))
				|| delivery.some((tool) => names.has(tool.name))) {
				return tools;
			}
			const extended = [...tools, ...structuredClone(delivery) as NativeMcpToolDescriptor[]];
			if (!nativeMcpCatalogFitsTransport(extended)) return tools;
			// Last, and fresh: the exact owner that answered must still have Watch
			// configured and lack nothing for it but the sender. Its answer above is
			// only a snapshot of its policy.
			let awaitsSender = false;
			try {
				awaitsSender = proved !== undefined && typeof delegate.discoveryAwaitsDeliverySender === "function"
					&& delegate.discoveryAwaitsDeliverySender(proved) === true;
			} catch {
				awaitsSender = false;
			}
			return awaitsSender ? extended : tools;
		});
	}

	/**
	 * #682 (Codex callback, candidate window): the facts that let a bound lane's
	 * proved discovery list Watch before its root binds
	 * ({@link #nativeMcpScopedDiscovery}), or `undefined`. All of these must hold
	 * right now: the host opted into the Codex callback and configured the fixed
	 * delivery catalog; this run holds exactly one version evidence path, either
	 * its own retained verified supported probe receipt (the Linux probe path,
	 * kept for this exact run by {@link #applyCodexCallbackOutcome}; no handshake
	 * proof is read) or, with no receipt, admission to the opted-in handshake
	 * seam; the lane's current scope (every run fence: record, run, lane, live PTY
	 * incarnation, workspace, the pinned live owned lease, not withdrawn) is its
	 * first, non-successor conversation; there is no root-bound handshake proof
	 * and no root-bound callback facts (so no sender can exist); and the lease's
	 * published root facts are in the `candidate` phase naming exactly the
	 * scope's conversation as `candidateThreadId` on a non-empty relay
	 * generation. On the handshake seam the same lease's root-free handshake
	 * proof must also name that generation with a supported version.
	 * Synchronous, in-memory, and authority-free: no call, sender, or delivery ever
	 * reads it.
	 */
	#codexCandidateDiscovery(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
	): {
		readonly scope: OwnedNativeMcpLaneScope;
		readonly resource: OwnedNativeCodexBackendResource;
		readonly runId: string;
		readonly threadId: string;
		readonly version: string;
		readonly path: "probe" | "handshake";
	} | undefined {
		if (!this.#nativeCodexCallback || this.#nativeMcpDeliveryTools === undefined || this.#disposed || this.#stopping
			|| run.backend !== "codex" || !lane.requiresOwnedBackend) {
			return undefined;
		}
		// Exactly one evidence path: the retained probe receipt (re-checked as
		// supported), or, only without one, the opted-in handshake seam.
		const receipt = this.#codexCallbackVersions.get(run);
		const path = receipt !== undefined
			? (isCodexCallbackSupportedCliVersion(receipt) ? "probe" as const : undefined)
			: (this.#nativeCodexCallbackHandshakeVersion && this.#codexCallbackHandshakeRuns.has(run)
				? "handshake" as const
				: undefined);
		if (receipt !== undefined && this.#codexCallbackHandshakeRuns.has(run)) return undefined;
		if (path === undefined) return undefined;
		const scope = this.#nativeMcpLaneCurrentScope(record, run, lane);
		const resource = lane.ownedBackend;
		if (scope === undefined || scope.successor !== undefined || scope.connection !== undefined
			|| resource === undefined || record.nativeCodexBackend !== resource
			|| this.#codexHandshakeVersion(run, lane) !== undefined) {
			return undefined;
		}
		const reader = this.#codexCallbackFacts.get(resource);
		const source = resource.observationSource?.tuiRootFacts;
		if (reader === undefined || source === undefined
			|| (path === "handshake" && typeof reader.discoveryBackendVersion !== "function")) {
			return undefined;
		}
		// The published phase first: outside the candidate window the root-free proof
		// is never even read.
		let snapshot: unknown;
		let facts: unknown;
		try {
			snapshot = source.current();
			facts = reader.callbackFacts();
		} catch {
			return undefined;
		}
		if (snapshot === null || typeof snapshot !== "object") return undefined;
		const { phase, connectionId, candidateThreadId } = snapshot as {
			phase?: unknown; connectionId?: unknown; candidateThreadId?: unknown;
		};
		// A root-bound generation is the sender's path, never this one.
		if (phase !== "candidate" || typeof connectionId !== "string" || connectionId.length === 0
			|| candidateThreadId !== scope.conversationId || facts !== null) {
			return undefined;
		}
		if (path === "probe") {
			// The probe receipt names no generation: the published one is pinned here
			// and re-proved after the owner answered.
			return Object.freeze({
				scope, resource, runId: connectionId, threadId: scope.conversationId, version: receipt as string, path,
			});
		}
		let proof: unknown;
		try {
			proof = reader.discoveryBackendVersion?.();
		} catch {
			return undefined;
		}
		const proved = readCodexBackendDiscoveryVersion(proof, { runId: connectionId });
		if (proved === undefined) return undefined;
		return Object.freeze({
			scope, resource, runId: proved.runId, threadId: scope.conversationId, version: proved.version, path,
		});
	}

	/**
	 * #682 (Codex callback, candidate seam): the supported version the exact owned
	 * backend of this lane reported to the genuine TUI's own `initialize`, bound to
	 * the lane's CURRENT conversation scope and (when given) one exact relay
	 * generation; otherwise `undefined`. Only for a run admitted to the seam, and
	 * synchronous, in-memory, and authority-free: it reads the lease's own callback
	 * facts reader and never opens a connection or runs a process.
	 */
	#codexHandshakeVersion(
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		expectedRunId?: string,
	): { readonly version: string; readonly runId: string } | undefined {
		if (!this.#nativeCodexCallbackHandshakeVersion || !this.#codexCallbackHandshakeRuns.has(run)
			|| lane.revoked || run.mcpLane !== lane || run.retired || !lane.requiresOwnedBackend) {
			return undefined;
		}
		const resource = lane.ownedBackend;
		const scope = lane.scope;
		if (resource === undefined || scope === undefined || scope.ended || lane.clear !== undefined) {
			return undefined;
		}
		const reader = this.#codexCallbackFacts.get(resource);
		if (reader === undefined || typeof reader.callbackBackendVersion !== "function") return undefined;
		let proof: unknown;
		let facts: unknown;
		try {
			proof = reader.callbackBackendVersion();
			facts = reader.callbackFacts();
		} catch {
			return undefined;
		}
		const proved = readCodexBackendHandshakeVersion(proof, {
			threadId: scope.conversationId,
			...(expectedRunId === undefined ? {} : { runId: expectedRunId }),
		});
		// The proof's generation must still be the facts' current generation.
		if (proved === undefined || facts === null || typeof facts !== "object"
			|| (facts as { runId?: unknown }).runId !== proved.runId
			|| (facts as { threadId?: unknown }).threadId !== scope.conversationId) {
			return undefined;
		}
		return proved;
	}

	/**
	 * Discovery in a post-clear successor scope (#682) is METADATA ONLY: an uncorrelated
	 * `tools/list` (which may be a request buffered from before the clear) never reaches
	 * the delegate, so it can never acquire or prepare the successor's owner. It answers
	 * fresh copies of the fixed catalog when the host configured one, and is refused
	 * otherwise. `undefined` means this is not a current successor scope, leaving the
	 * request on the ordinary path.
	 */
	#nativeMcpSuccessorDiscovery(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		signal: AbortSignal | undefined,
	): Promise<NativeMcpToolDescriptor[]> | undefined {
		const scope = this.#nativeMcpLaneCurrentScope(record, run, lane);
		if (scope?.successor === undefined) {
			return undefined;
		}
		const catalog = this.#nativeMcpPreProofTools;
		if (catalog === undefined || signal?.aborted === true) {
			return Promise.reject(new Error("session-host: the native MCP lane serves post-clear discovery as metadata only"));
		}
		return Promise.resolve(this.#nativeMcpDiscoveryCopy(catalog, record, run, lane));
	}

	/**
	 * One lane call: refused before the delegate is reached unless every fence holds,
	 * handed a frozen host-proved context, and its result discarded (as a rejection,
	 * which the broker answers with a fixed error) if any fence fell while it ran.
	 *
	 * In a post-clear successor scope (#682) a `tools/call` must additionally consume
	 * one exact, unexpired correlation recorded from that conversation's own
	 * authenticated root `PreToolUse` — one the observer positively accepted — for this
	 * server and this tool name. The MCP tool-use id is only the key that selects it; a
	 * missing, unknown, mismatched, stale, superseded, or already used key is refused
	 * before the delegate.
	 */
	async #dispatchNativeMcpLane<T>(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		signal: AbortSignal | undefined,
		invoke: (context: NativeMcpLaneContext) => Promise<T>,
		call?: { readonly name: unknown; readonly toolUseId: unknown; readonly threadId?: unknown },
		restoreAttachedClaude = false,
	): Promise<T> {
		const state = lane.claudeContinuity;
		if (state !== undefined && isValidNativeMcpToolUseId(call?.toolUseId)) {
			const fork = [...state.forks.values()].find((candidate) => candidate.held.some((edge) =>
				edge.hook_event_name === "PreToolUse" && edge.tool_use_id === call.toolUseId));
			if (fork?.checked !== undefined && signal?.aborted !== true) {
				let cancel: (() => void) | undefined;
				const cancelled = new Promise<void>((resolve) => {
					cancel = resolve;
					signal?.addEventListener("abort", cancel, { once: true });
				});
				try { await Promise.race([fork.checked, cancelled]); }
				finally { if (cancel !== undefined) signal?.removeEventListener("abort", cancel); }
			}
		}
		const scope = this.#nativeMcpLaneCurrentScope(record, run, lane);
		if (state !== undefined && signal?.aborted === true) throw new Error("session-host: the native MCP lane request was cancelled");
		// Every tool-use key a Claude call presents before any successor scope (before
		// the first proof, in the first conversation, or in the gap of any pending
		// clear) is reserved as a VETO for
		// the lane's whole lifetime (#682): it never gates an ordinary pre-clear call,
		// never creates a correlation, and can never later admit a successor call.
		// That includes a call refused before the first conversation was even proved.
		const observedKey = call?.toolUseId;
		// #1020: a first-scope peer-tool call keeps its key until the first-scope
		// correlation consumes it (which spends it whatever the verdict is);
		// spending it HERE first would veto the very call its accepted root edge
		// armed. Every other Claude call's key keeps the existing lane-lifetime
		// reservation, and a refused peer call's key is spent by that consumption.
		const firstScopePeerCall = run.backend === "claude" && lane.scope !== undefined
			&& lane.scope.successor === undefined && lane.clear === undefined
			&& call !== undefined && typeof call.name === "string"
			&& SESSION_PEER_MCP_TOOL_NAMES.has(call.name);
		if (run.backend === "claude" && !lane.revoked && isValidNativeMcpToolUseId(observedKey)
			&& !firstScopePeerCall
			&& (lane.scope?.successor === undefined || lane.clear !== undefined)) {
			this.#spendNativeMcpClearCorrelation(lane, observedKey, lane.clear !== undefined);
		}
		if (scope === undefined) {
			throw new Error("session-host: the native MCP lane has no current proved conversation");
		}
		if (restoreAttachedClaude && (record.claudeAttachRouting?.attached !== true || run.backend !== "claude"
			|| !record.claudeAttachMcpProved || this.#nativeMcpLiveConnection(lane) === undefined || call !== undefined)) {
			throw new Error("session-host: no verified Claude attachment to recover");
		}
		if (scope.successor !== undefined
			&& !restoreAttachedClaude
			&& (call === undefined || !this.#consumeNativeMcpClearCorrelation(lane, scope.successor, call))) {
			// A successor never reaches the delegate without its exact correlation; its
			// discovery is served metadata-only before this point.
			throw new Error("session-host: the native MCP lane refused a call without its exact post-clear correlation");
		}
		if (run.backend === "codex" && call !== undefined
			&& (!isValidNativeMcpThreadId(call.threadId) || call.threadId !== scope.conversationId)) {
			// #839: the native Codex CLI runs one MCP server per loaded thread and names
			// the thread on every call. Only the bound root thread's calls are served; a
			// previous root, a child agent, or a call naming no thread never is.
			throw new Error("session-host: the native MCP lane refused a Codex call that does not name its bound root thread");
		}
		// #1020: the root proof THIS call carries. A Codex call reaching here has
		// already named its bound root thread (above). A Claude `tools/list` (no
		// call) carries none — metadata only. In a successor scope reaching here
		// means the consumption above already admitted the call; in a first
		// (pre-clear) scope the two peer tools must consume a correlation of this
		// conversation's own accepted root `PreToolUse` HERE, and a call that
		// fails it is refused before the delegate. Every other first-scope tool
		// keeps its unchanged path and simply gets no peer capability.
		let rootProved = false;
		if (call !== undefined) {
			if (run.backend === "codex" || scope.successor !== undefined) {
				rootProved = true;
			} else if (typeof call.name === "string" && SESSION_PEER_MCP_TOOL_NAMES.has(call.name)) {
				rootProved = this.#consumeNativeMcpFirstScopeCorrelation(lane, scope, call);
				if (!rootProved) {
					throw new Error("session-host: the native MCP lane refused a peer call without its exact root PreToolUse correlation");
				}
			}
		}
		const conversationId = scope.conversationId;
		// #1020: a correlated Claude PEER call is pinned to the provider root it
		// was authorized under: a verified continuation fork keeps this scope and
		// the logical owner while the provider id moves, and an in-flight peer
		// call must not outlive that move. Ordinary managed calls keep their
		// unchanged logical-owner continuity.
		const claudePeerProviderId = run.backend === "claude" && typeof call?.name === "string"
			&& SESSION_PEER_MCP_TOOL_NAMES.has(call.name)
			? (lane.claudeContinuity?.providerId ?? conversationId) : undefined;
		const claudePeerTranscript = scope.claudePeerTranscript;
		const codexResource = lane.codexContinuity === true ? lane.ownedBackend : undefined;
		const codexConnection = codexResource === undefined ? undefined : nativeCodexRootSelection(codexResource)?.connectionId;
		// The request, the lane's transport, and this exact conversation scope: any of
		// them ending ends the call.
		const combined = AbortSignal.any(signal instanceof AbortSignal
			? [signal, lane.controller.signal, scope.controller.signal]
			: [lane.controller.signal, scope.controller.signal]);
		const isCurrent = (): boolean =>
			!combined.aborted && this.#nativeMcpOwnerScopeCurrent(record, run, lane, scope)
			&& (claudePeerProviderId === undefined || (
				scope.claudePeerTranscript === claudePeerTranscript
				&& (lane.claudeContinuity?.providerId ?? conversationId) === claudePeerProviderId
				&& (lane.claudeContinuity?.forks.size ?? 0) === 0
				&& this.#nativeMcpLaneCurrentScope(record, run, lane) === scope))
			&& (codexResource === undefined || (codexConnection !== undefined
				&& nativeCodexRootSelection(codexResource)?.connectionId === codexConnection));
		const runScope = this.#nativeMcpLaneRunScope(record, run, lane, scope);
		const context: NativeMcpLaneContext = Object.freeze({
			rowId: record.id,
			backend: run.backend,
			workspace: lane.workspace,
			conversationId,
			signal: combined,
			isCurrent,
			run: runScope,
		});
		const binding: NativeMcpLaneCallBinding = {
			record, run, lane, scope, conversationId, runScope, signal: combined, isCurrent, active: true, rootProved,
		};
		this.#nativeMcpLaneCalls.set(context, binding);
		let result: T;
		try {
			result = await invoke(context);
		} finally {
			binding.active = false;
			this.#nativeMcpLaneCalls.delete(context);
		}
		if (!isCurrent()) {
			throw new Error("session-host: the native MCP lane was revoked before its result was returned");
		}
		return result;
	}

	/**
	 * #682: one row's displayed task count — its native harness count combined with
	 * the managed census contribution of exactly the row's CURRENT lane run (the run
	 * object, never the row id or slot string). Only the activity-intent display
	 * value is combined; the conservative ownership pair, shells, and the stop gate
	 * never read this. A row without a lane run, a lane owner without a projection,
	 * and a run contributing `none` stay exactly native. A tasks category the row's
	 * observer declared unsupported keeps its not-applicable reading unchanged. An
	 * unknown on either side is unknown, never zero; a sum outside the count domain
	 * is unknown too.
	 */
	#projectedActiveTasks(record: ManagedInstance): number | null {
		const native = record.activeTasks;
		const activity = this.#nativeMcpLaneActivity;
		const scope = record.nativeStatusRun?.mcpLane?.scope?.runScope;
		if (activity === undefined || scope === undefined || !isNativeCliBackend(record.backend)) return native;
		const contribution = readNativeMcpLaneContribution(activity, scope);
		if (contribution.status === "none") return native;
		if (isNativeCategoryUnsupported(record.nativeStatusSupport, "tasks")) return native;
		if (contribution.status !== "known" || native === null) return null;
		const combined = native + contribution.count;
		return Number.isSafeInteger(combined) ? combined : null;
	}

	/**
	 * #1217: whether this run currently holds live provider proof of `sessionId` in
	 * the workspace its review lane was armed for (see `NativeReviewLaneOwner.create`).
	 *
	 * Both observers accept an identity only after matching the provider's own
	 * workspace: Claude from its authenticated root `SessionStart`, Codex from its own
	 * root read. An attached Claude job's first identity comes from its saved route
	 * instead, so it also needs the daemon's confirmation. Codex keeps its accepted id
	 * across a dropped connection, so its relay's current root and its observer's
	 * current workspace proof must both still name it.
	 */
	#nativeReviewConversationVerified(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		workspace: string,
		sessionId: string,
	): boolean {
		try {
			const pty = run.capturePty;
			if (run.retired || !run.activated || record.nativeStatusRun !== run || record.backend !== run.backend
				|| run.reviewLane === undefined || run.reviewLane.retired
				|| run.capture === undefined || pty === undefined
				|| record.nativeCliIncarnation !== run.captureIncarnation
				|| record.nativeStatusObserverGeneration !== run.captureGeneration
				|| !this.#nativeCliInputAdmissible(record, pty)
				|| record.workspace !== workspace) return false;
			if (!isNativeConversationId(sessionId) || record.nativeConversationId !== sessionId
				|| record.nativeConversationLive !== true || !this.hasProvedNativeConversation(record.id)) return false;
			if (run.backend === "claude") return run.endedClaudeConversationId !== sessionId;
			const resource = record.nativeCodexBackend;
			if (resource === undefined || !nativeMcpOwnedBackendLive(resource)) return false;
			const root = nativeCodexRootSelection(resource);
			return root?.connectionId !== undefined && root.threadId === sessionId
				&& this.#codexRecoveredWorkspaceProved(run, resource, sessionId, root.connectionId, root.selection, false);
		} catch {
			return false;
		}
	}

	/**
	 * #824: the review lane's FRESH managed task census for exactly this run's lane
	 * scope bound to `sessionId` (see `NativeReviewLaneOwner.create`). Only the run's
	 * CURRENT lane scope is consulted, and only when it serves that conversation
	 * (Claude: its owner scope id or current provider id): a predecessor scope,
	 * another conversation, and every other row hold no work of this conversation.
	 * After the asynchronous census read, the same record, run, lane, scope, run
	 * object, and conversation are re-proved; any change is unknown. Never rejects.
	 */
	async #nativeReviewManagedTaskCensus(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		sessionId: unknown,
	): Promise<number | null> {
		try {
			const owned = (): boolean => !this.#disposed && !run.retired && record.nativeStatusRun === run
				&& this.#records.get(record.id) === record;
			if (typeof sessionId !== "string" || sessionId.length === 0 || !owned()) return null;
			// No managed lane on this host, or none armed on this run: no Start/Add can
			// have reached this run at all.
			if (this.#nativeMcpLane === undefined) return 0;
			const lane = run.mcpLane;
			if (lane === undefined) return 0;
			const scope = lane.scope;
			const serves = (): boolean => scope !== undefined && (scope.conversationId === sessionId
				|| (lane.claudeContinuity?.providerId !== undefined && lane.claudeContinuity.providerId === sessionId));
			// A lane with no scope, or one bound to another conversation, holds no work
			// of this conversation on this run.
			if (scope === undefined || !serves()) return 0;
			const runScope = scope.runScope;
			// Bound but never proved a call: no hold, so no managed work.
			if (runScope === undefined) return 0;
			const activity = this.#nativeMcpLaneActivity;
			if (activity === undefined) return null;
			const contribution = await readNativeMcpLaneFreshContribution(activity, runScope);
			if (!owned() || run.mcpLane !== lane || lane.scope !== scope || scope.runScope !== runScope || !serves()) {
				return null;
			}
			if (contribution.status === "none") return 0;
			return contribution.status === "known" ? contribution.count : null;
		} catch {
			return null;
		}
	}

	/**
	 * The version beside {@linkcode #nativeReviewManagedTaskCensus}. A run with no
	 * lane, no proved call, or no work so far is always `"0"`, so binding a lane is
	 * not a change; only managed work appearing on it is.
	 */
	#nativeReviewManagedTaskRevision(run: OwnedNativeStatusRun, sessionId: string): string {
		const lane = run.mcpLane;
		const runScope = lane?.scope?.runScope;
		if (lane === undefined || runScope === undefined
			|| (lane.scope?.conversationId !== sessionId && lane.claudeContinuity?.providerId !== sessionId)) return "0";
		const starts = this.#nativeMcpLaneStarts.get(runScope);
		const version = starts === undefined || starts.count === 0 ? "0" : `${starts.sequence}:${starts.count}`;
		const outcomes = ManagedReviewContinuations.forRun(runScope)?.revision;
		return outcomes ? `${version}:${outcomes}` : version;
	}

	#reviewContinuations(run: OwnedNativeStatusRun, sessionId: string): ManagedReviewContinuations | undefined {
		const lane = run.mcpLane;
		const scope = lane?.scope;
		if (!scope?.runScope || scope.runScope.signal.aborted || (scope.conversationId !== sessionId
			&& lane?.claudeContinuity?.providerId !== sessionId)) return undefined;
		return ManagedReviewContinuations.forRun(scope.runScope);
	}

	/** Advance one lane run's version when its published managed work rose, or stopped being known. */
	#noteNativeMcpLaneStarts(run: NativeMcpLaneRunScope): void {
		const activity = this.#nativeMcpLaneActivity;
		if (activity === undefined) return;
		let starts = this.#nativeMcpLaneStarts.get(run);
		if (starts === undefined) {
			starts = { sequence: ++this.#nativeMcpLaneStartsSequence, count: 0, active: 0 };
			this.#nativeMcpLaneStarts.set(run, starts);
		}
		const contribution = readNativeMcpLaneContribution(activity, run);
		const active = contribution.status === "unknown" ? null : contribution.status === "known" ? contribution.count : 0;
		if (active === null ? starts.active !== null : active > (starts.active ?? 0)) starts.count += 1;
		starts.active = active;
	}

	/** #682: redraw the one row whose current lane run is `run`; nothing else changes. */
	#nativeMcpLaneActivityChanged(run: NativeMcpLaneRunScope): void {
		if (this.#disposed) return;
		this.#noteNativeMcpLaneStarts(run);
		for (const record of this.#records.values()) {
			if (record.nativeStatusRun?.mcpLane?.scope?.runScope === run) {
				this.#logStatus(record, "status-update");
				this.#safeChanged(record.id);
				return;
			}
		}
	}

	#releaseNativeMcpLaneActivity(): void {
		const unsubscribe = this.#nativeMcpLaneActivityUnsubscribe;
		this.#nativeMcpLaneActivityUnsubscribe = undefined;
		try {
			unsubscribe?.();
		} catch {
			// Contained: the owner's subscription bookkeeping is never load-bearing here.
		}
	}

	/**
	 * The scope's one exact-run object, created once at its first proved call. It
	 * carries only the scope's own controller signal — never a request's — and
	 * re-proves the same fence as each call. A scope never rebinds, so every later
	 * call of the same scope shares this object unchanged; a post-clear successor
	 * scope gets a different one, and the predecessor's is aborted for good.
	 */
	#nativeMcpLaneRunScope(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		scope: OwnedNativeMcpLaneScope,
	): NativeMcpLaneRunScope {
		const existing = scope.runScope;
		if (existing !== undefined) {
			return existing;
		}
		const signal = scope.controller.signal;
		const runScope: NativeMcpLaneRunScope = Object.freeze({
			signal,
			isCurrent: (): boolean =>
				!signal.aborted && this.#nativeMcpOwnerScopeCurrent(record, run, lane, scope),
		});
		scope.runScope = runScope;
		if (run.reviewLane && !run.reviewLane.retired) {
			ManagedReviewContinuations.attach(runScope);
			attachParentReview(runScope, run.reviewLane.handle.parentReview?.((sessionId) => !scope.ended
				&& (scope.conversationId === sessionId || lane.claudeContinuity?.providerId === sessionId)));
		}
		return runScope;
	}

	#nativeMcpOwnerScopeCurrent(
		record: ManagedInstance, run: OwnedNativeStatusRun, lane: OwnedNativeMcpLane, scope: OwnedNativeMcpLaneScope,
	): boolean {
		// A Claude owner outlives individual transports and transient observation
		// gaps. A new call still has to prove its current provider scope separately.
		return lane.claudeContinuity === undefined && lane.codexContinuity !== true
			? this.#nativeMcpLaneCurrentScope(record, run, lane) === scope
			: lane.scope === scope && !scope.ended && this.#nativeMcpLaneRunFencesHold(record, run, lane);
	}

	/**
	 * #822: a callback card state belongs to one conversation scope; when that scope
	 * ends, the row's card returns to normal (and viewers are notified). Never throws.
	 */
	#clearCallbackDeliveryOfScope(scope: OwnedNativeMcpLaneScope): void {
		try {
			for (const record of this.#records.values()) {
				if (record.callbackDeliveryScope !== scope) continue;
				const hadState = record.callbackDelivery !== undefined;
				record.callbackDelivery = undefined;
				record.callbackDeliveryScope = undefined;
				if (hadState) this.#safeChanged(record.id);
			}
		} catch {
			// A display fact never escapes into scope teardown.
		}
	}

	/** End one conversation scope, once: its calls and its run object are aborted for good. */
	#endNativeMcpLaneScope(lane: OwnedNativeMcpLane, scope: OwnedNativeMcpLaneScope | undefined): void {
		if (scope === undefined || scope.ended) {
			return;
		}
		scope.ended = true;
		lane.conversationEndedAt.set(scope.conversationId, nativeMcpClearNow());
		this.#clearCallbackDeliveryOfScope(scope);
		// A buffered predecessor call can still arrive on the same relay.
		const firstScope = scope.firstScope;
		scope.firstScope = undefined;
		for (const toolUseId of firstScope?.keys() ?? []) {
			this.#spendNativeMcpClearCorrelation(lane, toolUseId, false);
		}
		const successor = scope.successor;
		if (successor !== undefined) {
			const unconsumed = [...successor.pending.keys()];
			successor.pending.clear();
			for (const toolUseId of unconsumed) {
				this.#spendNativeMcpClearCorrelation(lane, toolUseId);
			}
		}
		scope.controller.abort();
	}

	/**
	 * Whether this run may recover its lane across a Claude `/clear` or `/resume` (#682, #839): a Claude
	 * lane (never an owned Codex one) whose run carries this launch's own verified CLI
	 * version receipt at or above the clear recovery floor, whose given
	 * scope is still exactly current, whose broker registration has ONE authenticated
	 * relay connection live right now (so the transport demonstrably predates the
	 * clear), and whose bounded conversation history still has room.
	 */
	#nativeMcpClearRecoverable(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		scope: OwnedNativeMcpLaneScope,
	): object | undefined {
		if (lane.requiresOwnedBackend || run.backend !== "claude" || record.backend !== "claude") {
			return undefined;
		}
		const version = run.claudeInbox?.version;
		if (!isStableCliVersionAtLeast(version, NATIVE_MCP_CLAUDE_CLEAR_RECOVERY_MIN_CLI_VERSION)) {
			return undefined;
		}
		let spentAfterEnd = lane.spentToolUseIds.size;
		for (const toolUseId of scope.firstScope?.keys() ?? []) {
			if (!lane.spentToolUseIds.has(toolUseId)) spentAfterEnd += 1;
		}
		if (lane.retiredConversations.size >= NATIVE_MCP_CLEAR_MAX_CONVERSATIONS
			|| spentAfterEnd >= NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS
			|| this.#nativeMcpLaneCurrentScope(record, run, lane) !== scope) {
			// A full history is never forgotten to make room: recovery is refused.
			return undefined;
		}
		const connection = this.#nativeMcpLiveConnection(lane);
		if (connection === undefined || (scope.connection !== undefined && scope.connection !== connection)) {
			return undefined;
		}
		return connection;
	}

	/**
	 * The lane's view of one authenticated Claude hook BEFORE the observer sees it
	 * (#682, #839). A root `SessionEnd` of the current scope's conversation either
	 * begins a proved replacement (reason `clear` or `resume` on a recoverable run: the
	 * old scope ends at once, the transport stays) or revokes the lane, as before.
	 * While a replacement is pending, only the exact root `SessionStart` with source
	 * `clear` (naming a conversation this lane never served) or `resume`, in its
	 * canonical workspace, over the same live relay connection, may proceed; a late
	 * NON-lifecycle delivery of the ended conversation changes nothing, and anything
	 * else — a root `SessionStart` naming the ended conversation included — revokes.
	 * Without a pending replacement, such a root `SessionStart` naming a different
	 * conversation on a bound, recoverable lane is a start-only successor (#839). A
	 * root `SessionStart(source=clear)` this lane cannot accept — including on a lane
	 * that never bound, whose earlier proof was missed — is terminal, as is a root
	 * `SessionEnd(reason=clear)` on such a lane.
	 * Answers which replacement dispatch, if any, this event is.
	 */
	/**
	 * #839: true only for a provably stale end in a revisited conversation: a root
	 * Claude `SessionEnd(reason=clear|resume)` naming the current revisit scope's
	 * conversation whose relay began, by its own stamp, strictly before the relay of
	 * the resume start that opened that scope. That conversation's earlier activation
	 * ended exactly that way, and a relay killed at Claude's hook timeout cannot
	 * retract bytes it already wrote. Host acceptance is not the cutoff: a start
	 * whose relay timed out can still be buffered while a genuine end of the new
	 * visit has already begun its own relay. The same holds while that revisit's
	 * genuine end has already closed its scope and the accepted replacement waits
	 * for its successor start, on the same run and the same live connection: an
	 * older end must not cancel that pending successor. Anything ambiguous (either
	 * stamp missing, a stamp from the future, another reason, or any other scope)
	 * is not stale and keeps its ordinary fail-closed handling.
	 */
	#nativeMcpStaleRevisitEnd(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		event: NativeHookEvent,
	): boolean {
		if (event.backend !== "claude" || event.hook_event_name !== "SessionEnd" || event.agent_id !== undefined
			|| (event.reason !== "clear" && event.reason !== "resume")) {
			return false;
		}
		let scope = this.#nativeMcpLaneCurrentScope(record, run, lane);
		const clear = lane.clear;
		const ended = lane.scope;
		if (scope === undefined && ended?.ended === true && clear !== undefined
			&& clear.endReason !== undefined && clear.endAccepted && !clear.endDispatch
			&& clear.startSessionId === undefined && clear.endedConversationId === ended.conversationId
			&& this.#nativeMcpLaneRunFencesHold(record, run, lane)
			&& this.#nativeMcpLiveConnection(lane) === clear.connection) {
			// The revisit's genuine end already closed it; its successor is pending.
			scope = ended;
		}
		const startRelayAt = scope?.successor?.revisitStartRelayAt;
		const started = event.relayStartedAtMs;
		return scope !== undefined && startRelayAt !== undefined && event.session_id === scope.conversationId
			&& started !== undefined && Number.isSafeInteger(started) && started >= 0
			&& started < startRelayAt && started <= nativeMcpClearNow();
	}

	#beforeNativeMcpClaudeHook(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		event: NativeHookEvent,
	): "end" | "start" | undefined {
		if (lane.revoked) {
			return undefined;
		}
		const root = event.agent_id === undefined;
		const sessionId = event.session_id;
		// #839: a root SessionStart that replaces the conversation in the live process.
		const successorSource = root && event.hook_event_name === "SessionStart"
			&& (event.source === "clear" || event.source === "resume")
			? event.source
			: undefined;
		// #839: a resume start's own relay stamp, kept only when it is a valid reading
		// no later than now; it later bounds which end of that conversation is stale.
		const stamp = event.relayStartedAtMs;
		const startRelayAt = successorSource === "resume" && stamp !== undefined
			&& Number.isSafeInteger(stamp) && stamp >= 0 && stamp <= nativeMcpClearNow()
			? stamp
			: undefined;
		const successorEligible = (): boolean => successorSource !== undefined
			&& isNativeConversationId(sessionId)
			// A `/clear` successor is always a conversation this lane never served; a
			// `/resume` may return to one it served before.
			&& (successorSource === "resume" || !lane.retiredConversations.has(sessionId))
			&& event.cwd === lane.workspace;
		const clear = lane.clear;
		if (clear !== undefined) {
			// The ended conversation is never its own successor: a root SessionStart
			// naming it (a late copy of an earlier start) is terminal below, as before.
			if (successorEligible() && clear.endReason === successorSource && sessionId !== clear.endedConversationId
				&& this.#nativeMcpLaneRunFencesHold(record, run, lane)
				&& this.#nativeMcpLiveConnection(lane) === clear.connection) {
				clear.startSessionId = sessionId;
				clear.startSource = successorSource;
				clear.startRelayAt = startRelayAt;
				return "start";
			}
			if (sessionId !== undefined && sessionId === clear.endedConversationId
				&& event.hook_event_name !== "SessionStart" && !(root && event.hook_event_name === "SessionEnd")) {
				// A late NON-lifecycle delivery of the conversation that already ended (a
				// delayed tool or turn hook): it authorizes nothing and is not the
				// successor, so the transition just waits. Any intervening root
				// `SessionEnd` — even a logout of that same old id — is terminal below.
				return undefined;
			}
			this.#revokeNativeMcpLane(lane);
			return undefined;
		}
		const scope = lane.scope;
		if (successorSource !== undefined && scope !== undefined && !scope.ended
			&& sessionId !== scope.conversationId && successorEligible()) {
			// #839: a start-only successor. A `/resume` (or a `/clear` whose end this
			// lane never saw) proves its replacement conversation by its own root
			// SessionStart, accepted during this exact dispatch on the same live launch
			// and the same live authenticated relay connection — the proof a fresh
			// launch resuming that conversation would give. The old scope ends at once;
			// the transport stays. A start the observer does not accept still revokes.
			const connection = this.#nativeMcpClearRecoverable(record, run, lane, scope);
			if (connection !== undefined) {
				this.#endNativeMcpLaneScope(lane, scope);
				lane.clear = {
					endedConversationId: scope.conversationId,
					connection,
					endDispatch: false,
					endAccepted: true,
					startSessionId: sessionId,
					startSource: successorSource,
					...(startRelayAt === undefined ? {} : { startRelayAt }),
				};
				return "start";
			}
		}
		// #839: on a lane that never bound, a `SessionStart(source=resume)` is an
		// ordinary first proof ONLY as this launch's own resume — the exact conversation
		// the host passed to `--resume`, before the row confirmed any conversation.
		// Anything else may be an in-process replacement after a missed first proof.
		const launchResume = record.nativeResumeConversationId !== undefined
			&& record.nativeConversationConfirmed !== true
			&& sessionId === record.nativeResumeConversationId;
		if (root && ((event.hook_event_name === "SessionStart" && event.source === "clear")
			|| (scope === undefined && event.hook_event_name === "SessionStart" && event.source === "resume" && !launchResume)
			|| (scope === undefined && event.hook_event_name === "SessionEnd"
				&& (event.reason === "clear" || event.reason === "resume")))) {
			// A replacement this lane could not accept: never a first (ungated) bind.
			this.#revokeNativeMcpLane(lane);
			return undefined;
		}
		if (scope === undefined || scope.ended || !root || event.hook_event_name !== "SessionEnd"
			|| event.session_id !== scope.conversationId) {
			return undefined;
		}
		// The observer withdraws the identity only for an end that replaces the
		// conversation in the live process (`clear`, `resume`); any other end closes it.
		const endReason = event.reason === "clear" || event.reason === "resume" ? event.reason : undefined;
		const connection = endReason !== undefined
			? this.#nativeMcpClearRecoverable(record, run, lane, scope)
			: undefined;
		if (connection !== undefined) {
			this.#endNativeMcpLaneScope(lane, scope);
			lane.clear = {
				endedConversationId: scope.conversationId,
				connection,
				endDispatch: true,
				endAccepted: false,
				endReason,
			};
			return "end";
		}
		this.#revokeNativeMcpLane(lane);
		return undefined;
	}

	/**
	 * Close one clear dispatch (#682), whatever the observer did. The end half stands
	 * only if the observer positively withdrew the ended identity DURING that dispatch;
	 * after it, that withdrawal is no longer excused. The start half must have opened
	 * the successor during that exact dispatch. Anything else revokes the lane.
	 */
	#afterNativeMcpClaudeClearDispatch(lane: OwnedNativeMcpLane, phase: "end" | "start"): void {
		const clear = lane.clear;
		if (clear === undefined) {
			return;
		}
		if (phase === "end" && clear.endAccepted) {
			clear.endDispatch = false;
			return;
		}
		this.#revokeNativeMcpLane(lane);
	}

	/**
	 * The observer's per-dispatch verdict for one root `PreToolUse` (#682). It counts
	 * only inside the matching dispatch of that exact event, under the run fences; it
	 * records nothing by itself.
	 */
	#emitNativeRootToolRequest(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		conversationId: string,
		toolUseId: string,
		toolName: string,
	): boolean {
		const lane = run.mcpLane;
		const dispatch = lane?.toolDispatch;
		if (lane === undefined || dispatch === undefined || run.retired || record.nativeStatusRun !== run
			|| this.#records.get(record.id) !== record
			|| dispatch.sessionId !== conversationId || dispatch.toolUseId !== toolUseId || dispatch.toolName !== toolName) {
			return false;
		}
		dispatch.accepted = true;
		return true;
	}

	/**
	 * Reserve, as a veto only, the key of one authenticated root Claude `PreToolUse`
	 * for this server that arrives while the lane has no conversation and no pending
	 * clear (#682). It never creates a correlation, opens a scope, queues the hook, or
	 * revokes the lane, and it changes no ordinary pre-clear admission.
	 */
	#reserveNativeMcpPreProofKey(lane: OwnedNativeMcpLane | undefined, event: NativeHookEvent): void {
		if (lane === undefined || lane.revoked || lane.scope !== undefined || lane.clear !== undefined
			|| event.backend !== "claude" || event.agent_id !== undefined || event.hook_event_name !== "PreToolUse"
			|| !isValidNativeMcpToolUseId(event.tool_use_id) || this.#nativeMcpClearToolName(event.tool_name) === undefined) {
			return;
		}
		this.#spendNativeMcpClearCorrelation(lane, event.tool_use_id, false);
	}

	/**
	 * The observer reset this conversation's transcript scope in place (#682): every
	 * unconsumed correlation of the current successor scope for it is spent. It only
	 * removes permission.
	 */
	#noteNativeRootTranscriptRebound(record: ManagedInstance, run: OwnedNativeStatusRun, conversationId: string): void {
		const lane = run.mcpLane;
		if (lane === undefined || run.backend !== "claude") {
			return;
		}
		// #911 Windows: the old transcript's pre-fork witness, its capture, and every
		// pending continuation read on it end here. Nothing is adopted from the hook
		// that triggered the rebind; only a positively admitted root start sets a new one.
		const continuity = lane.claudeContinuity;
		if (continuity?.windows !== undefined && continuity.providerId === conversationId) {
			this.#invalidateClaudeMcpWindowsWitness(continuity, continuity.windows);
		}
		const scope = this.#nativeMcpLaneCurrentScope(record, run, lane);
		if (scope === undefined || (lane.claudeContinuity?.providerId ?? scope.conversationId) !== conversationId) {
			return;
		}
		scope.claudePeerTranscript = null;
		// #1020: a same-session transcript reset ends the authority of EVERY
		// unconsumed correlation of this scope — a successor's or a first scope's
		// alike — because the reset can be discovered by any hook, not only a
		// `SessionStart`. Each retired key is spent, so a later copy is a replay.
		const successor = scope.successor;
		const unconsumed = [...(successor?.pending.keys() ?? []), ...(scope.firstScope?.keys() ?? [])];
		successor?.pending.clear();
		scope.firstScope = undefined;
		for (const toolUseId of unconsumed) {
			this.#spendNativeMcpClearCorrelation(lane, toolUseId, successor !== undefined || lane.clear !== undefined);
		}
	}

	/**
	 * The root `PreToolUse` about to be dispatched to the observer, when it is one this
	 * lane could correlate after a proved clear (#682); `undefined` otherwise.
	 */
	#nativeMcpToolDispatchFor(lane: OwnedNativeMcpLane, event: NativeHookEvent): NativeMcpToolDispatch | undefined {
		if (lane.revoked || event.agent_id !== undefined
			|| event.hook_event_name !== "PreToolUse"
			|| typeof event.session_id !== "string" || typeof event.tool_use_id !== "string" || typeof event.tool_name !== "string") {
			return undefined;
		}
		if (lane.scope?.successor === undefined) {
			// #1020: a first (pre-clear) scope collects the observer's verdict only
			// for a root edge naming one of the two peer tools for this server;
			// every other first-scope hook changes nothing, exactly as before.
			if (lane.scope !== undefined && lane.clear === undefined
				&& SESSION_PEER_MCP_TOOL_NAMES.has(this.#nativeMcpClearToolName(event.tool_name) ?? "")) {
				return { sessionId: event.session_id, toolUseId: event.tool_use_id, toolName: event.tool_name, accepted: false };
			}
			return undefined;
		}
		return { sessionId: event.session_id, toolUseId: event.tool_use_id, toolName: event.tool_name, accepted: false };
	}

	/**
	 * Record or invalidate post-clear correlations from one authenticated Claude hook
	 * (#682). Only a successor scope keeps any, and only root events of its own
	 * conversation count:
	 * - a `PreToolUse` the observer POSITIVELY accepted during this very dispatch,
	 *   naming this server's tool with a well-formed `tool_use_id` never seen on this
	 *   lane, records one one-use correlation (a repeated id invalidates instead);
	 * - that request's own `PostToolUse`/`PostToolUseFailure` invalidates it;
	 * - a root `UserPromptSubmit` supersedes every correlation of another (or no)
	 *   prompt, and a root `Stop`/`StopFailure` ends the turn and every unconsumed
	 *   correlation with it.
	 * Nothing here admits a call.
	 */
	#noteNativeMcpClearCorrelationEvent(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		lane: OwnedNativeMcpLane,
		event: NativeHookEvent,
		dispatch: NativeMcpToolDispatch | undefined,
	): void {
		const scope = this.#nativeMcpLaneCurrentScope(record, run, lane);
		const successor = scope?.successor;
		const continuity = lane.claudeContinuity;
		const providerId = continuity?.providerId ?? scope?.conversationId;
		// A root tool edge for this server in any conversation this lane served OTHER
		// than the current successor — the first conversation included — reserves its
		// key as a veto for the lane's lifetime (#682). It never creates a correlation
		// and never gates an ordinary pre-clear call; a successor can never be reached
		// by that key afterwards, even if the successor reports the same id.
		// Before the initial proof (no scope and no pending clear), an authenticated root
		// PreToolUse for this server reserves its key the same way: a veto only.
		const seenId = event.tool_use_id;
		const unbound = lane.scope === undefined && lane.clear === undefined;
		// #1020: a root edge of the LIVE first scope for one of the two peer tools
		// is that scope's recorder's own input, not a veto: it must stay unspent
		// until the recorder arms it or spends it. Every other edge (any other
		// tool, a retired conversation, a pending clear, or a dead scope) keeps
		// the existing lane-lifetime reservation unchanged.
		const firstScopePeerEdge = scope !== undefined && !scope.ended && successor === undefined
			&& lane.clear === undefined && event.agent_id === undefined
			&& typeof event.session_id === "string" && event.session_id === providerId
			&& SESSION_PEER_MCP_TOOL_NAMES.has(this.#nativeMcpClearToolName(event.tool_name) ?? "");
		if (!lane.revoked && event.agent_id === undefined
			&& (event.hook_event_name === "PreToolUse" || event.hook_event_name === "PostToolUse"
				|| event.hook_event_name === "PostToolUseFailure")
			&& typeof event.session_id === "string"
			&& (lane.retiredConversations.has(event.session_id) || (unbound && event.hook_event_name === "PreToolUse"))
			&& (successor === undefined || event.session_id !== providerId)
			&& !firstScopePeerEdge
			&& isValidNativeMcpToolUseId(seenId) && this.#nativeMcpClearToolName(event.tool_name) !== undefined) {
			successor?.pending.delete(seenId);
			this.#spendNativeMcpClearCorrelation(lane, seenId, lane.scope?.successor !== undefined || lane.clear !== undefined);
			return;
		}
		if (scope === undefined || successor === undefined
			|| event.agent_id !== undefined || event.session_id !== providerId) {
			if (scope !== undefined && successor === undefined && run.backend === "claude") {
				// #1020: the first (pre-clear) scope keeps one-use correlations ONLY
				// for the two peer tools, under the same root-only rules a successor
				// scope applies. Every other tool's pre-clear path is unchanged.
				this.#noteNativeMcpFirstScopeCorrelationEvent(lane, scope, event, dispatch);
			}
			return;
		}
		switch (event.hook_event_name) {
			case "PreToolUse": {
				const toolUseId = event.tool_use_id;
				const toolName = this.#nativeMcpClearToolName(event.tool_name);
				if (toolName === undefined || !isValidNativeMcpToolUseId(toolUseId)) {
					return;
				}
				if (this.#nativeMcpKeySpent(lane, toolUseId) || successor.pending.has(toolUseId)) {
					successor.pending.delete(toolUseId);
					this.#spendNativeMcpClearCorrelation(lane, toolUseId);
					return;
				}
				const relayStarted = event.relayStartedAtMs;
				if (continuity !== undefined && (relayStarted === undefined || !Number.isSafeInteger(relayStarted)
					|| relayStarted > nativeMcpClearNow() || relayStarted < Math.max(continuity.startRelayAt ?? 0,
						nativeMcpClearNow() - CLAUDE_MCP_MAX_HOOK_AGE_MS))) return;
				if (successor.quarantineUntil !== undefined
					&& (relayStarted === undefined || !Number.isSafeInteger(relayStarted)
						|| relayStarted < successor.quarantineUntil || relayStarted > nativeMcpClearNow())) {
					// #839: in a revisited conversation only an edge whose relay began after
					// the quarantine and after this revisit can be this activation's; a late
					// arrival never makes an older edge fresh. It grants nothing and is
					// spent; the transport stays.
					this.#spendNativeMcpClearCorrelation(lane, toolUseId);
					return;
				}
				if (dispatch === undefined || !dispatch.accepted || dispatch.toolUseId !== toolUseId
					|| dispatch.sessionId !== providerId || dispatch.toolName !== event.tool_name) {
					// No positive acceptance (for example a stale-prompt edge): never recorded,
					// and its id is spent, so a later copy of it is a replay, not a request.
					this.#spendNativeMcpClearCorrelation(lane, toolUseId);
					return;
				}
				successor.pending.set(toolUseId, Object.freeze({
					toolName,
					promptId: typeof event.prompt_id === "string" ? event.prompt_id : undefined,
					expiresAt: nativeMcpClearNow() + NATIVE_MCP_CLEAR_CORRELATION_TTL_MS,
				}));
				while (successor.pending.size > NATIVE_MCP_CLEAR_MAX_PENDING_CORRELATIONS) {
					const oldest = successor.pending.keys().next().value as string;
					successor.pending.delete(oldest);
					this.#spendNativeMcpClearCorrelation(lane, oldest);
				}
				return;
			}
			case "PostToolUse":
			case "PostToolUseFailure": {
				// The request's own closure retires its key — and tombstones it for this
				// server even when no opening edge was recorded, so a late opening edge
				// can never arm a request that already completed.
				const toolUseId = event.tool_use_id;
				if (isValidNativeMcpToolUseId(toolUseId)
					&& (successor.pending.delete(toolUseId) || this.#nativeMcpClearToolName(event.tool_name) !== undefined)) {
					this.#spendNativeMcpClearCorrelation(lane, toolUseId);
				}
				return;
			}
			case "UserPromptSubmit": {
				const promptId = typeof event.prompt_id === "string" ? event.prompt_id : undefined;
				for (const [toolUseId, entry] of [...successor.pending]) {
					if (promptId === undefined || entry.promptId !== promptId) {
						successor.pending.delete(toolUseId);
						this.#spendNativeMcpClearCorrelation(lane, toolUseId);
					}
				}
				return;
			}
			case "Interrupt": {
				// Claude accepts the next prompt while this hook runs, so it retires
				// only the interrupted prompt's own correlations, never a newer turn's.
				for (const [toolUseId, entry] of [...successor.pending]) {
					if (event.prompt_id !== undefined && entry.promptId === event.prompt_id) {
						successor.pending.delete(toolUseId);
						this.#spendNativeMcpClearCorrelation(lane, toolUseId);
					}
				}
				return;
			}
			case "SessionStart":
			case "Stop":
			case "StopFailure": {
				// A same-conversation root start (for example a resume of this id) resets
				// the observer's scope without an identity change; like the end of a turn,
				// it retires every unconsumed correlation.
				const unconsumed = [...successor.pending.keys()];
				successor.pending.clear();
				for (const toolUseId of unconsumed) {
					this.#spendNativeMcpClearCorrelation(lane, toolUseId);
				}
				return;
			}
			default:
				return;
		}
	}

	/**
	 * #1020: record or invalidate the FIRST (pre-clear) scope's one-use peer-tool
	 * correlations from one authenticated Claude hook. Only root events of the
	 * scope's own conversation count, only the two peer tools are ever recorded,
	 * and only a `PreToolUse` the observer POSITIVELY accepted during this very
	 * dispatch arms one — the same rules the successor ledger applies. A repeated
	 * id invalidates instead; the request's own `Post*` closure, a root
	 * `UserPromptSubmit` of another prompt, a turn end, and a same-conversation
	 * restart all retire it. Nothing here admits a call.
	 */
	#noteNativeMcpFirstScopeCorrelationEvent(
		lane: OwnedNativeMcpLane,
		scope: OwnedNativeMcpLaneScope,
		event: NativeHookEvent,
		dispatch: NativeMcpToolDispatch | undefined,
	): void {
		if (lane.revoked || event.agent_id !== undefined) {
			return;
		}
		const providerId = lane.claudeContinuity?.providerId ?? scope.conversationId;
		if (typeof event.session_id !== "string" || event.session_id !== providerId) {
			return;
		}
		switch (event.hook_event_name) {
			case "PreToolUse": {
				const toolUseId = event.tool_use_id;
				const toolName = this.#nativeMcpClearToolName(event.tool_name);
				if (toolName === undefined || !SESSION_PEER_MCP_TOOL_NAMES.has(toolName)
					|| !isValidNativeMcpToolUseId(toolUseId)) {
					return;
				}
				// #1020 review: the first scope's spends never revoke the lane —
				// ordinary MCP tools keep working at the ledger bound. But once a
				// non-continuity ledger can no longer RECORD a spend, a consumed
				// key's replay could not be refused either, so nothing is armed.
				if (lane.claudeContinuity === undefined
					&& lane.spentToolUseIds.size >= NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS) {
					return;
				}
				const pending = scope.firstScope ?? new Map<string, NativeMcpClearCorrelation>();
				if (this.#nativeMcpKeySpent(lane, toolUseId) || pending.has(toolUseId)) {
					pending.delete(toolUseId);
					scope.firstScope = pending;
					this.#spendNativeMcpClearCorrelation(lane, toolUseId, false);
					return;
				}
				if (dispatch === undefined || !dispatch.accepted || dispatch.toolUseId !== toolUseId
					|| dispatch.sessionId !== providerId || dispatch.toolName !== event.tool_name) {
					// No positive acceptance: never recorded, and its id is spent, so a
					// later copy of it is a replay, not a request.
					this.#spendNativeMcpClearCorrelation(lane, toolUseId, false);
					return;
				}
				pending.set(toolUseId, Object.freeze({
					toolName,
					promptId: typeof event.prompt_id === "string" ? event.prompt_id : undefined,
					expiresAt: nativeMcpClearNow() + NATIVE_MCP_CLEAR_CORRELATION_TTL_MS,
				}));
				while (pending.size > NATIVE_MCP_CLEAR_MAX_PENDING_CORRELATIONS) {
					const oldest = pending.keys().next().value as string;
					pending.delete(oldest);
					this.#spendNativeMcpClearCorrelation(lane, oldest, false);
				}
				scope.firstScope = pending;
				return;
			}
			case "PostToolUse":
			case "PostToolUseFailure": {
				const toolUseId = event.tool_use_id;
				if (isValidNativeMcpToolUseId(toolUseId)
					&& (scope.firstScope?.delete(toolUseId) === true
						|| this.#nativeMcpClearToolName(event.tool_name) !== undefined)) {
					this.#spendNativeMcpClearCorrelation(lane, toolUseId, false);
				}
				return;
			}
			case "UserPromptSubmit": {
				const promptId = typeof event.prompt_id === "string" ? event.prompt_id : undefined;
				for (const [toolUseId, entry] of [...(scope.firstScope ?? [])]) {
					if (promptId === undefined || entry.promptId !== promptId) {
						scope.firstScope?.delete(toolUseId);
						this.#spendNativeMcpClearCorrelation(lane, toolUseId, false);
					}
				}
				return;
			}
			case "Interrupt": {
				for (const [toolUseId, entry] of [...(scope.firstScope ?? [])]) {
					if (event.prompt_id !== undefined && entry.promptId === event.prompt_id) {
						scope.firstScope?.delete(toolUseId);
						this.#spendNativeMcpClearCorrelation(lane, toolUseId, false);
					}
				}
				return;
			}
			case "SessionStart":
			case "Stop":
			case "StopFailure": {
				// A turn end or a same-conversation restart retires every unconsumed
				// first-scope correlation, exactly as in a successor scope.
				const unconsumed = [...(scope.firstScope ?? new Map<string, NativeMcpClearCorrelation>()).keys()];
				scope.firstScope = undefined;
				for (const toolUseId of unconsumed) {
					this.#spendNativeMcpClearCorrelation(lane, toolUseId, false);
				}
				return;
			}
			default:
				return;
		}
	}

	/**
	 * The bare MCP tool name a Claude `PreToolUse` `tool_name` names for THIS host's
	 * server (`mcp__<serverName>__<tool>`), or `undefined` for any other tool.
	 */
	#nativeMcpClearToolName(toolName: unknown): string | undefined {
		const serverName = this.#nativeMcpLane?.serverName;
		if (serverName === undefined || typeof toolName !== "string") {
			return undefined;
		}
		const prefix = `mcp__${serverName}__`;
		if (!toolName.startsWith(prefix)) {
			return undefined;
		}
		const bare = toolName.slice(prefix.length);
		return bare.length > 0 && bare.length <= NATIVE_MCP_MAX_TOOL_NAME_LENGTH ? bare : undefined;
	}

	/**
	 * Take one post-clear correlation for a `tools/call`: the key must select an
	 * unconsumed correlation, which is spent at once whatever follows; it admits the
	 * call only for the exact same tool name before its deadline.
	 */
	#consumeNativeMcpClearCorrelation(
		lane: OwnedNativeMcpLane,
		successor: NativeMcpClearSuccessor,
		call: { readonly name: unknown; readonly toolUseId: unknown },
	): boolean {
		const { name, toolUseId } = call;
		if (!isValidNativeMcpToolUseId(toolUseId)) {
			return false;
		}
		const continuity = lane.claudeContinuity;
		if (continuity !== undefined && (this.#nativeMcpKeySpent(lane, toolUseId)
			|| continuity.spent.size >= NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS)) {
			successor.pending.delete(toolUseId);
			return false;
		}
		const entry = successor.pending.get(toolUseId);
		if (entry === undefined) {
			// A refused key is spent, so the same request can never become admissible
			// on replay once a matching hook arrives.
			this.#spendNativeMcpClearCorrelation(lane, toolUseId);
			return false;
		}
		successor.pending.delete(toolUseId);
		this.#spendNativeMcpClearCorrelation(lane, toolUseId);
		return !lane.revoked && typeof name === "string" && entry.toolName === name && nativeMcpClearNow() < entry.expiresAt;
	}

	/**
	 * #1020: take one FIRST-scope correlation for a peer-tool `tools/call`, under
	 * exactly the successor rule: the key selects an unconsumed correlation,
	 * which is spent at once whatever follows, and it admits the call only for
	 * the exact same tool name before its deadline. A missing, unknown, stale,
	 * or already-used key is refused and spent, so a refused request can never
	 * become admissible on replay.
	 */
	#consumeNativeMcpFirstScopeCorrelation(
		lane: OwnedNativeMcpLane,
		scope: OwnedNativeMcpLaneScope,
		call: { readonly name: unknown; readonly toolUseId: unknown },
	): boolean {
		const { name, toolUseId } = call;
		if (!isValidNativeMcpToolUseId(toolUseId)) {
			return false;
		}
		const continuity = lane.claudeContinuity;
		// #1020 review: the spent-key veto applies to BOTH lane types — an
		// ordinary call spending an armed peer key must retire that key even
		// without a continuity ledger, and the non-revoking bound stays.
		if (this.#nativeMcpKeySpent(lane, toolUseId)
			|| (continuity !== undefined && continuity.spent.size >= NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS)) {
			scope.firstScope?.delete(toolUseId);
			return false;
		}
		// #1020 review: a non-continuity ledger at its bound can no longer record
		// this key's spend, so replay could not be refused afterwards — refuse the
		// authorization itself, while ordinary (non-peer) calls keep working.
		if (continuity === undefined && lane.spentToolUseIds.size >= NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS) {
			scope.firstScope?.delete(toolUseId);
			return false;
		}
		const entry = scope.firstScope?.get(toolUseId);
		if (entry === undefined) {
			this.#spendNativeMcpClearCorrelation(lane, toolUseId, false);
			return false;
		}
		scope.firstScope?.delete(toolUseId);
		this.#spendNativeMcpClearCorrelation(lane, toolUseId, false);
		return !lane.revoked && typeof name === "string" && entry.toolName === name && nativeMcpClearNow() < entry.expiresAt;
	}

	/**
	 * Remember one tool-use id as spent for the lane's whole transport lifetime. The
	 * ledger never forgets or evicts. At its bound, a lane that already relies on it
	 * (a successor scope or a pending clear) is revoked; before the first clear
	 * (`revokeOnFull` false) ordinary calls keep working, and recovery is refused.
	 */
	#spendNativeMcpClearCorrelation(lane: OwnedNativeMcpLane, toolUseId: string, revokeOnFull = true): void {
		const continuity = lane.claudeContinuity;
		if (continuity !== undefined) {
			this.#expireClaudeMcpKeys(continuity);
			if (!continuity.spent.has(toolUseId) && continuity.spent.size < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS) {
				continuity.spent.set(toolUseId, nativeMcpClearNow() + NATIVE_MCP_CLEAR_CORRELATION_TTL_MS + CLAUDE_MCP_MAX_HOOK_AGE_MS);
			}
			return;
		}
		if (lane.spentToolUseIds.size < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS) {
			lane.spentToolUseIds.add(toolUseId);
		}
		if (revokeOnFull && lane.spentToolUseIds.size >= NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS) {
			this.#revokeNativeMcpLane(lane);
		}
	}

	#expireClaudeMcpKeys(continuity: ClaudeMcpContinuity): void {
		const now = nativeMcpClearNow();
		for (const [id, expiresAt] of continuity.spent) {
			if (expiresAt > now) break;
			continuity.spent.delete(id);
		}
	}

	#nativeMcpKeySpent(lane: OwnedNativeMcpLane, id: string): boolean {
		const continuity = lane.claudeContinuity;
		if (continuity === undefined) return lane.spentToolUseIds.has(id);
		this.#expireClaudeMcpKeys(continuity);
		return continuity.spent.has(id);
	}

	/* --------------------------------------------------------------------- *
	 * The OPTIONAL native Claude inbox binding of one observed run (#682)    *
	 *                                                                        *
	 * Inert for a manager built without `nativeClaudeInbox`. Where it IS     *
	 * active it consumes only the broker's existing authenticated owner      *
	 * callback and the provider's compatibility receipt, and mints at most   *
	 * one opaque send capability per proved root session. It adds no         *
	 * listener, socket, hook, send, routing, persistence, or status change.  *
	 * --------------------------------------------------------------------- */

	/**
	 * Record what this launch's provider answered for the Claude inbox compatibility
	 * request. Only a `verified` receipt with a supported version keeps the slot;
	 * anything else — declined, malformed, or silent — revokes it before any child
	 * exists. The spawn descriptor is unaffected either way.
	 */
	#applyClaudeInboxOutcome(run: OwnedNativeStatusRun | undefined, descriptor: unknown): void {
		const inbox = run?.claudeInbox;
		if (run === undefined || inbox === undefined || inbox.revoked) {
			return;
		}
		const version = run.retired ? undefined : readClaudeInboxCompatibilityVersion(descriptor);
		// A lane-scoped opt-in (and every macOS run) keeps the slot only beside the
		// lane this same outcome kept (the MCP outcome is applied first): no prepared
		// lane, no inbox.
		const laneKept = !this.#claudeInboxRequiresMcpLane()
			|| (run.mcpLane !== undefined && !run.mcpLane.revoked);
		if (version === undefined || !laneKept) {
			this.#revokeClaudeInbox(inbox);
			return;
		}
		inbox.version = version;
	}

	/**
	 * Whether a Claude inbox receipt needs this run's own prepared MCP lane: the
	 * lane-scoped opt-in, and always on macOS (#682), where callbacks exist only for
	 * a managed run. The standalone Linux opt-in is unchanged.
	 */
	#claudeInboxRequiresMcpLane(): boolean {
		return this.#nativeClaudeInboxRequiresMcpLane || claudeInboxEndpointRule() === "darwin";
	}

	/**
	 * Every run fence of one Claude inbox slot, right now: the same current record,
	 * run, and slot; an activated capture whose live PTY handle, process incarnation,
	 * and observer generation are still the row's; an admissible (alive, unstopped,
	 * undisposed) Claude row in the slot's canonical workspace; and a verified version.
	 * Synchronous and in-memory only.
	 */
	#claudeInboxRunCurrent(record: ManagedInstance, run: OwnedNativeStatusRun, inbox: OwnedNativeClaudeInbox): boolean {
		if (inbox.revoked || inbox.version === undefined || run.claudeInbox !== inbox || run.retired || !run.activated
			|| record.nativeStatusRun !== run || this.#records.get(record.id) !== record) {
			return false;
		}
		const pty = run.capturePty;
		if (run.capture === undefined || pty === undefined
			|| record.nativeCliIncarnation !== run.captureIncarnation
			|| record.nativeStatusObserverGeneration !== run.captureGeneration
			|| !this.#nativeCliInputAdmissible(record, pty)) {
			return false;
		}
		return record.backend === "claude" && run.backend === "claude" && record.workspace === inbox.workspace;
	}

	/** The run fences plus this exact binding and its live accepted conversation, with no undecided fork. */
	#claudeInboxBindingCurrent(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		inbox: OwnedNativeClaudeInbox,
		binding: OwnedNativeClaudeInboxBinding,
	): boolean {
		return (run.mcpLane?.claudeContinuity?.forks.size ?? 0) === 0
			&& this.#claudeInboxBindingOwned(record, run, inbox, binding);
	}

	/**
	 * Every fence of {@linkcode #claudeInboxBindingCurrent} except an undecided fork.
	 * #1174: it only lets a pending macOS proof outwait that fork; it never proves,
	 * mints, or sends.
	 */
	#claudeInboxBindingOwned(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		inbox: OwnedNativeClaudeInbox,
		binding: OwnedNativeClaudeInboxBinding,
	): boolean {
		const lane = run.mcpLane;
		const state = lane?.claudeContinuity;
		const live = state === undefined
			? record.nativeConversationLive === true && record.nativeConversationId === binding.sessionId
			: lane?.scope !== undefined && !lane.scope.ended && state.providerId === binding.sessionId
				&& state.end === undefined;
		return !binding.dropped && inbox.binding === binding
			&& this.#claudeInboxRunCurrent(record, run, inbox)
			&& live;
	}

	/**
	 * The broker's authenticated announcement callback for this run. It is invoked
	 * synchronously right after `onEvent` delivered the same authenticated root
	 * `SessionStart`, so the slot's pending root start is exactly that event's — read
	 * before the observer saw it, and recorded only because the current observer
	 * positively emitted, and this manager accepted, that session's identity during
	 * that dispatch. The announcement must name that session, the event's `cwd` must be
	 * the row's canonical workspace, and this manager must already hold that session
	 * as the run's live accepted conversation. Anything else is ignored silently.
	 */
	#acceptClaudeInboxAnnouncement(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		inbox: OwnedNativeClaudeInbox,
		candidate: ClaudeInboxAnnouncementCandidate,
	): void {
		const pending = inbox.pendingRootStart;
		inbox.pendingRootStart = undefined;
		const announced = readClaudeInboxAnnouncement(candidate);
		const fork = announced === undefined ? undefined : run.mcpLane?.claudeContinuity?.forks.get(announced.sessionId);
		if (pending === undefined && fork !== undefined && this.#claudeInboxRunCurrent(record, run, inbox)) {
			// This is the candidate from the held root start, not a binding. Only the
			// original transcript's exact continuation can bring it back here.
			fork.announcement ??= candidate;
			return;
		}
		if (pending === undefined || !this.#claudeInboxRunCurrent(record, run, inbox)
			|| pending.generation !== record.nativeStatusObserverGeneration) {
			return;
		}
		if (announced === undefined || announced.sessionId !== pending.sessionId || pending.cwd !== inbox.workspace) {
			return;
		}
		if (record.nativeConversationLive !== true || record.nativeConversationId !== announced.sessionId) {
			return;
		}
		this.#publishNativeClaudeRoute(record, run, announced);
		this.#dropClaudeInboxBinding(inbox, "replaced");
		const binding: OwnedNativeClaudeInboxBinding = {
			sessionId: announced.sessionId,
			launchId: `claude-inbox-${randomBytes(12).toString("hex")}`,
			dropped: false,
		};
		inbox.binding = binding;
		noteClaudeInboxBindForTests("started");
		void this.#bindClaudeInbox(record, run, inbox, binding, candidate);
	}

	/** The broker delivers this after the same authenticated root hook. */
	#acceptWindowsClaudeDaemonInbox(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		inbox: OwnedNativeClaudeInbox,
		candidate: WindowsClaudeDaemonInboxAnnouncementCandidate,
		persist: boolean,
	): void {
		if (record.claudeAttachRouting?.windowsManaged !== true) return;
		const announced = readWindowsClaudeDaemonInboxAnnouncement(candidate);
		const version = inbox.version;
		if (announced === undefined || version === undefined || !this.#claudeInboxRunCurrent(record, run, inbox)) return;
		const pending = inbox.pendingRootStart;
		if (pending?.sessionId !== announced.sessionId) {
			const fork = run.mcpLane?.claudeContinuity?.forks.get(announced.sessionId);
			if (fork !== undefined) fork.windowsAnnouncement ??= candidate;
			return;
		}
		if (pending.cwd !== inbox.workspace || pending.generation !== record.nativeStatusObserverGeneration
			|| record.nativeConversationLive !== true || record.nativeConversationId !== announced.sessionId) return;
		inbox.pendingRootStart = undefined;
		this.#dropClaudeInboxBinding(inbox, "replaced");
		const binding: OwnedNativeClaudeInboxBinding = {
			sessionId: announced.sessionId,
			launchId: `claude-inbox-${randomBytes(12).toString("hex")}`,
			dropped: false,
		};
		inbox.binding = binding;
		const isCurrent = (): boolean => record.nativeConversationLive === true
			&& record.nativeConversationId === binding.sessionId
			&& this.#claudeInboxBindingCurrent(record, run, inbox, binding);
		const send = createWindowsClaudeDaemonInboxPipeSend({ candidate, sessionId: binding.sessionId, isCurrent });
		const created = send.ok ? createClaudeWindowsBorrowedInboxSendCapability({
			launchId: binding.launchId, sessionId: binding.sessionId, claudeVersion: version, isCurrent, send: send.send,
		}) : undefined;
		if (!created?.ok) {
			this.#dropClaudeInboxBinding(inbox, "sender-create-failed");
			return;
		}
		binding.sender = Object.freeze({ conversationId: binding.sessionId, capability: created.capability, isCurrent });
		if (persist) this.#publishNativeClaudeRoute(record, run, undefined, announced);
		this.#safeChanged(record.id);
	}

	/**
	 * Capture the announced endpoint's identity and mint the capability, or drop the
	 * attempt. Every fence is re-proved after the asynchronous capture, so a binding
	 * whose run, conversation, or slot changed meanwhile never becomes a sender — and
	 * can never affect a successor run. The hook token is read from the opaque
	 * candidate only at minting and passes straight into the opaque capability.
	 */
	async #bindClaudeInbox(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		inbox: OwnedNativeClaudeInbox,
		binding: OwnedNativeClaudeInboxBinding,
		candidate: ClaudeInboxAnnouncementCandidate,
	): Promise<void> {
		if (claudeInboxEndpointRule() === "darwin") {
			await this.#bindDarwinClaudeInbox(record, run, inbox, binding, candidate);
			return;
		}
		const socketPath = readClaudeInboxAnnouncement(candidate)?.socketPath;
		const endpoint = socketPath === undefined ? undefined : await captureClaudeInboxEndpoint(socketPath);
		const version = inbox.version;
		if (endpoint === undefined || version === undefined || !this.#claudeInboxBindingCurrent(record, run, inbox, binding)) {
			if (inbox.binding === binding) {
				this.#dropClaudeInboxBinding(inbox, "endpoint-unavailable");
			}
			noteClaudeInboxBindForTests("dropped");
			return;
		}
		const announced = readClaudeInboxAnnouncement(candidate);
		const isCurrent = (): boolean => this.#claudeInboxBindingCurrent(record, run, inbox, binding);
		const created = announced === undefined || announced.socketPath !== socketPath
			? undefined
			: createClaudeInboxSendCapability({
				launchId: binding.launchId,
				sessionId: binding.sessionId,
				socketPath: announced.socketPath,
				endpoint,
				hookToken: announced.hookToken,
				claudeVersion: version,
				isCurrent,
			});
		if (created === undefined || !created.ok) {
			this.#dropClaudeInboxBinding(inbox, "sender-create-failed");
			noteClaudeInboxBindForTests("dropped");
			return;
		}
		binding.sender = Object.freeze({
			conversationId: binding.sessionId,
			capability: created.capability,
			isCurrent,
		});
		noteClaudeInboxBindForTests("bound");
	}

	/**
	 * #682: the macOS form of the same bind. The announcement stays a candidate
	 * until the ACL-aware Darwin proof of its socket (canonical path, or only the
	 * stock `/tmp`/`/var` alias) succeeds against this exact binding's currency;
	 * every fence is re-proved after it, and the opaque capability is minted from
	 * that still-fresh proof, keeping the announced and canonical spellings and
	 * the proven dev/ino/uid for the sender's own re-proof around every connect.
	 * Any refusal, expiry, or lost fence drops the attempt, with one exception
	 * (#1174): a fork still being decided only pauses it, granting nothing. A
	 * rejected fork leaves this binding to one complete fresh proof, pinned to the
	 * first socket that was validated; a promoted one drops it. Nothing is sent or
	 * logged, and a successor binding is never touched.
	 */
	async #bindDarwinClaudeInbox(
		record: ManagedInstance,
		run: OwnedNativeStatusRun,
		inbox: OwnedNativeClaudeInbox,
		binding: OwnedNativeClaudeInboxBinding,
		candidate: ClaudeInboxAnnouncementCandidate,
	): Promise<void> {
		const isCurrent = (): boolean => this.#claudeInboxBindingCurrent(record, run, inbox, binding);
		const socketPath = readClaudeInboxAnnouncement(candidate)?.socketPath;
		const cancel = new AbortController();
		binding.cancel = cancel;
		const owned = (): boolean => this.#claudeInboxBindingOwned(record, run, inbox, binding);
		let expectedEndpoint: ClaudeInboxEndpointIdentity | undefined;
		let proved: Awaited<ReturnType<typeof proveClaudeInboxDarwinEndpoint>> | undefined;
		while (socketPath !== undefined) {
			proved = await proveClaudeInboxDarwinEndpoint({
				socketPath, expectedEndpoint, isCurrent, onSocket: (socket) => { expectedEndpoint ??= socket; },
			}, { signal: cancel.signal }).catch(() => undefined);
			if (proved === undefined || proved.ok || proved.reason !== "not_current" || !owned()) break;
			// Still owned but not current: only an undecided fork, which ends by itself.
			while (owned() && !isCurrent()) {
				await delay(25, undefined, { signal: cancel.signal, ref: false }).catch(() => undefined);
			}
		}
		const version = inbox.version;
		const announced = readClaudeInboxAnnouncement(candidate);
		const created = proved === undefined || !proved.ok || version === undefined || !isCurrent()
			|| announced === undefined || announced.socketPath !== socketPath
			? undefined
			: createClaudeDarwinInboxSendCapability({
				launchId: binding.launchId,
				sessionId: binding.sessionId,
				socketPath: announced.socketPath,
				hookToken: announced.hookToken,
				claudeVersion: version,
				isCurrent,
			}, proved.proof);
		if (created === undefined || !created.ok) {
			if (inbox.binding === binding) {
				this.#dropClaudeInboxBinding(inbox, "sender-create-failed");
			}
			noteClaudeInboxBindForTests("dropped");
			return;
		}
		binding.sender = Object.freeze({
			conversationId: binding.sessionId,
			capability: created.capability,
			isCurrent,
		});
		noteClaudeInboxBindForTests("bound");
	}

	/** End the slot's current binding (if any); its sender's `isCurrent` turns false for good. */
	#dropClaudeInboxBinding(inbox: OwnedNativeClaudeInbox | undefined, reason: ClaudeInboxDropReason): void {
		const binding = inbox?.binding;
		if (inbox === undefined || binding === undefined) {
			return;
		}
		binding.dropped = true;
		inbox.binding = undefined;
		inbox.lastDrop = { reason, at: Date.now() };
		binding.cancel?.abort();
	}

	/** Revoke one slot, once and terminally: no pending proof, no binding, no rebinding. */
	#revokeClaudeInbox(inbox: OwnedNativeClaudeInbox | undefined): void {
		if (inbox === undefined || inbox.revoked) {
			return;
		}
		inbox.revoked = true;
		inbox.pendingRootStart = undefined;
		inbox.dispatch = undefined;
		this.#dropClaudeInboxBinding(inbox, "revoked");
	}

	/**
	 * Revoke one lane, once and terminally: release its broker registration (which
	 * invalidates the bootstrap and aborts the broker's in-flight calls) and abort
	 * every delegate signal. Staged files are NOT touched here; they follow the run's
	 * own settlement.
	 */
	#revokeNativeMcpLane(lane: OwnedNativeMcpLane | undefined): void {
		if (lane === undefined || lane.revoked) {
			return;
		}
		lane.revoked = true;
		lane.clear = undefined;
		const withdrawStartupCatalog = lane.withdrawStartupCatalog;
		lane.withdrawStartupCatalog = undefined;
		withdrawStartupCatalog?.();
		// The current conversation scope ends with its transport: its calls and its
		// exact-run object are aborted for good.
		this.#endNativeMcpLaneScope(lane, lane.scope);
		const registration = lane.registration;
		lane.registration = undefined;
		if (registration !== undefined) {
			try {
				registration.release();
			} catch {
				// The broker owns its own refusal to release; the lane is revoked either way.
			}
		}
		lane.controller.abort();
	}

	/**
	 * Retire this run's CALLBACKS, once and immediately: the broker registration is
	 * released so no further delivery can arrive, the run's capture is invalidated so
	 * its observation generation is retired for good, and the observer is disposed so
	 * it stops its own internal work.
	 *
	 * It deliberately does NOT touch the child, its shutdown ladder, its reader, this
	 * run's staged files, or the row's reference to this run. Those are RESOURCE
	 * ownership, and they outlive the callbacks: a row stopped, disposed, or wired
	 * incorrectly still has a child that may be reading the files this launch staged,
	 * and only that child's actual settlement (below) may release them. Every callback
	 * path is fenced by `retired`, so keeping the reference open cannot resurrect the
	 * observation path.
	 */
	#retireNativeStatusRun(run: OwnedNativeStatusRun | undefined): void {
		if (run === undefined || run.retired) {
			return;
		}
		run.retired = true;
		// #903: the live name scope died with this run's callbacks, so the ephemeral peer
		// selection token it published is withdrawn NOW — not when a later `list()` or
		// `openOwnedCodexNameEdit()` happens to look. This cannot come from the observer's
		// own proof-edge callback: every callback of a retired run is fenced out, including
		// that one. The row's ordinary notice is DEFERRED a microtask because this is
		// synchronous stop/dispose bookkeeping and a host callback that reentered the
		// lifecycle here could observe a half-torn-down row; backend settlement or the row's
		// exit also notices it, and a second ordinary notice is harmless.
		const retiredRecord = this.#records.get(run.rowId);
		if (retiredRecord !== undefined && retiredRecord.nativeNameSelectionScope?.run === run) {
			this.#nativeNameSelectionToken(retiredRecord, undefined);
			queueMicrotask(() => {
				if (this.#records.get(retiredRecord.id) === retiredRecord) {
					this.#safeChanged(retiredRecord.id);
				}
			});
		}
		// The MCP lane's proof source is this run's observer, so its callbacks retire
		// with the run's (#682); its staged files stay with the run's settlement.
		this.#revokeNativeMcpLane(run.mcpLane);
		// So does the Claude inbox slot's (#682): no binding outlives the run.
		this.#revokeClaudeInbox(run.claudeInbox);
		// So does the automatic review lane's (#736): its registration is released, its
		// coordinator handle is disposed exactly once, and its private directory goes
		// only after that disposal settles. Synchronous here — a stop, exit, removal, or
		// disposal path never gains a suspension point from a lane — with the outstanding
		// disposal tracked so manager disposal still waits for it.
		const reviewLane = run.reviewLane;
		run.reviewLane = undefined;
		this.#retireNativeReviewLane(reviewLane);
		const registration = run.registration;
		run.registration = undefined;
		run.bootstrap = undefined;
		if (registration !== undefined) {
			try {
				registration.release();
			} catch {
				// The broker owns its own refusal to release; the token is gone either way.
			}
		}
		const capture = run.capture;
		run.capture = undefined;
		if (capture !== undefined) {
			try {
				capture.invalidate();
			} catch {
				// Contained: the run fence and the incarnation fence already refuse it.
			}
		}
		const observer = run.observer;
		run.observer = undefined;
		if (observer !== undefined) {
			try {
				observer.invalidate?.();
			} catch {
				// The observer's own fence is best-effort; the capture is already retired.
			}
			try {
				observer.dispose();
			} catch {
				// Contained.
			}
		}
	}

	/**
	 * Release this run's staged private artifacts — at most once, and only when this
	 * run's own settlement makes the cleanup safe.
	 *
	 * A run whose child never existed, or whose child has genuinely exited, may clean
	 * them. A run whose child is still live, or whose required owned reader has not
	 * positively settled, preserves them: an uncertain ownership chain is never treated
	 * as if it had finished, and the existing shortening-only confirmation deadline is
	 * awaited rather than replaced with a fresher window. The lease itself refuses to
	 * remove anything it did not stage; this manager never guesses at a path.
	 */
	#releaseNativeStatusArtifacts(
		record: ManagedInstance,
		run: OwnedNativeStatusRun | undefined,
	): void {
		if (run === undefined || run.artifactsReleased) {
			return;
		}
		const lease = run.lease;
		const mcpLease = run.mcpLease;
		const reviewLease = run.reviewLease;
		if (lease === undefined && mcpLease === undefined && reviewLease === undefined) {
			return;
		}
		if (!run.retired) {
			// The source is still armed and its child may still be reading.
			return;
		}
		if (record.pty !== undefined && !record.ptyExited) {
			// A live or unsettled child may still need the files it was told to read.
			return;
		}
		if (ownsUnsettledCodexBackend(record)) {
			// The owned backend is a SECOND child of this same launch, and it was given the
			// same hook channel: the TUI's exit never says that child stopped reading, so an
			// unsettled record preserves the files until that backend's own settlement.
			return;
		}
		if (record.claudeAttachRouting !== undefined && record.pty !== undefined
			&& (run.mcpLane?.claudeContinuity?.monitoringDaemon === true || (run.mcpLane?.claudeContinuity?.forks.size ?? 0) > 0)) {
			// The background job can outlive this client and still read the launch files.
			return;
		}
		run.artifactsReleased = true;
		run.lease = undefined;
		run.mcpLease = undefined;
		const cleanup = (): void => {
			if (lease !== undefined) this.#cleanupNativeStatusLease(lease);
			if (mcpLease !== undefined) this.#cleanupNativeStatusLease(mcpLease);
			// #736: this launch's review-only plugin directory is the third owned
			// artifact of the same child, so it follows the same settlement gate and is
			// never released earlier than the files that child was told to read.
			if (reviewLease !== undefined) this.#cleanupNativeStatusLease(reviewLease);
		};
		const settlement = run.readerSettlement;
		if (settlement !== undefined && !settlement.settled) {
			void settlement.confirmSettlement().then(
				(confirmed) => {
					if (confirmed) {
						cleanup();
					}
					// An unconfirmed settlement preserves the artifacts instead of pretending.
				},
				() => undefined,
			);
			return;
		}
		cleanup();
	}

	/**
	 * Declare that NO child of this launch can ever exist, and release what its hook
	 * preparation staged. This is the only place that decision is made, and it is made
	 * exactly twice in this module: a spawn that failed before any child, and a
	 * pre-spawn or stop-aborted launch.
	 *
	 * Marking the run abandoned is what makes the accounting complete for a provider
	 * that answers after the launch was given up on: its late fulfillment adopts its
	 * own staged files and releases them on the spot, while shutdown never waits for
	 * it. Retirement of an OBSERVATION SOURCE never implies abandonment — a retired
	 * run can still own a live child that is reading those files.
	 */
	#abandonNativeStatusLaunch(
		record: ManagedInstance,
		run: OwnedNativeStatusRun | undefined,
	): void {
		if (run === undefined) {
			return;
		}
		run.abandoned = true;
		this.#retireNativeStatusRun(run);
		this.#releaseNativeStatusArtifacts(record, run);
	}

	/**
	 * Declare that no child of this launch can ever exist, and release its owned
	 * startup prompt file under the same settlement rule as every other release.
	 */
	#abandonNativeInitialPrompt(record: ManagedInstance): void {
		const owned = record.nativeInitialPrompt;
		if (owned === undefined) return;
		owned.abandoned = true;
		this.#releaseNativeInitialPrompt(record);
	}

	/**
	 * Release this row's owned startup prompt file — at most once, and only when no
	 * child of its launch can still read it. It follows the same settlement facts as
	 * the hook artifacts: an abandoned launch (no child ever existed) or an actually
	 * exited child, never an unsettled owned Codex backend (the TUI's exit says
	 * nothing about the backend that carries the conversation), and never before a
	 * required owned reader positively settled. A child still starting or waiting on
	 * its provider's own trust prompt keeps the file. The lease itself removes only
	 * the exact file and root it staged, so nothing foreign is ever deleted.
	 */
	#releaseNativeInitialPrompt(record: ManagedInstance): void {
		const owned = record.nativeInitialPrompt;
		if (owned === undefined || owned.released) return;
		if (!owned.abandoned && (record.pty === undefined || !record.ptyExited)) return;
		if (ownsUnsettledCodexBackend(record)) return;
		owned.released = true;
		const settlement = owned.readerSettlement;
		const cleanup = (): void => {
			try {
				void Promise.resolve(owned.lease.cleanup()).catch(() => undefined);
			} catch {
				// The lease reports its own refusals; a cleanup failure is never a row failure.
			}
		};
		if (settlement !== undefined && !settlement.settled) {
			void settlement.confirmSettlement().then(
				(confirmed) => {
					if (confirmed) cleanup();
					// An unconfirmed settlement preserves the file instead of pretending.
				},
				() => undefined,
			);
			return;
		}
		cleanup();
	}

	/** The one call that actually removes this run's own staged files. */
	#cleanupNativeStatusLease(lease: NativeHookArtifactLease | NativeMcpArtifactLease): void {
		let cleanup: Promise<unknown>;
		try {
			cleanup = Promise.resolve(lease.cleanup());
		} catch {
			// The lease reports its own refusals; a cleanup failure is never a row failure.
			return;
		}
		const tracked: Promise<void> = cleanup.then(() => undefined, () => undefined).then(() => {
			this.#nativeStatusLeaseCleanups.delete(tracked);
		});
		this.#nativeStatusLeaseCleanups.add(tracked);
	}

	/**
	 * #1055: wait for every native status lease cleanup this manager started. Idempotent
	 * like the review-lane disposal wait: a round drops what it already awaited, so a
	 * cleanup that never settles its own handler cannot make this spin.
	 */
	async #awaitNativeStatusLeaseCleanups(): Promise<void> {
		while (this.#nativeStatusLeaseCleanups.size > 0) {
			const outstanding = [...this.#nativeStatusLeaseCleanups];
			await Promise.allSettled(outstanding);
			for (const settled of outstanding) this.#nativeStatusLeaseCleanups.delete(settled);
		}
	}

	/* --------------------------------------------------------------------- *
	 * The OWNED Codex backend of one hosted run (issue #277 owning-manager)  *
	 *                                                                        *
	 * Everything in this block is inert for a launch whose provider attached  *
	 * no owned plan — which is every Pi row, every Claude row, and every     *
	 * ordinary Codex row. Where it IS active it adds exactly one thing: this *
	 * manager becomes the owner of one backend process beside the row's TUI, *
	 * and it adds no provider patching, no replacement UI, no headless      *
	 * conversation, no shared-server adoption, no port scan, and no status   *
	 * claim of its own.                                                      *
	 * --------------------------------------------------------------------- */

	/**
	 * Create this row's owned Codex backend and RETAIN its lease on the record
	 * SYNCHRONOUSLY, before anything is awaited.
	 *
	 * That ordering is the contract: the backend child exists the moment the factory
	 * returns, so a lease kept only inside a pending promise would be a process this
	 * manager cannot stop. The factory's answer is validated against the identity this
	 * manager minted — same lease id, same generation, and the four lease members this
	 * module actually depends on — before any continuation is attached.
	 *
	 * A throw here happens before any backend of this run exists, so it is an ordinary
	 * preparation failure. It never falls back to the standalone descriptor: a TUI
	 * attached to nothing owned is the substitution this path refuses.
	 */
	#createOwnedCodexBackend(
		record: ManagedInstance,
		plan: NativeCodexOwnedLaunchPlan,
		run: OwnedNativeStatusRun | undefined,
		namedStartupTitle: string | undefined,
	): OwnedNativeCodexBackendResource {
		const factory = this.#ownedCodexBackendFactory;
		if (factory === undefined) {
			// The provider prepared an owned launch this host cannot honor. Refusing is
			// the only honest answer: no backend, no TUI, and no Pi or standalone fallback.
			throw new Error("session-host: this host has no owned Codex backend factory");
		}
		if (record.nativeCodexBackend !== undefined) {
			// One backend per row incarnation, always. A second one would be a process whose
			// endpoint this row's TUI is not attached to.
			throw new Error("session-host: this row already owns a Codex backend");
		}
		const generation = record.nativeCodexBackendGeneration ?? 0;
		record.nativeCodexBackendGeneration = generation + 1;
		const identity: OwnedCodexBackendLaunchIdentity = Object.freeze({ leaseId: randomUUID(), generation });
		const controller = new AbortController();
		let resolveCancel: () => void = () => undefined;
		const cancel = new Promise<void>((fulfill) => {
			resolveCancel = fulfill;
		});
		let resource: OwnedNativeCodexBackendResource | undefined;
		const lane = run?.reviewLane;
		const ownsLane = (): boolean => run !== undefined && lane !== undefined && !lane.retired
			&& lane.codexEvidencePrepared === true && run.reviewLane === lane
			&& !run.retired && record.nativeStatusRun === run
			&& record.backend === "codex" && run.backend === "codex"
			&& this.#records.get(record.id) === record && !record.stopAdmissionClosed
			&& !this.#stopping && !this.#disposed;
		const ownsLiveResource = (): boolean => ownsLane()
			&& resource !== undefined && record.nativeCodexBackend === resource
			&& resource.identity === identity && record.nativeCodexBackendGeneration === generation + 1
			&& resource.ready && !resource.retired && !resource.settled
			&& run?.activated === true && run.captureGeneration === record.nativeStatusObserverGeneration
			&& run.captureIncarnation === record.nativeCliIncarnation && run.capturePty === record.pty
			&& run.capturePty !== undefined && this.#nativeCliInputAdmissible(record, run.capturePty);
		const forwardGap = (sessionId: string, turnId?: string): void => {
			try {
				if (!ownsLiveResource() || lane === undefined || resource === undefined || ownedCodexBackendKnownEnded(resource)) return;
				const note = lane.handle.noteToolObservationGap;
				if (ownsLiveResource()) note?.call(lane.handle, sessionId, turnId);
			} catch {
				// Private review context is advisory; it cannot affect the backend or row.
			}
		};
		const rootToolEvidence: NativeCodexRootToolEvidenceSink | undefined = lane !== undefined && ownsLane() ? {
			managedServerName: this.#nativeMcpLane?.serverName,
			noteAcceptedUserSteer: (sessionId, turnId) => {
				if (ownsLiveResource() && resource && !ownedCodexBackendKnownEnded(resource)) {
					lane.handle.noteAcceptedUserSteer?.(sessionId, turnId);
				}
			},
			noteToolObservation: (observation) => {
				try {
					if (!ownsLiveResource() || resource === undefined || ownedCodexBackendKnownEnded(resource)) return;
					const { sessionId, turnId } = observation;
					try {
						const note = lane.handle.noteToolObservation;
						if (ownsLiveResource()) note?.call(lane.handle, observation);
					} catch {
						// The phase may never have reached the coordinator. Forward only its
						// scope, and re-check ownership in case the sink retired during delivery.
						forwardGap(sessionId, turnId);
					}
				} catch {
					// Private review context is advisory; it cannot affect the backend or row.
				}
			},
			noteEvidenceGap: (gap) => {
				try {
					const { sessionId, turnId, reason } = gap;
					if (sessionId === undefined) return; // Never guess a conversation.
					switch (reason) {
						case "provisional-overflow":
						case "provisional-terminal":
						case "provisional-superseded":
							// Never charge a provisional loss to whichever turn is open.
							if (turnId === undefined) return;
							break;
						case "turn-advanced":
						case "history-full":
						case "stream-unavailable":
						case "stream-closed":
						case "source-unproven":
						case "source-unreadable":
						case "frame-unproven":
						case "envelope-unproven":
						case "terminal-unproven":
						case "item-shape":
						case "pairing-mismatch":
						case "unmatched-completion":
						case "open-at-cutoff":
						case "terminal-without-cutoff":
						case "open-items-overflow":
						case "projector-error":
						case "sink-error":
							break;
						default:
							// Do not charge foreign material, retired turns, exact replay, or
							// work whose discard cannot be attributed to this binding.
							return;
					}
					forwardGap(sessionId, turnId);
				} catch {
					// As with observations, even a throwing optional method is contained.
				}
			},
		} : undefined;
		let created: unknown;
		try {
			const request: RelayedOwnedCodexBackendLaunchRequest = {
				identity,
				plan,
				...(run?.mcpLane?.codexContinuity === true ? { reconnectRecovery: true as const } : {}),
				...(rootToolEvidence === undefined ? {} : { rootToolEvidence }),
				signal: controller.signal,
				workspace: record.workspace,
				...(namedStartupTitle === undefined ? {} : {
					namedStartupTitle,
					noteNamedStartupMayHaveCreatedThread: (possible: boolean) => {
						if (resource !== undefined && record.nativeCodexBackend === resource) {
							if (possible) record.nativeNamedStartupMayHaveCreatedThread = true;
							else delete record.nativeNamedStartupMayHaveCreatedThread;
						}
					},
				}),
				...(record.nativeResumeConversationId === undefined
					? {}
					: { resumeConversationId: record.nativeResumeConversationId }),
			};
			created = factory(request);
		} catch {
			// The factory reports its own failure; no message, argument, or path of theirs
			// is ever carried into this row's state.
			throw new Error("session-host: the owned Codex backend factory produced no lease");
		}
		if (!isUsableOwnedCodexBackendLease(created, identity)) {
			throw new Error("session-host: the owned Codex backend factory produced an unusable lease");
		}
		const lease = created;
		const retained: OwnedNativeCodexBackendResource = {
			rowId: record.id,
			identity,
			lease,
			controller,
			cancel,
			resolveCancel,
			ready: false,
			settled: false,
			observationDelivered: false,
			retired: false,
		};
		resource = retained;
		// THE synchronous retention. From this statement until its settlement, this
		// backend is this row's resource, and every stop, removal, disposal, and failure
		// path below reaches it — including one whose readiness never arrives.
		record.nativeCodexBackend = retained;
		// Settlement is observed, never awaited: it is the only thing that may retire the
		// row's ownership claim, release this run's staged private files, and let the row
		// stop reporting a live process. A stop acknowledgement, a stream destroy, a
		// close, or a timeout can never take its place.
		void Promise.resolve(lease.settlement).then(
			() => this.#onOwnedCodexBackendSettled(record, retained),
			() => undefined,
		);
		return retained;
	}

	/**
	 * Await this row's owned backend's readiness, bounded by this manager's own
	 * shutdown notification exactly the way the launch provider is, and by this
	 * resource's own retirement.
	 *
	 * A backend that never prints its banner can therefore never hold the host away
	 * from stopping its existing children, and a row whose operator stopped it is answered
	 * now rather than whenever its backend happens to speak. When either wins, this
	 * resource is retired (which requests its exact owned termination) and the launch
	 * aborts; the readiness answer, whenever it comes, can then spawn nothing.
	 *
	 * A rejected readiness value is NOT settlement and never treated as abandonment: the
	 * backend child may outlive it, and the retained resource keeps the row's resources
	 * and liveness until the lease itself settles.
	 */
	async #awaitOwnedCodexBackendReady(
		record: ManagedInstance,
		resource: OwnedNativeCodexBackendResource,
		namedStartup: boolean,
	): Promise<OwnedCodexBackendReady> {
		const outcome = await Promise.race([
			Promise.resolve(resource.lease.readiness).then(
				(ready) => ({ kind: "ready" as const, ready }),
				() => ({ kind: "failed" as const }),
			),
			this.#awaitShutdownNotice().then(() => ({ kind: "aborted" as const })),
			resource.cancel.then(() => ({ kind: "stopped" as const })),
		]);
		if (outcome.kind === "aborted" || this.#stopping || this.#disposed) {
			this.#retireOwnedCodexBackend(resource);
			throw new Error("shutting down; native CLI launch aborted before any child existed");
		}
		if (outcome.kind === "stopped") {
			// A confirmed Stop of this row retired the resource while its readiness was still
			// pending. The retirement already asked for the exact owned termination; this
			// launch is over, and its row keeps the backend as unsettled owned work.
			this.#retireOwnedCodexBackend(resource);
			throw new Error("session-host: the row was stopped before its native CLI child existed");
		}
		if (outcome.kind !== "ready") {
			this.#retireOwnedCodexBackend(resource);
			throw new Error("session-host: the owned Codex backend did not become ready");
		}
		if (resource.retired || record.nativeCodexBackend !== resource || this.#records.get(record.id) !== record) {
			// A stop, removal, or replacement landed while readiness was pending. The
			// retirement that caused it already asked for the exact owned termination; this
			// late answer adopts nothing and reveals nothing.
			this.#retireOwnedCodexBackend(resource);
			throw new Error("session-host: the owned Codex backend is no longer this row's run");
		}
		if (resource.settled || ownedCodexBackendKnownEnded(resource)) {
			// The backend ended between its banner and this continuation: its own status now
			// reports a stop request, a witnessed exit, or a positive settlement. A TUI that
			// attaches to an endpoint that is already gone is the substitution this path
			// refuses, and an unsettled one stays retained and owned either way.
			this.#retireOwnedCodexBackend(resource);
			throw new Error("session-host: the owned Codex backend ended before its TUI could start");
		}
		const { ready } = outcome;
		const tuiRootFacts = ready.tuiRootFacts;
		let namedStartupConversationId: string | undefined;
		if (namedStartup) {
			// Only the exact lease's composite readiness carries this private receipt,
			// after native title readback and preparation socket closure. A bare backend
			// or generic ready shape cannot authorize the named TUI.
			const receipt = Object.getOwnPropertyDescriptor(ready, "namedStartupConversationId");
			if (receipt?.enumerable !== false || !isNativeConversationId(receipt.value)
				|| typeof tuiRootFacts?.current !== "function" || typeof tuiRootFacts?.watch !== "function") {
				throw new Error("session-host: the owned Codex backend did not prove named startup");
			}
			namedStartupConversationId = receipt.value;
		} else if (ready.namedStartupConversationId !== undefined) {
			throw new Error("session-host: unexpected Codex named startup receipt");
		}
		resource.ready = true;
		const identity = resource.identity;
		// The one observation source of this backend, minted once from this fulfilled
		// lease: its endpoint comes from this lease's own banner, and the bearer stays
		// reachable only through the accessor. Nothing here is stored on a view or a log.
		const source: NativeOwnedCodexBackendObservationSource = {
			leaseId: identity.leaseId,
			generation: identity.generation,
			endpoint: ready.endpoint,
			readObserverBearer: (): string => ready.readObserverBearer(),
			// Forwarded once, as the exact value this lease's readiness carried: a
			// bare backend lease simply has none, and the manager never invents one.
			...(tuiRootFacts === undefined ? {} : { tuiRootFacts }),
		};
		if (namedStartupConversationId !== undefined) {
			Object.defineProperty(source, "namedStartupConversationId", { value: namedStartupConversationId });
		}
		resource.observationSource = Object.freeze(source);
		if (record.nativeStatusRun?.reviewLane?.codexEvidencePrepared) {
			try {
				const reader = outcome.ready.tuiRootCallbackFacts;
				const read = reader?.reviewTurnSignal;
				if (typeof read === "function") resource.reviewTurnSignal = read.bind(reader);
				const readFacts = reader?.callbackFacts;
				if (typeof readFacts === "function") resource.reviewCallbackFacts = readFacts.bind(reader);
			} catch {
				// Without the owned proof, only the historical workspace path is available.
			}
		}
		this.#captureCodexCallbackFacts(record, resource, outcome.ready);
		return outcome.ready;
	}

	/* --------------------------------------------------------------------- *
	 * The OPTIONAL owned Codex callback sender of one run (#682)             *
	 *                                                                        *
	 * Inert for a manager built without `nativeCodexCallback`. It composes   *
	 * only the landed transport and composer over this run's exact retained  *
	 * lease and that lease's own callback root facts; it adds no listener,   *
	 * socket of its own, PTY write, approval reply, or retry.                *
	 * --------------------------------------------------------------------- */

	/**
	 * #682 (Codex callback): the trusted owner-only sender of one owned Codex row's
	 * canonical managed outcomes, or `undefined` when there is none right now. It
	 * exists only on a manager built with {@linkcode InstanceManagerOptions.nativeCodexCallback},
	 * only for the row's CURRENT run whose launch returned a verified supported
	 * version receipt (or, on the off-by-default candidate seam, a current owned
	 * backend handshake proof for that exact generation and root thread) and whose
	 * native MCP lane is kept and bound to a conversation
	 * on the exact ready owned backend, and only while that backend's callback facts
	 * name the same bound root thread. A successor run, lane, or lease must prove
	 * its own; a sender is never retargeted.
	 */
	nativeCodexCallbackSender(instanceId: string): NativeCodexCallbackSender | undefined {
		if (!this.#nativeCodexCallback) return undefined;
		const record = this.#records.get(instanceId);
		const run = record?.nativeStatusRun;
		const lane = run?.mcpLane;
		if (record === undefined || run === undefined || lane === undefined || record.backend !== "codex"
			|| !lane.requiresOwnedBackend) {
			return undefined;
		}
		const scope = this.#nativeMcpLaneCurrentScope(record, run, lane);
		if (scope === undefined) {
			return undefined;
		}
		// One sender per lane scope: an in-session successor root (#839) has its own.
		const existing = this.#codexCallbackSenders.get(scope);
		if (existing !== undefined) {
			return existing.isCurrent() ? existing : undefined;
		}
		const receipt = this.#codexCallbackVersions.get(run);
		// #682 candidate seam: only without a probe receipt, and pinned to the one
		// relay generation that proved it; a later generation never inherits it.
		const handshake = receipt === undefined ? this.#codexHandshakeVersion(run, lane) : undefined;
		const version = receipt ?? handshake?.version;
		const resource = lane.ownedBackend;
		if (version === undefined || resource === undefined) {
			return undefined;
		}
		const { conversationId } = scope;
		const reader = this.#codexCallbackFacts.get(resource);
		if (reader === undefined) return undefined;
		const readFacts = () => {
			try {
				return reader.callbackFacts();
			} catch {
				return null;
			}
		};
		// The first failing gate's diagnostic code, or `undefined` while every gate
		// holds. A stop is read last, so a stop code means nothing else is wrong.
		const blocked = (): string | undefined => {
			if (lane.revoked || lane.ownedBackend !== resource || this.#codexCallbackVersions.get(run) !== receipt
				|| this.#nativeMcpLaneCurrentScope(record, run, lane) !== scope) {
				return "sender-not-current";
			}
			if (handshake !== undefined
				&& this.#codexHandshakeVersion(run, lane, lane.codexContinuity === true ? undefined : handshake.runId)?.version !== handshake.version) {
				return "version-unproved";
			}
			const facts = readFacts();
			if (facts === null) return "facts-unavailable";
			if (facts.threadId !== conversationId) return "facts-thread-mismatch";
			// #911: an operator approval, elicitation, or tool input the provider is
			// still waiting on for this exact root (or whose closure this relay
			// generation cannot prove) admits no callback socket, dispatch, or write.
			// Only the TUI's own matched reply on the same relay generation re-arms
			// (a reconnect never closes earlier input); this blocks without touching
			// activity, display, or stop knowledge, and is re-proved at every write edge.
			if (!codexServerInputClear(reader, facts)) return "server-input-pending";
			if (lane.codexContinuity === true) {
				const selected = nativeCodexRootSelection(resource);
				if (selected?.connectionId !== facts.runId) return "connection-changed";
				if (facts.activity?.state !== "busy" && facts.activity?.state !== "idle") return "activity-unknown";
				// A recovered relay generation re-proves the workspace with its OWN
				// fresh root read: the retained conversation identity and the fresh
				// relay run id alone never re-arm a write. Its idle route also needs
				// that observer's current positive provider idle with no pending
				// input: the TUI's relay facts and the observer's read travel on
				// different sockets with no shared order.
				if (selected.connectionId !== scope.codexInitialConnection
					&& !this.#codexRecoveredWorkspaceProved(run, resource, conversationId, facts.runId,
						selected.selection, facts.activity.state === "idle")) {
					return "workspace-unproved";
				}
				// #1060: only the user's own interrupt request proves an intentional
				// stop. Any other stop, or an unknown one, blocks just the same.
				if (facts.userStop !== "none") {
					if (facts.userStop !== "stopped") return "stop-unknown";
					return codexUserInterruptProved(reader, facts) ? NATIVE_CALLBACK_USER_INTERRUPTED : "turn-interrupted";
				}
				return undefined;
			}
			return handshake === undefined || facts.runId === handshake.runId ? undefined : "connection-changed";
		};
		const isCurrent = (): boolean => blocked() === undefined;
		if (!isCurrent()) return undefined;
		const identity = resource.identity;
		const sender: NativeCodexCallbackSender = Object.freeze({
			conversationId,
			leaseId: identity.leaseId,
			generation: identity.generation,
			version,
			isCurrent,
			deliver: async (request: {
				readonly clientUserMessageId: string;
				readonly text: string;
				readonly signal?: AbortSignal;
				readonly extraCurrent?: () => boolean;
			}) => {
				const signal = request?.signal instanceof AbortSignal
					? AbortSignal.any([request.signal, lane.controller.signal])
					: lane.controller.signal;
				// The relay generation is read now and pinned for this attempt: a later
				// generation can only withdraw, and an in-session successor root (#839)
				// ends this sender's scope.
				const facts = isCurrent() ? readFacts() : null;
				if (facts === null) {
					return Object.freeze({ route: "precheck-declined" as const, reason: "not-current" as const, delivery: "not-delivered" as const });
				}
				const owned = Object.freeze({ threadId: conversationId, runId: facts.runId });
				return deliverNativeCodexManagedCallback({
					lease: resource.lease,
					owned,
					readFacts,
					// The final write fence: this exact lane, run, record, live PTY
					// incarnation, ready owned backend, receipt, and facts generation.
					isOwnedRunCurrent: () => {
						if (signal.aborted || !isCurrent()) return false;
						// #1020: a caller that supplies the optional per-delivery fence (peer
						// delivery re-checks the relay's human-question guard here) has it
						// re-read at this same final write edge; absence changes nothing.
						if (request?.extraCurrent !== undefined) {
							let extra = false;
							try {
								extra = request.extraCurrent() === true;
							} catch {
								extra = false;
							}
							if (!extra) return false;
						}
						const now = readFacts();
						return now !== null && now.runId === owned.runId;
					},
					attestation: Object.freeze({ expectedTurnSteer: true as const }),
					signal,
					clientUserMessageId: request?.clientUserMessageId,
					text: request?.text,
				});
			},
		});
		this.#codexCallbackSenders.set(scope, sender);
		this.#codexCallbackBlocked.set(sender, blocked);
		return sender;
	}

	/**
	 * Whether this run's own status observer positively matched the row's
	 * workspace for exactly this recovered relay generation and selection, with
	 * its live proof current (and, for the idle route, positive provider idle and
	 * no pending input). A throw, an absent observer, or an observer without the
	 * proof is no proof.
	 */
	#codexRecoveredWorkspaceProved(
		run: OwnedNativeStatusRun,
		resource: OwnedNativeCodexBackendResource,
		threadId: string,
		connectionId: string,
		selection: number,
		requireIdle: boolean,
	): boolean {
		const observer = run.observer;
		const source = resource.observationSource;
		if (observer === undefined || source === undefined || typeof observer.readOwnedCodexWorkspaceProof !== "function") {
			return false;
		}
		try {
			return observer.readOwnedCodexWorkspaceProof(source, threadId, connectionId, selection, requireIdle) === true;
		} catch {
			return false;
		}
	}

	/** Wait before the first write only, for this exact Codex owner's recovery. */
	async waitForManagedCodexCallbackSender(instanceId: string, conversationId: string, signal: AbortSignal): Promise<void> {
		const record = this.#records.get(instanceId);
		const run = record?.nativeStatusRun;
		const lane = run?.mcpLane;
		const scope = lane?.scope;
		const resource = lane?.ownedBackend;
		if (record === undefined || run === undefined || lane?.codexContinuity !== true
			|| scope?.conversationId !== conversationId || resource === undefined) return;
		const current = nativeCodexRootSelection(resource);
		if (!nativeMcpCodexRootReconnecting(resource) && (current?.threadId !== conversationId
			|| current.connectionId === scope.codexInitialConnection)) return;
		const deadline = performance.now() + CLAUDE_MCP_HANDOFF_MS;
		while (!signal.aborted && performance.now() < deadline && this.#nativeMcpOwnerScopeCurrent(record, run, lane, scope)) {
			if (this.nativeCodexCallbackSender(instanceId) !== undefined) return;
			await delay(25, undefined, { signal, ref: false }).catch(() => undefined);
		}
	}

	/**
	 * #822: a diagnostic label for why {@linkcode nativeCodexCallbackSender} has no
	 * current sender for this row right now, or `undefined` when nothing below
	 * fails. Labels only: it re-reads the same in-memory facts in a fixed order and
	 * names the first one that fails. It is never consulted as a fence, mints no
	 * sender, and changes nothing.
	 */
	nativeCodexCallbackSenderLoss(instanceId: string): NativeCallbackSenderLoss | undefined {
		if (!this.#nativeCodexCallback) return { reason: "callback-disabled" };
		const record = this.#records.get(instanceId);
		if (record === undefined) return { reason: "row-unknown" };
		const run = record.nativeStatusRun;
		if (run === undefined) return { reason: "no-run" };
		const lane = run.mcpLane;
		if (lane === undefined) return { reason: "no-lane" };
		if (record.backend !== "codex" || !lane.requiresOwnedBackend) return { reason: "not-owned-codex" };
		if (lane.revoked) return { reason: "lane-revoked" };
		if (!this.#nativeMcpLaneRunFencesHold(record, run, lane)) {
			const resource = lane.ownedBackend;
			if (resource !== undefined && nativeMcpCodexRootWithdrawn(resource)) return { reason: "root-withdrawn" };
			if (resource === undefined || record.nativeCodexBackend !== resource || !nativeMcpOwnedBackendLive(resource)) {
				return { reason: "backend-not-live" };
			}
			return { reason: "run-not-current" };
		}
		if (lane.clear !== undefined) return { reason: "clear-pending" };
		const scope = lane.scope;
		if (scope === undefined) return { reason: "unbound" };
		if (scope.ended) return { reason: lane.codexSuccessor !== undefined ? "successor-root" : "scope-ended" };
		if (record.nativeConversationLive !== true) return { reason: "conversation-not-live" };
		if (record.nativeConversationId !== scope.conversationId) return { reason: "conversation-changed" };
		if (scope.connection !== undefined && this.#nativeMcpLiveConnection(lane) !== scope.connection) {
			return { reason: "connection-changed" };
		}
		const resource = lane.ownedBackend;
		const reader = resource === undefined ? undefined : this.#codexCallbackFacts.get(resource);
		if (reader === undefined) return { reason: "no-callback-facts" };
		let facts: ReturnType<NativeCodexTuiRootCallbackFactsReader["callbackFacts"]> | null;
		try {
			facts = reader.callbackFacts();
		} catch {
			facts = null;
		}
		if (facts === null) return { reason: "facts-unavailable" };
		if (facts.threadId !== scope.conversationId) return { reason: "facts-thread-mismatch" };
		if (!codexServerInputClear(reader, facts)) return { reason: "server-input-pending" };
		const existing = this.#codexCallbackSenders.get(scope);
		if (existing === undefined) {
			return this.#codexCallbackVersions.get(run) === undefined ? { reason: "version-unverified" } : undefined;
		}
		const blocked = this.#codexCallbackBlocked.get(existing);
		const reason = blocked === undefined ? "sender-not-current" : blocked();
		return reason === undefined ? undefined : { reason };
	}

	/**
	 * #682 (Codex callback): keep this run's verified receipt only beside the MCP lane
	 * the same outcome kept (applied first) and an owned plan; anything else keeps
	 * nothing, so no sender can exist for the run.
	 */
	#applyCodexCallbackOutcome(run: OwnedNativeStatusRun | undefined, descriptor: unknown): void {
		if (!this.#nativeCodexCallback || run === undefined || run.retired || run.backend !== "codex") return;
		const version = readCodexCallbackCompatibilityVersion(descriptor);
		const lane = run.mcpLane;
		if (lane === undefined || lane.revoked || !lane.requiresOwnedBackend
			|| readNativeCodexOwnedPlan(descriptor).state !== "plan") {
			return;
		}
		if (version !== undefined) {
			this.#codexCallbackVersions.set(run, version);
			return;
		}
		// #682 candidate seam (off unless the host opted in): a platform-only
		// decline admits the run to a LATER handshake proof, nothing more.
		if (this.#nativeCodexCallbackHandshakeVersion && isCodexCallbackPlatformDeclined(descriptor)) {
			this.#codexCallbackHandshakeRuns.add(run);
		}
	}

	/** #682 (Codex callback): the ready lease's own callback facts reader, once, when it carries one. */
	#captureCodexCallbackFacts(record: ManagedInstance, resource: OwnedNativeCodexBackendResource, ready: OwnedCodexBackendReady): void {
		if (!this.#nativeCodexCallback || ready.tuiRootFacts === undefined) return;
		try {
			const reader: unknown = ready.tuiRootCallbackFacts;
			if (typeof reader === "object" && reader !== null
				&& typeof (reader as Partial<NativeCodexTuiRootCallbackFactsReader>).callbackFacts === "function") {
				const facts = reader as NativeCodexTuiRootCallbackFactsReader;
				this.#codexCallbackFacts.set(resource, facts);
				// #1060: the user continuing a stopped conversation is a row change, so
				// the owner re-reads its callback state at once. Nothing is sent.
				facts.onCallbackStopCleared?.(() => {
					if (this.#records.get(record.id) === record && record.nativeCodexBackend === resource) this.#safeChanged(record.id);
				});
			}
		} catch {
			// No reader, no sender.
		}
	}

	/**
	 * Request this row's owned backend's exact owned termination, once.
	 *
	 * Retirement is a stop INTENT, never a settlement: the record stays on the row with
	 * `settled` false until the lease's own positive settlement arrives, so the row keeps
	 * reporting a live process, keeps refusing removal, and keeps its staged private
	 * files. Both routes below are idempotent by contract, and neither ever signals a
	 * pid, scans a process name, or touches another row's child.
	 */
	#retireOwnedCodexBackend(resource: OwnedNativeCodexBackendResource | undefined): void {
		if (resource === undefined || resource.retired) {
			return;
		}
		resource.retired = true;
		// A launch waiting on this backend's banner stops waiting here, so a stopped row is
		// answered even if its backend never prints anything and never settles.
		try {
			resource.resolveCancel();
		} catch {
			// A resolver failure cannot leave the lease unrequested; the calls below are the
			// authoritative stop either way.
		}
		try {
			resource.controller.abort();
		} catch {
			// An accessor failure cannot leave the lease unrequested; the call below is the
			// authoritative stop and the record stays unsettled either way.
		}
		try {
			resource.lease.requestStop();
		} catch {
			// A failed stop request is not a gone process: ownership and barriers stay held.
		}
	}

	/**
	 * This row's owned backend positively settled. It is the only place `settled` is
	 * ever set, and it never claims anything about the TUI: a backend that settled while
	 * its row's PTY is still live leaves that row live, and the row's own exit stays the
	 * only witness of the TUI's end.
	 *
	 * Settlement also retires the resource: a lease that has finished is not a capability
	 * this manager may still build a TUI on, so a readiness answer that arrives afterwards
	 * is refused by the same fence every other stale continuation is.
	 */
	#onOwnedCodexBackendSettled(record: ManagedInstance, resource: OwnedNativeCodexBackendResource): void {
		if (resource.settled) {
			return;
		}
		resource.settled = true;
		// #903: a settled backend is no longer a capability this row can prove a live name
		// scope on, so any peer selection token minted for it is withdrawn here, BEFORE the
		// ordinary notice this path already sends carries the row's new shape.
		if (record.nativeNameSelectionScope?.resource === resource) {
			this.#nativeNameSelectionToken(record, undefined);
		}
		this.#retireOwnedCodexBackend(resource);
		// A Codex MCP lane carried by this backend ends with it (#682). The row's
		// retained status identity is untouched; only the lane is revoked.
		const lane = record.nativeStatusRun?.mcpLane;
		if (lane !== undefined && lane.requiresOwnedBackend
			&& (lane.ownedBackend ?? record.nativeCodexBackend) === resource) {
			this.#revokeNativeMcpLane(lane);
		}
		// The backend is one of the children this launch was told to give its hook files
		// to, so its settlement is what can finally make that release safe.
		this.#releaseNativeStatusArtifacts(record, record.nativeStatusRun);
		this.#releaseNativeInitialPrompt(record);
		if (this.#records.get(record.id) === record) {
			if (this.#disposed && record.nativeCodexBackend === resource
				&& (record.pty === undefined || record.ptyExited)) {
				// Disposal deliberately preserved this row's registration and terminal surface
				// while either of its two processes was unsettled. A TUI that already exited can
				// never come back to finish that teardown, so this settlement — the last
				// outstanding proof — completes the deferred per-row cleanup instead of retaining
				// a terminal surface, its buffers, and its subscriptions for the rest of the
				// process. A still-live TUI is left entirely alone: its own exit owns that.
				this.#releaseRegistration(record);
				try {
					record.surface?.dispose();
				} catch {
					// Contained, exactly as on the late PTY-exit path.
				}
				record.surface = undefined;
			}
			this.#safeChanged(record.id);
		}
	}

	/**
	 * Offer this run's backend facts to this run's own observer, once.
	 *
	 * Every fence is re-proved at delivery: the run is this row's current, unretired,
	 * activated run with its capture bound to the live handle; the backend is this row's
	 * current, unretired, ready resource; and the delivery has not happened before. A
	 * source that arrives late is offered the same single delivery only while all of that
	 * is still true, so an old callback can never adopt a lease it did not run with.
	 *
	 * A throw retires the OBSERVATION path only — never the backend, its child, or its
	 * artifacts — and the observer's own message is never read or reported.
	 */
	#deliverOwnedCodexBackendObservation(
		record: ManagedInstance,
		run: OwnedNativeStatusRun | undefined,
		resource: OwnedNativeCodexBackendResource | undefined,
	): void {
		if (resource === undefined || resource.observationDelivered) {
			return;
		}
		if (run === undefined || run.retired || record.nativeStatusRun !== run) {
			return;
		}
		if (!run.activated || run.capture === undefined) {
			// Before the capture is bound to the exact live PTY and incarnation, a source has
			// nothing to qualify, so it is offered nothing.
			return;
		}
		if (run.capturePty === undefined
			|| run.captureIncarnation === undefined
			|| run.captureGeneration === undefined
			|| run.captureGeneration !== record.nativeStatusObserverGeneration
			|| run.captureIncarnation !== record.nativeCliIncarnation
			|| !this.#nativeCliInputAdmissible(record, run.capturePty)) {
			// The capture this run was activated against is no longer CURRENT, which is a
			// weaker claim than "a capture object exists". An accepted invalidation retires
			// this capture's observer generation and leaves the handle in place, and a
			// replaced incarnation, a stopping row, or a closed admission retires it the same
			// way. A retired capture is never a reason to hand a source a live private
			// capability, and nothing is submitted here to find out — the same fences
			// #submitNativeCliStatus applies to real observations, applied without one.
			return;
		}
		if (resource.retired || !resource.ready || record.nativeCodexBackend !== resource) {
			return;
		}
		if (resource.settled || ownedCodexBackendKnownEnded(resource)) {
			// A backend that was stopped, exited, or settled is not a live capability, however
			// long this row's TUI keeps running. A source that arrives that late is offered
			// nothing rather than the credentials of an endpoint that is already gone.
			return;
		}
		if (this.#records.get(record.id) !== record) {
			return;
		}
		const observer = run.observer;
		if (observer === undefined || typeof observer.observeOwnedCodexBackend !== "function") {
			return;
		}
		const source = resource.observationSource;
		if (source === undefined) {
			return;
		}
		resource.observationDelivered = true;
		try {
			observer.observeOwnedCodexBackend(source);
		} catch {
			// The observer's own failure retires its callbacks, exactly as a throwing hook
			// callback does; the backend resource and its ownership are untouched.
			this.#retireNativeStatusObserver(record, run);
		}
	}

	/**
	 * The ONE route a captured hosted provider TEXT copy can take, shared by the
	 * surface's OSC 52 sink and this run's capture seam. A hosted Pi row's captured
	 * copy has its own sibling route in {@linkcode #submitPiCopy}.
	 *
	 * Everything is re-proved here, at delivery time: the payload is re-validated as
	 * normalized text; the row is still the current record holding this exact live,
	 * unexited, un-stopping PTY under this exact incarnation key; and a recipient
	 * exists at all. The recipient is frozen from the row's last accepted input, so
	 * input that arrives after this copy was accepted never retargets it — and a
	 * recipient that is no longer eligible delivers nothing. There is never a
	 * broadcast, never an owner-local fallback for a viewer-routed copy, never a
	 * sibling viewer, and never a queue or retry.
	 */
	#submitNativeCliCopy(
		record: ManagedInstance,
		pty: InstancePty,
		incarnation: Buffer | undefined,
		encoded: string,
	): boolean {
		if (!isNativeCliCopyEncoded(encoded)) {
			return false;
		}
		const backend = record.backend;
		if (!isNativeCliBackend(backend)
			|| incarnation === undefined
			|| record.nativeCliIncarnation !== incarnation
			|| !this.#nativeCliInputAdmissible(record, pty)) {
			return false;
		}
		// Frozen at acceptance: this snapshot is the whole recipient decision.
		const controller = record.lastInputController;
		if (controller === undefined) {
			// No known origin on this incarnation: nothing is forwarded, and nothing
			// falls back to the owner or to another surface.
			return false;
		}
		const event: NativeCliClipboardEvent = Object.freeze({ kind: "copy" as const, encoded, backend });
		if (controller.kind === "local") {
			return this.#forwardNativeCliLocalCopy(record, event);
		}
		return this.#forwardNativeCliViewerCopy(record, controller, event);
	}

	/**
	 * The ONE route a captured hosted Pi TEXT copy can take. Pi emits its own OSC 52
	 * copy sequence (the launcher's `PI_CLIPBOARD_OSC52=1` capture mode makes it do
	 * so even when its local OS clipboard write succeeded), and THIS host parses it
	 * on the row's own terminal surface — there is no in-child bridge, capsule,
	 * sequence counter, or child-side origin claim involved.
	 *
	 * Everything is re-proved here, at delivery time, exactly as a hosted provider
	 * copy does: the payload is re-validated as normalized text; the row is still the
	 * current record holding this exact live, unexited, un-stopping PTY under its own
	 * unreleased status registration; a current native conversation exists to
	 * attribute the copy to; and a recipient exists at all. The recipient is frozen
	 * from the row's last accepted input, so input that arrives after this copy was
	 * accepted never retargets it, and a recipient that is no longer eligible delivers
	 * nothing. `local` goes to the host's unchanged owner-local Pi route under the
	 * unchanged live-row/current-registration/current-tuple fence; `viewer` goes to
	 * exactly the one viewer whose conversation-scope token this row last accepted
	 * input from, after that token re-verifies against the CURRENT facts. A STARTUP
	 * token names no conversation and delivers nothing. There is never a broadcast,
	 * never an owner-local fallback for a viewer-routed copy, never a sibling viewer,
	 * and never a queue or retry.
	 */
	#submitPiCopy(
		record: ManagedInstance,
		pty: InstancePty,
		encoded: string,
	): boolean {
		if (!isNativeCliCopyEncoded(encoded)) {
			return false;
		}
		if (!this.#hostInputAdmissible(record, pty)) {
			return false;
		}
		const registration = record.registration;
		if (registration === undefined || record.registrationReleased) {
			return false;
		}
		const native = record.nativeSession;
		if (native === null) {
			// No current native conversation means no attributable source session.
			return false;
		}
		// Frozen at acceptance: this snapshot is the whole recipient decision.
		const controller = record.lastInputController;
		if (controller === undefined) {
			// No known origin on this row: nothing is forwarded, and nothing falls back
			// to the owner or to another surface.
			return false;
		}
		const event: NativeClipboardEvent = Object.freeze({
			kind: "copy" as const,
			encoded,
			sessionId: native.sessionId,
			sessionEpoch: native.epoch,
		});
		if (controller.kind === "local") {
			this.#forwardNativeClipboard(record, registration, event);
			return true;
		}
		if (controller.scope !== "conversation") {
			// A provider-family or startup-family token never names a Pi conversation
			// copy destination.
			return false;
		}
		return this.#forwardViewerNativeClipboard(record, registration, controller, event);
	}

	/**
	 * Owner-local hosted provider copy route. The manager holds no terminal and makes
	 * no display claim: it hands the copy to the host's separate owner-local route,
	 * which owes its own live-row, focus, and actual-coverage proof. Absent that route
	 * there is no delivery and no substitute.
	 */
	#forwardNativeCliLocalCopy(record: ManagedInstance, event: NativeCliClipboardEvent): boolean {
		const forward = this.#onNativeCliClipboard;
		if (forward === undefined) {
			return false;
		}
		try {
			forward(record.id, event);
		} catch {
			// The host's own route contains its failures; a refusal cannot break a row.
		}
		return true;
	}

	/**
	 * Route one captured copy to the ONE viewer this manager last accepted input from
	 * on this incarnation, and to nobody else.
	 *
	 * The stored token is only a lookup commitment: delivery happens only after the
	 * viewer record is re-read and its CURRENT facts re-verify that exact token under
	 * this incarnation's private key, the viewer still displays this exact row, and it
	 * still carries its own copy sink. A retired viewer, a viewer now showing another
	 * row, a viewer revision, a geometry or backend change, a replacement child, a
	 * released row, or a missing sink delivers nothing — quietly, with no sibling,
	 * owner-local, broadcast, or retry.
	 */
	#forwardNativeCliViewerCopy(
		record: ManagedInstance,
		controller: {
			readonly kind: "viewer";
			readonly viewerId: string;
			readonly sourceToken: string;
			readonly ordinal: number;
		},
		event: NativeCliClipboardEvent,
	): boolean {
		const viewer = this.#viewers.get(controller.viewerId);
		if (viewer === undefined || viewer.sessionId !== record.id) {
			return false;
		}
		const sink = viewer.nativeClipboardSink;
		if (sink === undefined) {
			return false;
		}
		const incarnation = record.nativeCliIncarnation;
		const facts = this.#viewerNativeCliScopeFacts(viewer, record);
		if (incarnation === undefined || facts === undefined
			|| !verifyNativeViewerNativeCliScopeToken(incarnation, controller.sourceToken, facts)) {
			return false;
		}
		const receipt: NativeViewerNativeCliClipboardReceipt = Object.freeze({
			source: Object.freeze({
				hostRunId: facts.hostRunId,
				viewerId: facts.viewerId,
				viewerRevision: facts.viewerRevision,
				rowId: facts.rowId,
				phase: NATIVE_CLI_INPUT_PHASE,
				backend: facts.backend,
				geometry: Object.freeze({
					cols: facts.cols,
					rows: facts.rows,
					revision: facts.geometryRevision,
				}),
				sourceToken: controller.sourceToken,
			}),
			event,
			dispatchId: controller.ordinal,
		});
		try {
			sink(receipt);
		} catch {
			// A viewer's own refusal cannot break a row or escape into the parser.
		}
		return true;
	}

	/**
	 * The immutable facts one viewer's scope commits to, read from the CURRENT
	 * record. Undefined when a fact is missing (no run identity, no sink, no
	 * registration, or no current native conversation).
	 */
	#viewerScopeFacts(
		viewer: ManagedViewer,
		record: ManagedInstance,
		registration: InstanceStatusRegistration,
	): NativeViewerScopeFacts | undefined {
		const hostRunId = viewer.hostRunId;
		const native = record.nativeSession;
		if (hostRunId === undefined || viewer.nativeClipboardSink === undefined || native === null) {
			return undefined;
		}
		return Object.freeze({
			hostRunId,
			viewerId: viewer.id,
			viewerRevision: viewer.revision,
			rowId: record.id,
			registrationIdentity: registration.bootstrap.instanceId,
			registrationGeneration: registration.bootstrap.generation,
			nativeSessionId: native.sessionId,
			nativeSessionEpoch: native.epoch,
			cols: record.cols,
			rows: record.rows,
			geometryRevision: record.geometryRevision,
		});
	}

	/**
	 * Mint one viewer's current input source with its scope token, or undefined when
	 * the current facts cannot be described. The token is derived from this
	 * registration's own existing bootstrap key — no new secret, no new state.
	 */
	#viewerInputSource(
		viewer: ManagedViewer,
		record: ManagedInstance,
		registration: InstanceStatusRegistration,
	): NativeViewerInputSource | undefined {
		const facts = this.#viewerScopeFacts(viewer, record, registration);
		if (facts === undefined) {
			return undefined;
		}
		const sourceToken = mintNativeViewerScopeToken(registration.bootstrap, facts);
		if (sourceToken === undefined) {
			return undefined;
		}
		return this.#viewerInputSourceFromFacts(facts, sourceToken);
	}

	/** Owned, frozen description of already-verified scope facts. */
	#viewerInputSourceFromFacts(facts: NativeViewerScopeFacts, sourceToken: string): NativeViewerInputSource {
		return Object.freeze({
			hostRunId: facts.hostRunId,
			viewerId: facts.viewerId,
			viewerRevision: facts.viewerRevision,
			rowId: facts.rowId,
			nativeSession: Object.freeze({
				sessionId: facts.nativeSessionId,
				epoch: facts.nativeSessionEpoch,
			}),
			geometry: Object.freeze({
				cols: facts.cols,
				rows: facts.rows,
				revision: facts.geometryRevision,
			}),
			registrationIdentity: facts.registrationIdentity,
			registrationGeneration: facts.registrationGeneration,
			sourceToken,
		});
	}

	/**
	 * Mint one viewer's current STARTUP input source, or undefined when the facts
	 * cannot be described. Its token is minted in the separate `nvst1` startup
	 * domain from this registration's own existing bootstrap key and commits to the
	 * same run, viewer and revision, row, registration and generation, and canonical
	 * geometry and revision — with no conversation field at all.
	 */
	#viewerStartupInputSource(
		viewer: ManagedViewer,
		record: ManagedInstance,
		registration: InstanceStatusRegistration,
	): NativeViewerStartupInputSource | undefined {
		const facts = this.#viewerStartupScopeFacts(viewer, record, registration);
		if (facts === undefined) {
			return undefined;
		}
		const sourceToken = mintNativeViewerStartupScopeToken(registration.bootstrap, facts);
		if (sourceToken === undefined) {
			return undefined;
		}
		return Object.freeze({
			hostRunId: facts.hostRunId,
			viewerId: facts.viewerId,
			viewerRevision: facts.viewerRevision,
			rowId: facts.rowId,
			phase: "startup" as const,
			geometry: Object.freeze({
				cols: facts.cols,
				rows: facts.rows,
				revision: facts.geometryRevision,
			}),
			registrationIdentity: facts.registrationIdentity,
			registrationGeneration: facts.registrationGeneration,
			sourceToken,
		});
	}

	/**
	 * The immutable facts one viewer's STARTUP scope commits to, read from the
	 * CURRENT record: run, viewer and revision, row, exact registration and
	 * generation, and canonical geometry and revision — and no conversation field.
	 * Undefined when a fact is missing (no run identity or no copy destination).
	 */
	#viewerStartupScopeFacts(
		viewer: ManagedViewer,
		record: ManagedInstance,
		registration: InstanceStatusRegistration,
	): NativeViewerStartupScopeFacts | undefined {
		const hostRunId = viewer.hostRunId;
		if (hostRunId === undefined || viewer.nativeClipboardSink === undefined) {
			return undefined;
		}
		return Object.freeze({
			hostRunId,
			viewerId: viewer.id,
			viewerRevision: viewer.revision,
			rowId: record.id,
			registrationIdentity: registration.bootstrap.instanceId,
			registrationGeneration: registration.bootstrap.generation,
			cols: record.cols,
			rows: record.rows,
			geometryRevision: record.geometryRevision,
		});
	}

	/**
	 * End this registration's startup phase for good. `notify` publishes a change so
	 * a published startup source is replaced at a genuine boundary even when no
	 * other row fact moved; callers that already publish a change pass `false`.
	 */
	#closeStartupInput(record: ManagedInstance, notify: boolean): void {
		if (!record.startupInputOpen) return;
		record.startupInputOpen = false;
		if (notify && this.#records.get(record.id) === record) this.#safeChanged(record.id);
	}

	/**
	 * Recompute one row's canonical geometry from its viewers. Columns and rows
	 * take their own minimum (100x40 and 80x50 give 80x40), and a row with no
	 * contributing viewer is left exactly as it is.
	 */
	#recomputeViewerGeometry(sessionId: string): void {
		const record = this.#records.get(sessionId);
		if (!isViewableRow(record)) {
			return;
		}
		let cols: number | undefined;
		let rows: number | undefined;
		for (const viewer of this.#viewers.values()) {
			if (viewer.sessionId !== sessionId || viewer.cols === undefined || viewer.rows === undefined) {
				continue;
			}
			if (cols === undefined || viewer.cols < cols) cols = viewer.cols;
			if (rows === undefined || viewer.rows < rows) rows = viewer.rows;
		}
		if (cols === undefined || rows === undefined) {
			return;
		}
		this.#applyGeometry(record as ManagedInstance, cols, rows);
	}

	/**
	 * Apply one row's canonical geometry to its own PTY and surface. Failures are
	 * contained on this row exactly as a host-wide resize contains them.
	 */
	#applyGeometry(record: ManagedInstance, cols: number, rows: number): boolean {
		if (record.cols === cols && record.rows === rows) {
			return false;
		}
		const pty = record.pty;
		if (pty && !record.ptyExited) {
			try {
				pty.resize(cols, rows);
			} catch {
				this.#failRunningInstance(record, "ptyResize");
				return false;
			}
		}
		record.cols = cols;
		record.rows = rows;
		record.geometryRevision += 1;
		if (record.surface) {
			try {
				record.surface.resize(cols, rows);
			} catch {
				this.#failRunningInstance(record, "surfaceResize");
			}
		}
		return true;
	}

	/**
	 * End every surface's participation in one row that can no longer be
	 * displayed (its child exited, the row was removed, or the manager disposed).
	 * The revision bump makes an in-flight writer for the old view stale, and
	 * viewer ids are never reused, so nothing can resurrect the finished view.
	 */
	#retireViewerTargets(sessionId: string): void {
		for (const viewer of this.#viewers.values()) {
			if (viewer.sessionId !== sessionId) continue;
			viewer.sessionId = undefined;
			viewer.revision += 1;
		}
	}

	/** True when the manager still owns at least one child handle not known exited. */
	hasLiveProcesses(): boolean {
		for (const record of this.#records.values()) {
			if (record.pty && !record.ptyExited) {
				return true;
			}
			// An owned backend this manager started is its own process: a row whose TUI has
			// exited but whose backend has not settled is still owned work, never "gone".
			if (ownsUnsettledCodexBackend(record)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Bounded graceful shutdown of every owned child: authenticated public
	 * native shutdown when available, POSIX SIGTERM fallback, and bounded
	 * forced escalation on the same owned handle only, honest
	 * forced/remaining tracking. No global process scans, no arbitrary group
	 * kills, no adopted-descendant cleanup: remaining handles keep their
	 * admission and are released only by their own confirmed exit event.
	 */
	async shutdown(options?: ShutdownOptions): Promise<ShutdownResult> {
		if (this.#disposed) {
			return {
				forcedIds: [...this.#records.values()]
					.filter((record) => (record.pty && record.sigkillSent) || ownedCodexBackendForceEscalationAttempted(record.nativeCodexBackend))
					.map((record) => record.id),
				// Same truth as the live pass below: a row whose owned backend has not
				// settled still owns that process, whether or not its TUI ever existed.
				remainingIds: [...this.#records.values()]
					.filter((record) => (record.pty && !record.ptyExited)
						|| ownsUnsettledCodexBackend(record))
					.map((record) => record.id),
			};
		}
		const graceMs = options?.graceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
		const killMs = options?.killMs ?? DEFAULT_SHUTDOWN_KILL_MS;
		validateShutdownMs(graceMs, "graceMs");
		validateShutdownMs(killMs, "killMs");
		this.#stopping = true;
		// An in-flight pre-spawn wait (a native CLI launch provider) stops waiting
		// here, so a provider that never answers cannot postpone this stop ladder.
		this.#publishShutdownNotice();
		// A stopping manager admits no startup input again, in any row.
		for (const record of this.#records.values()) this.#closeStartupInput(record, false);
		// Late async creates settle or abort here; none can spawn after stop.
		await Promise.allSettled([...this.#inflightCreates]);
		return this.#stopOwnedProcesses(graceMs, killMs);
	}

	/**
	 * Idempotent graceful cleanup then owned resource disposal: stops any
	 * owned child never signaled before (default windows). Exited rows release
	 * their status registrations and terminal surfaces; rows whose child never
	 * confirmed exit retain both, keep lifecycle 'alive', and hold their setup
	 * admission until their own exit event fires. Native/session files and
	 * unknown files are never touched by this module.
	 */
	async dispose(): Promise<void> {
		// The tracked promise is always checked first: disposal may already be
		// running past its owned-resource cleanup and into the #666 reader
		// confirmation, and a concurrent or later caller must observe that same
		// outcome — including its rejection — rather than an early "already
		// disposed" success while the required cleanup is unconfirmed.
		if (this.#disposePromise) {
			await this.#disposePromise;
			return;
		}
		if (this.#disposed) {
			return;
		}
		this.#disposePromise = this.#runDispose();
		await this.#disposePromise;
	}

	async #runDispose(): Promise<void> {
		this.#stopping = true;
		// Same abort as shutdown(): disposal never waits on an unresolved provider.
		this.#publishShutdownNotice();
		for (const record of this.#records.values()) this.#closeStartupInput(record, false);
		await Promise.allSettled([...this.#inflightCreates]);
		try {
			await this.#stopOwnedProcesses(DEFAULT_SHUTDOWN_GRACE_MS, DEFAULT_SHUTDOWN_KILL_MS);
		} catch {
			// Contained: disposal proceeds with owned resource cleanup below.
		}
		this.#disposed = true;
		this.#releaseNativeMcpLaneActivity();
		// No surface survives this host's manager: every viewer fact is dropped.
		this.#viewers.clear();
		for (const record of this.#records.values()) {
			// Every OPTIONAL native status source this host armed is retired here, live
			// child or not: no observer, registration, or capture outlives the manager that
			// created it. Files staged for a child that has NOT settled are deliberately
			// preserved — an uncertain ownership chain is never cleaned as if it had
			// finished — and the retained exit listener releases them if it ever does.
			this.#retireNativeStatusRun(record.nativeStatusRun);
			// An owned backend process goes the same way: its exact owned termination is
			// requested now, and an unsettled one keeps its record, its files, and this row's
			// liveness until it settles on its own.
			this.#retireOwnedCodexBackend(record.nativeCodexBackend);
			record.callbackDelivery = undefined;
			record.callbackDeliveryScope = undefined;
			record.busy = null;
			record.pendingInput = null;
			record.inputSurface = false;
			record.backgroundTasks = null;
			record.backgroundShells = null;
			record.activeTasks = null;
			record.activeShells = null;
			record.activity = [];
			this.#logStatus(record, "shutdown");
			this.#disposeDataListener(record);
			if ((record.pty && !record.ptyExited) || ownsUnsettledCodexBackend(record)) {
				// Preserve existing teardown for a live PTY or an unsettled Codex backend.
				continue;
			}
			this.#releaseRegistration(record);
			try {
				record.surface?.dispose();
			} catch {
				// Each surface is independently owned; keep disposing siblings.
			}
			record.surface = undefined;
		}
		// Exit and read-error listeners of never-settled children stay attached:
		// they release registration, surface, and admission on a late exit and
		// keep the pinned native stream's unexpected errors contained.
		// #736: every review-lane disposal this manager started, and the private directory
		// removal each one schedules, settles before disposal reports done. A lane whose
		// coordinator never answers is a disposal that never completes, so this wait is
		// reached only after every owned process is already stopped, and a rejected
		// disposal is contained: a lane's own failure never becomes a cleanup failure this
		// host reports as anything but what it is.
		await this.#awaitNativeReviewLaneDisposals();
		// #1055: every staged native status lease's cleanup this manager started settles
		// before disposal reports done. A lease cleanup reports its own refusals, so a
		// rejected one is contained here exactly as a review-lane disposal is.
		await this.#awaitNativeStatusLeaseCleanups();
		// #666: finally, every owned Windows ConPTY reader whose handle exited must
		// have positively settled. An unconfirmed release rejects disposal, which the
		// host reports as a cleanup failure.
		try {
			await this.#confirmOwnedConptyReaders();
		} finally {
			// #1055: a lease cleanup gated on its reader's settlement starts only once
			// that reader confirms, so wait again for any the confirmation released.
			await this.#awaitNativeStatusLeaseCleanups();
		}
	}

	/**
	 * Require positive settlement of every owned Windows ConPTY reader released by
	 * the default PTY factory's adapter (#666) once that exact handle's own exit
	 * event made the release due. Cleanup follows the exit only: a pending handle
	 * that never exited owes no release here, but adapter failures remain failures.
	 * A POSIX row or an injected custom/fake PTY has no owned addon reader and is
	 * never registered. A capture that
	 * never identified the owned reader, and a disposal whose Worker never settled,
	 * both stay explicit failures rather than synthesized success.
	 *
	 * No wait is granted here. Each record carries the one absolute confirmation
	 * deadline anchored at the exit that triggered its release, inside the existing
	 * {@linkcode DEFAULT_SHUTDOWN_KILL_MS} window and never later than the stop
	 * budget of the ladder that ended that child; an already-expired deadline fails
	 * immediately instead of restarting the clock.
	 */
	async #confirmOwnedConptyReaders(): Promise<void> {
		// A failed exit subscription cannot erase a required cleanup failure merely
		// because the adapter could not observe the manager's genuine exit event.
		const due = [...this.#ownedConptyReaders].filter((settlement) => settlement.state === "failed"
			|| (settlement.exitObserved && !settlement.settled));
		if (due.length === 0) return;
		const outcomes = await Promise.all(due.map((settlement) => settlement.confirmSettlement()));
		const unsettled = outcomes.filter((settled) => !settled).length;
		if (unsettled > 0) {
			throw new Error(
				`session-host: owned Windows ConPTY reader settlement was not confirmed for ${unsettled} cleanup record(s)`,
			);
		}
	}

	#assertUsable(operation: string): void {
		if (this.#disposed) {
			throw new Error(`session-host: the instance manager is disposed; ${operation} is no longer available`);
		}
	}

	/**
	 * The current shutdown/disposal notification, resolved as soon as this manager
	 * has begun either. A creation that starts after that point is already aborted.
	 */
	#awaitShutdownNotice(): Promise<void> {
		if (this.#shutdownNotice === undefined) {
			let resolve: () => void = () => undefined;
			this.#shutdownNotice = new Promise<void>((fulfill) => { resolve = fulfill; });
			this.#shutdownNoticeResolve = resolve;
		}
		if (this.#stopping) this.#shutdownNoticeResolve?.();
		return this.#shutdownNotice;
	}

	/** Publish the notification once, immediately after the stopping latch is set. */
	#publishShutdownNotice(): void {
		this.#awaitShutdownNotice();
		// #953: teardown also ends every outstanding restore wait, so a shutting-
		// down host stops probing and no waiting row can be handed to a spawn.
		for (const record of this.#records.values()) {
			try {
				record.cloneController?.abort();
				record.nativeRestoreWait?.controller.abort();
			} catch {
				// Contained: the shutdown notice below still ends every launch.
			}
		}
		this.#shutdownNoticeResolve?.();
	}

	/**
	 * Whether this row is an owned-capable Codex launch still in preparation: neither its
	 * TUI nor its backend exists yet, so the only thing a Stop can act on is the launch
	 * itself. "Owned-capable" is entirely this manager's own fact — it can honor an owned
	 * plan, and this row's recorded backend is Codex — so no Pi, Claude, or ordinary
	 * non-owned Codex row's answers change here, and no provider is consulted or asked
	 * what it intends to return.
	 */
	#pendingOwnedCodexPreparation(record: ManagedInstance): boolean {
		return record.nativeCliLaunchPending === true
			&& this.#ownedCodexBackendFactory !== undefined
			&& record.backend === "codex";
	}

	/**
	 * This row's cancellation notification, created on first need. It is the row-level
	 * counterpart of {@linkcode InstanceManager.#awaitShutdownNotice}: a native CLI launch
	 * races it against its provider, so a confirmed Stop of a row whose provider has not
	 * answered is answered immediately instead of whenever that provider happens to return,
	 * and a provider that answers later can create neither a backend nor a TUI.
	 */
	#awaitNativeLaunchCancellation(record: ManagedInstance): Promise<void> {
		if (record.launchCancel === undefined) {
			let resolve: () => void = () => undefined;
			record.launchCancel = new Promise<void>((fulfill) => { resolve = fulfill; });
			record.resolveLaunchCancel = resolve;
		}
		return record.launchCancel;
	}

	/** Publish that notification once. Idempotent, and it never signals a process. */
	#cancelNativeLaunch(record: ManagedInstance): void {
		// Created before it is resolved, so a launch that reaches the race afterwards still
		// sees an already-cancelled row rather than a fresh, unresolved notification.
		this.#awaitNativeLaunchCancellation(record);
		// #953: the same row-level cancellation ends this row's bounded restore
		// wait at once, so no further inventory probe runs for a row its operator
		// already stopped and no late answer can reach a spawn.
		try {
			record.nativeRestoreWait?.controller.abort();
		} catch {
			// An already-aborted or unabortable signal changes nothing above.
		}
		try {
			record.resolveLaunchCancel?.();
		} catch {
			// A resolver failure cannot un-stop the row: the launch also rechecks this row's
			// closed admission immediately before it would create anything.
		}
	}

	#sidebarTitleColumnsSnapshot(): number | undefined {
		try {
			const columns = this.#getSidebarTitleColumns?.();
			return Number.isSafeInteger(columns) && (columns as number) >= 1 && (columns as number) <= 1000
				? columns as number
				: undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * The manager's own shared native Pi root, read only for native-row ownership
	 * bookkeeping. It comes from the injected setup preparer's canonical root when
	 * that preparer publishes one (production's native registry). Nothing is
	 * admitted, prepared, initialized, or released here, and the recorded value
	 * never says where the provider keeps its own configuration: a native row's
	 * provider state stays entirely the provider's own.
	 */
	#hostAgentDir(): string {
		const preparer = this.#profilePreparer as { readonly agentDir?: unknown };
		const agentDir = preparer?.agentDir;
		return typeof agentDir === "string" ? agentDir : "";
	}

	/**
	 * The ONE native CLI PTY wiring (issue 277) of the direct launch:
	 * record the exact handle, register this run's owned reader for the #666
	 * release, attach the exit listener before anything else can report an exit,
	 * build the terminal surface from that same handle, and subscribe the
	 * data/read-error listeners.
	 *
	 * It is one synchronous stretch with no await, so ownership exists before any
	 * child callback can fire. The caller owns the spawn itself; a throw here leaves
	 * `record.pty` set, which is exactly what the caller's failure path needs to
	 * keep the child that already exists. `markAlive: false` keeps the row `starting`
	 * until its composer positively establishes that child.
	 *
	 * Returns false when a synchronous exit callback detached the row during this
	 * stretch: nothing else may be allocated for it.
	 */
	#wireNativeCliPty(
		record: ManagedInstance,
		pty: InstancePty,
		statusRun: OwnedNativeStatusRun | undefined,
		markAlive = true,
	): boolean {
		record.pty = pty;
		this.#adoptOwnedConptyReader(record, pty, statusRun);
		record.exitDisposable = pty.onExit((event) => this.#onPtyExit(record, event));
		return this.#wireNativeCliPtySurface(record, pty, markAlive);
	}

	/**
	 * The #666 owned-reader adoption of ONE exact spawn, recorded before ANY callback
	 * that can report an exit is attached. Settled readers are already history, so
	 * they are dropped here instead of retaining a finished handle graph for the
	 * manager's whole lifetime.
	 */
	#adoptOwnedConptyReader(
		record: ManagedInstance,
		pty: InstancePty,
		statusRun: OwnedNativeStatusRun | undefined,
	): void {
		for (const settled of this.#ownedConptyReaders) {
			if (settled.settled) this.#ownedConptyReaders.delete(settled);
		}
		const ownedReader = ownedConptyReaderRecord(pty);
		if (ownedReader !== undefined) this.#ownedConptyReaders.add(ownedReader.settlement);
		// This run's required reader is recorded HERE, before ANY callback that can
		// report an exit is attached. A handle that reports an exit synchronously
		// while its listener is being registered must reach the artifact-release
		// decision with this run's settlement already known, never as though no
		// reader were required at all.
		if (statusRun !== undefined) {
			statusRun.readerSettlement = ownedReader?.settlement;
		}
		if (record.nativeInitialPrompt !== undefined) {
			record.nativeInitialPrompt.readerSettlement = ownedReader?.settlement;
		}
	}

	/**
	 * Everything after the ONE exit subscription: the synchronous-exit handling, the
	 * terminal surface, and the read-error/data listeners, run by the direct launch
	 * after its own raw subscription.
	 */
	#wireNativeCliPtySurface(
		record: ManagedInstance,
		pty: InstancePty,
		markAlive: boolean,
	): boolean {
		if (record.ptyExited) {
			this.#disposeExitListener(record);
			if (this.#records.get(record.id) !== record) {
				// An exit observer may synchronously close the row while onExit()
				// registers its listener: allocate nothing else for a detached record.
				return false;
			}
		}
		record.surface = new TerminalSurface(record.cols, record.rows, {
			onReply: (data) => this.#onQueryReply(record, data),
			onChange: () => this.#safeChanged(record.id),
			onBackpressure: (paused) => this.#onBackpressure(record, paused),
			onDiagnostic: (event) => this.#safeTerminalDiagnostic(record.id, event),
			// The closed TEXT copy capture of THIS child: bound to this exact
			// handle and incarnation, and installed on no other surface.
			onNativeCliOsc52Copy: this.#hostOsc52Sink(record, pty),
			getSupportedKeyboardFlags: this.#getSupportedKeyboardFlags,
			graphicsBudget: this.#graphicsBudget,
		});
		if (!record.ptyExited) {
			record.readErrorDisposable = subscribePtyReadErrors(pty, () => this.#onPtyReadError(record));
			if (record.ptyExited) {
				this.#disposeReadErrorListener(record);
			}
		}
		if (!record.ptyExited) {
			record.dataDisposable = pty.onData((data) => this.#onPtyData(record, data));
			if (record.ptyExited) {
				// An injected/fake event source may emit synchronously while listener
				// registration is returning; never revive its row.
				this.#disposeDataListener(record);
			} else if (markAlive && record.lifecycle === "starting") {
				this.#markAlive(record);
			}
		}
		return true;
	}

	/**
	 * Launch one native CLI row (issue 277 core slice): an ordinary interactive
	 * provider child running in this row's explicitly selected workspace.
	 *
	 * What this path deliberately never does is the point of it: no setup admission
	 * and no Pi agent-directory initialization, no Pi launch composition, no status
	 * registration (so no bootstrap token exists for this child anywhere), no
	 * startup payload, no preload/NODE_OPTIONS or title-columns environment, and no
	 * Pi status source. The injected provider owns
	 * the executable, argv, and provider-side environment sanitization; the manager
	 * contributes nothing to the child's environment except the removal of its own
	 * host capability tokens.
	 *
	 * Everything else is the same ownership machinery as a Pi row: the row is
	 * already posted, the provider is resolved BEFORE the synchronous spawn stretch
	 * and this manager's shutdown latch is rechecked after that await so a
	 * concurrent stop never spawns, ownership of the exact PTY handle is recorded
	 * before any child callback can fire, and that handle's own exit event remains
	 * the only settlement witness.
	 */
	async #launchNativeCliInstance(
			record: ManagedInstance,
			options: { workspace: string; backend: NativeCliBackend; targetId?: string; initialRequest?: { title: string; prompt: string }; createWorkspace?: boolean },
			checkClone?: () => void,
		): Promise<void> {
		// The OPTIONAL native status source of this launch, armed below before the provider
		// runs. Declared outside the try so every failure path can retire it.
		let statusRun: OwnedNativeStatusRun | undefined;
		// The owned Codex backend of this launch, when its provider attached a plan. Also
		// declared outside the try: a backend created before a later failure stays this
		// manager's ownership until its own settlement, and every path below must request
		// its exact owned termination rather than forget it.
		let ownedBackend: OwnedNativeCodexBackendResource | undefined;
		const namedStartupTitle = options.backend === "codex" ? options.initialRequest?.title : undefined;
		const preparationError = namedStartupTitle === undefined ? "launchPreparation" : "codexNamedStartup";
		let daemonRestoreError: NativeClaudeDaemonRestoreError["reason"] | undefined;
		let refusedOwnedProfile = false;
		try {
			// 1. The selected workspace is the only setup fact this row needs: an
			// existing absolute directory, canonicalized. No provider configuration,
			// agent directory, profile, or skill work happens on this path. An opted-in
			// row first ensures the directory exists through the same shared resolver.
			checkClone?.();
			const workspace = canonicalNativeWorkspace(options.workspace, options.createWorkspace === true);
			record.workspace = workspace;
			record.agentDir = this.#hostAgentDir();
			this.#safeChanged(record.id);
			// 1b. A fresh SessionSpawn startup request (issue #493): the exact prompt is
			// staged in this manager's own private file BEFORE the provider runs, and the
			// row owns the lease from this instant. The provider only ever sees the short
			// generated instruction and the exact title. A staging refusal
			// is an ordinary preparation failure: no child of this launch can exist.
			let initialPrompt: NativeCliInitialPrompt | undefined;
			if (options.initialRequest !== undefined) {
				const lease = prepareNativeInitialPrompt(options.initialRequest.prompt);
				record.nativeInitialPrompt = { lease, abandoned: false, released: false };
				initialPrompt = {
					instruction: lease.instruction,
					title: options.initialRequest.title,
				};
			}

			await yieldCheckpoint();
			if (this.#stopping) {
				throw new Error("shutting down; native CLI launch aborted before any child existed");
			}

			// 2. Resolve the provider's full interactive descriptor before the spawn
			// stretch. The provider receives a fresh copy of this manager's environment
			// snapshot (never mutated) plus the unchanged operator target selection.
			//
			// The provider lives outside this module and may take arbitrarily long, so
			// its resolution is raced against this manager's shutdown notification:
			// `shutdown()`/`dispose()` must reach the owned stop ladder for the
			// manager's other children even when a provider never answers. Both outcome
			// handlers are attached to the provider promise itself, so a late
			// fulfillment is simply discarded and a late rejection can never surface as
			// an unhandled rejection. Nothing below the race can spawn before #stopping
			// is rechecked, and the spawn stretch itself never yields.
			const launch = this.#nativeCliLaunch;
			if (launch === undefined) {
				// create() refused this combination already; a manager reconfigured after
				// posting the row still never falls back to a Pi launch.
				throw new Error("session-host: this host has no native CLI launch provider");
			}
			// The OPTIONAL owner-side native status source (issue #277 owner slice). It is
			// armed HERE — before the provider runs, and therefore before any child of this
			// launch can exist — so the broker bootstrap it issues is genuinely this
			// launch's own and can be handed to the provider. A manager without the
			// optional pair returns undefined and this request is exactly the request it
			// always sent.
			// #1055: this launch's review checkpoint directory — the one directory the
			// review-lane arming creates per launch, always new for the row's own leaf —
			// is prepared HERE, asynchronously, and only when this row would arm a
			// review lane at all (the same preconditions the arming itself checks). On
			// Windows that keeps the fixed PowerShell creator off the host's event loop:
			// it runs as a spawned child awaited here, and the arming below stays the
			// unchanged synchronous stretch it always was, now using this prepared
			// directory instead of creating one. No child of this launch can exist
			// before the arming: the provider still runs only after it.
			const reviewWouldArm = this.#nativeReviewLaneWouldArm(options.backend);
			const preparedReview = reviewWouldArm
				? await this.#prepareNativeReviewCheckpoint(record, options.backend)
				: undefined;
			try {
				if (reviewWouldArm) {
					// The preparation ran across an await: re-prove this launch's
					// fences exactly as this path does elsewhere — whatever the
					// preparation answered, because the await happened either way. A
					// shutdown, a confirmed row Stop, or a replacement that landed
					// during the preparation takes this launch before its provider is
					// ever consulted, and never arms a stopped row's status source.
					if (this.#stopping || this.#disposed) {
						throw new Error("shutting down; native CLI launch aborted before any child existed");
					}
					if (record.stopAdmissionClosed || this.#records.get(record.id) !== record) {
						throw new Error("session-host: the row was stopped before its native CLI child existed");
					}
				}
				checkClone?.();
				statusRun = this.#armNativeStatusRun(record, options.backend, preparedReview);
			} finally {
				// A prepared checkpoint is never leaked: whatever ended this stretch
				// before the arming consumed it — a fence, a revoked clone authority
				// in checkClone, or an arming that never reached the checkpoint — the
				// directory goes back through the same identity-checked removal a
				// retired lane uses. An arming that consumed it owns the removal: the
				// armed lane retires it, a contained decline removes it, and a tracked
				// retirement removes it only when disposal settles — never a second
				// removal, and never earlier than that removal.
				if (preparedReview !== undefined && preparedReview.consumed === false) {
					this.#removeNativeReviewDirectory(preparedReview.checkpoint);
				}
			}
			const nativeHook = statusRun?.bootstrap === undefined
				? undefined
				: {
					bootstrap: statusRun.bootstrap,
					...(options.backend === "claude" && typeof statusRun.observer?.acceptClaudeStatusLine === "function"
						? { claudeStatusLine: true } : {}),
				};
			// The OPTIONAL native MCP lane (#682) of this same run, armed in the same
			// pre-spawn stretch. Without a lane owner (or without an armed status run) it
			// is undefined and the request is exactly what it always was.
			const nativeMcp = this.#armNativeMcpLane(record, statusRun, options.backend, workspace);
			// The OPTIONAL automatic review lane (#736) of this same run, armed beside the
			// status source above. Its broker bootstrap is the ONLY thing this request
			// carries for it; a run with no lane (no owner, a Codex row in this slice, a
			// factory that declined, or any contained failure) sends no field at all, and
			// the provider composes exactly the launch it always did.
			const nativeReview = this.#nativeReviewLaunchOption(statusRun, options.backend);
			// A fact about THIS launch, recorded the moment its request is known to carry
			// the review option — not a fact about the lane, which a Stop or a shutdown may
			// clear before the provider ever answers. Lease adoption reads this.
			if (statusRun !== undefined && nativeReview !== undefined) {
				statusRun.reviewRequested = true;
			}
			// The OPTIONAL Claude inbox compatibility request (#682): only for a run whose
			// inbox slot was armed beside a usable hook bootstrap; otherwise absent.
			// A lane-scoped opt-in also needs this run's own MCP registration; without it
			// nothing is requested, so the slot is revoked at the launch outcome.
			const claudeInboxRequiresMcpLane = this.#claudeInboxRequiresMcpLane();
			const claudeInboxCompatibility = statusRun?.claudeInbox !== undefined
				&& !statusRun.claudeInbox.revoked
				&& statusRun.bootstrap !== undefined
				&& (!claudeInboxRequiresMcpLane || nativeMcp !== undefined);
			const attachSlot = options.backend === "claude" && nativeMcp !== undefined && nativeHook !== undefined
				&& this.#claudeAttachSlot !== undefined
				? this.#claudeAttachSlot(record.id) : undefined;
			const providerRequest: NativeCliLaunchRequest = {
				workspace,
				env: { ...this.#env, ...(checkClone ? { PWD: workspace } : {}) },
				...(options.targetId === undefined ? {} : { targetId: options.targetId }),
				...(nativeHook === undefined ? {} : { nativeHook }),
				...(nativeMcp === undefined ? {} : { nativeMcp }),
				...(nativeReview === undefined ? {} : { nativeReview }),
				...(record.nativeResumeConversationId === undefined
					? {}
					: { resumeConversationId: record.nativeResumeConversationId }),
				...(attachSlot === undefined ? {} : { claudeAttachRouting: { stateRoot: sessionHostStateDir(record.agentDir),
					slotId: attachSlot, ...(record.claudeAttachLaunchId === undefined ? {} : { launchId: record.claudeAttachLaunchId }) } }),
				// #953: the wait opt-in travels with the request it belongs to, and
				// carries the owner's notices plus THIS row's cancellation signal.
				...(record.nativeRestoreWait === undefined ? {} : { claudeRestoreWait: {
					onWaiting: record.nativeRestoreWait.onWaiting,
					onConfigBackoff: record.nativeRestoreWait.onConfigBackoff,
					signal: record.nativeRestoreWait.controller.signal,
				} }),
				...(initialPrompt === undefined ? {} : { initialPrompt }),
				...(claudeInboxCompatibility ? { claudeInboxCompatibility: true } : {}),
				...(claudeInboxCompatibility && claudeInboxRequiresMcpLane
					? { claudeInboxRequiresNativeMcp: true }
					: {}),
				// #682 (Codex callback): only beside this run's own registered MCP lane.
				...(this.#nativeCodexCallback && options.backend === "codex" && nativeMcp !== undefined
					? { codexCallbackCompatibility: true }
					: {}),
			};
			const pendingProvider = Promise.resolve().then(() => {
				checkClone?.();
				return launch(options.backend, providerRequest);
			});
			// The provider is raced against three notifications, never against a timeout of
			// its own: this manager shutting down, and THIS row being stopped by its operator
			// (a confirmed Stop of a row that has produced no process yet has nothing else to
			// act on, so the launch itself is what it cancels).
			const outcome = await Promise.race([
				pendingProvider.then(
					(descriptor) => {
						// EVERY provider fulfillment is accounted for here, including one that
						// arrives after this launch was already abandoned: whatever that
						// preparation staged becomes this manager's ownership at once, so a late
						// or discarded descriptor can never strand it. Nothing here waits for an
						// unresolved provider — shutdown keeps its existing bound.
						//
						// #911/#912 Windows: this manager has no supported consumer for a marked
						// Windows descriptor, so every fulfillment (a late one after a shutdown,
						// disposal, or cancellation included) is classified FIRST, without running
						// any of the answer's code and before any of its properties is read: no
						// lease adoption, validation, spawn, owned backend, or saved-route
						// association precedes it. Any refusal ends in the refusal path below,
						// which retires this run's own registrations.
						const fence = fenceUnsupportedWindowsMarkedDescriptor(descriptor);
						if (fence.fence === "unauthenticated" || (fence.fence === "opaque" && this.#shutdownPlatform === "win32")) {
							// A copied, forged, or (on Windows) marker-hiding answer: none of
							// its lane properties is read or adopted.
							return { kind: "unsupportedMarked" as const };
						}
						this.#adoptNativeHookLease(record, statusRun, descriptor);
						return { kind: "provided" as const, descriptor };
					},
					(error: unknown) => ({ kind: "failed" as const, refusedOwnedProfile: isOwnedCodexProfileRefusal(error),
						daemonRestoreError: error instanceof NativeClaudeDaemonRestoreError ? error.reason : undefined }),
				),
				this.#awaitShutdownNotice().then(() => ({ kind: "aborted" as const })),
				this.#awaitNativeLaunchCancellation(record).then(() => ({ kind: "cancelled" as const })),
			]);
			// The provider ran across an await: a stop that began meanwhile takes this
			// launch, so no child is ever created after the host began shutting down,
			// and a provider that answers later can never resurrect this creation.
			if (this.#stopping || this.#disposed) {
				throw new Error("shutting down; native CLI launch aborted before any child existed");
			}
			if (outcome.kind === "cancelled") {
				// The operator stopped this row while its provider was still preparing. The
				// Stop already closed admission and retired this run's observation path; here
				// the launch simply ends, so a provider fulfillment that arrives afterwards —
				// or one that won this race by a microtask — creates no backend and no TUI.
				throw new Error("session-host: the row was stopped before its native CLI child existed");
			}
			if (outcome.kind === "unsupportedMarked") {
				// A fixed, redacted pre-spawn refusal: never an unmarked fallback.
				throw new Error("session-host: the native CLI launch provider returned an unsupported marked Windows descriptor");
			}
			if (outcome.kind !== "provided") {
				if (outcome.kind === "failed") {
					daemonRestoreError = outcome.daemonRestoreError;
					refusedOwnedProfile = outcome.refusedOwnedProfile;
				}
				// The typed owned-profile refusal is mapped HERE, to one fixed existing row
				// error and nothing else: the provider's exception object, its message, the
				// configured profile spelling, its path, and its arguments never reach the row,
				// a view, or a log. Every other provider failure keeps the same fixed text, so
				// no lane can tell a caller anything about what the operator configured.
				throw new Error(outcome.kind === "aborted"
					? "shutting down; native CLI launch aborted before any child existed"
					: outcome.refusedOwnedProfile === true
						? "session-host: the native CLI launch provider refused an owned Codex backend launch"
						: "session-host: the native CLI launch provider did not produce a descriptor");
			}
			const descriptor = validatedNativeCliDescriptor(outcome.descriptor, workspace);
			const claudeRoute = outcome.descriptor.claudeAttachRouting;
			if (options.backend === "claude" && claudeRoute !== undefined && attachSlot !== undefined) {
				if (!isNativeConversationId(claudeRoute.conversationId) || !/^[0-9a-f]{32}$/u.test(claudeRoute.launchId)
					|| (record.nativeResumeConversationId !== undefined && record.nativeResumeConversationId !== claudeRoute.conversationId)
					|| (claudeRoute.attached && (record.claudeAttachLaunchId !== claudeRoute.launchId || statusRun?.mcpLane?.claudeContinuity === undefined))) {
					throw new Error("session-host: Claude daemon route does not match the admitted exact conversation");
				}
				record.claudeAttachRouting = claudeRoute;
				if (claudeRoute.ownerConversationId !== undefined) {
					statusRun?.mcpLane?.claudeContinuity?.logicalIds.set(claudeRoute.conversationId, claudeRoute.ownerConversationId);
				}
			}
			// What the provider made of the bootstrap it was handed, for the OBSERVATION
			// SOURCE only. The spawn descriptor above is unaffected either way, and the
			// staged files this fulfillment carried were already adopted above.
			if (record.claudeAttachRouting?.attached !== true) {
				this.#applyNativeHookOutcome(statusRun, outcome.descriptor);
				// #736: an explicit refusal or an absent outcome drops only the review lane.
				this.#applyNativeReviewOutcome(record, statusRun, outcome.descriptor);
				this.#applyNativeMcpOutcome(statusRun, outcome.descriptor);
			} else if (statusRun !== undefined) {
				// The exact existing job still owns its original configuration; the
				// verified route re-arms the same lanes without staging attach argv flags.
				if (record.claudeAttachRouting.statusLinePrepared === true) statusRun.claudeStatusLinePrepared = true;
				if (record.claudeAttachRouting.reviewPrepared === true && statusRun.reviewRequested && statusRun.reviewLane !== undefined) {
					statusRun.reviewLane.claudeEvidencePrepared = true;
				}
			}
			this.#applyClaudeInboxOutcome(statusRun, outcome.descriptor);
			this.#applyCodexCallbackOutcome(statusRun, outcome.descriptor);

			// 2b. The OWNED Codex backend (issue #277 owning-manager slice). Only a provider
			// constructed in owned mode attaches a plan, and only such a launch enters here:
			// the lease is created and RETAINED ON THE RECORD SYNCHRONOUSLY before anything
			// is awaited, so a backend child that exists is a child this manager owns from
			// its first instruction — never one hidden inside an unresolved promise. The TUI
			// is then rendered from THAT lease's connection, so the interactive client and
			// the backend are the same resolved target and endpoint, and a launch that never
			// became ready never spawns a TUI at all.
			const ownedPlanReading = readNativeCodexOwnedPlan(outcome.descriptor);
			if (ownedPlanReading.state === "malformed") {
				// A provider that attached an owned Codex plan this manager cannot consume is
				// refused HERE, before the backend factory and before the pinned spawn. The
				// alternative is the one outcome this path exists to prevent: quietly spawning
				// the standalone descriptor as if the caller had never asked for an owned
				// backend. The malformed value is never inspected further, echoed, or stored,
				// and the fixed lane below carries no field, path, or message of theirs; no
				// capability, endpoint, or observation source can exist for this row.
				throw new Error("session-host: the owned Codex backend plan is unusable");
			}
			const ownedPlan = ownedPlanReading.state === "plan" ? ownedPlanReading.plan : undefined;
			if (namedStartupTitle !== undefined && ownedPlan === undefined) {
				throw new Error("session-host: a named Codex startup requires an owned backend");
			}
			let ownedConnection: NativeCodexOwnedTuiConnection | undefined;
			if (ownedPlan !== undefined) {
				// The last look before a process of this launch can exist. The race above
				// already answers a Stop that arrived during preparation; this re-checks the
				// row's own admission, because a Stop that wins by a microtask must still not
				// end up with a backend and a TUI behind it.
				if (record.stopAdmissionClosed) {
					throw new Error("session-host: the row was stopped before its native CLI child existed");
				}
				checkClone?.();
				ownedBackend = this.#createOwnedCodexBackend(record, ownedPlan, statusRun, namedStartupTitle);
				const ready = await this.#awaitOwnedCodexBackendReady(record, ownedBackend, namedStartupTitle !== undefined);
				// THE final fence, re-proved on THIS caller's continuation and not on the
				// helper's: returning from an await is itself a gap in which a confirmed row
				// Stop, a removal, a manager shutdown, or this backend's own exit can land — and
				// a row Stop sets none of the manager-wide flags. Everything below is a
				// synchronous stretch, so re-reading the exact resource here is what guarantees
				// that no TUI, and no read of its private connection material, follows a backend
				// this manager no longer owns.
				if (this.#stopping || this.#disposed || record.stopAdmissionClosed
					|| ownedBackend.retired || ownedBackend.settled
					|| record.nativeCodexBackend !== ownedBackend
					|| this.#records.get(record.id) !== record
					|| ownedCodexBackendKnownEnded(ownedBackend)) {
					// Retirement (if anything about this row is still outstanding) was requested
					// by whoever changed the answer, and an unsettled backend stays owned by this
					// row's record until its own settlement proves it gone.
					this.#retireOwnedCodexBackend(ownedBackend);
					throw new Error("session-host: the owned Codex backend is no longer available for TUI startup");
				}
				// Read the private connection material once, in the same synchronous stretch
				// that spawns from it: a fresh child-only environment carrying the bearer, and
				// nothing that ever enters a view, a log, or the row's stored state.
				const connection = ready.createTuiConnection();
				if (namedStartupTitle === undefined) {
					ownedConnection = connection;
				} else {
					const namedStartupConversationId = ownedBackend.observationSource?.namedStartupConversationId;
					if (namedStartupConversationId === undefined) {
						throw new Error("session-host: missing Codex named startup receipt");
					}
					ownedConnection = { ...connection, namedStartupConversationId };
				}
			}

			// 3. Synchronous spawn stretch: nothing yields until the handlers and the
			// terminal surface are attached, so ownership is recorded before any child
			// callback can fire. The descriptor is applied verbatim.
			let pty: InstancePty | undefined;
			try {
				// An owned launch spawns what its OWN lease renders, never the standalone
				// descriptor: same canonical executable, same workspace, the lease's private
				// connection arguments in real option position, and the lease's fresh child
				// environment. A plan that renders anything unusable is refused here, before
				// the pinned spawn, exactly as a provider descriptor would be.
				const launchTarget = ownedPlan === undefined || ownedConnection === undefined
					? descriptor
					: validatedNativeCliDescriptor(ownedPlan.renderTui(ownedConnection), workspace);
				// #911/#912: native Windows Claude has ONE callback path, the managed
				// route this launch's provider published (an ordinary ConPTY child whose
				// authenticated hook announces the exact daemon pipe). Every other Windows
				// row keeps the ordinary direct spawn with no inbox transport, so its
				// verified receipt never becomes a sender.
				const windowsManaged = this.#shutdownPlatform === "win32" && record.claudeAttachRouting?.windowsManaged === true;
				if (this.#shutdownPlatform === "win32" && !windowsManaged) {
					this.#revokeClaudeInbox(statusRun?.claudeInbox);
				}
				// The pre-spawn fence is re-proved immediately before the spawn; a
				// shutdown/disposal or closed admission discovered now creates nothing.
				if (namedStartupTitle !== undefined && (ownedBackend === undefined || ownedBackend.retired
					|| ownedBackend.settled || record.nativeCodexBackend !== ownedBackend || ownedCodexBackendKnownEnded(ownedBackend))) {
					throw new Error("session-host: the owned Codex backend closed before named TUI spawn");
				}
				if (this.#stopping || this.#disposed || record.stopAdmissionClosed
					|| this.#records.get(record.id) !== record) {
					throw new Error("session-host: native CLI launch admission closed before spawn");
				}
				// The private fact of the process about to exist, minted in the same
				// synchronous stretch as the spawn: a row never owns a live provider child
				// whose input scope key does not exist yet, and a replacement child never
				// inherits its predecessor's. Nothing derived from it is ever published.
				checkClone?.();
				record.nativeCliIncarnation = randomBytes(NATIVE_CLI_INCARNATION_BYTES);
				pty = this.#ptyFactory({
					file: launchTarget.file,
					args: launchTarget.args,
					...(launchTarget.commandLine === undefined ? {} : { commandLine: launchTarget.commandLine }),
					env: nativeCliChildEnv(checkClone ? { ...launchTarget.env, PWD: workspace } : launchTarget.env),
					cwd: checkClone ? workspace : launchTarget.cwd,
					cols: record.cols,
					rows: record.rows,
				});
				if (!this.#wireNativeCliPty(record, pty, statusRun)) {
					return;
				}
			} catch {
				// Whatever happened in this stretch, no TUI of this launch is running: an owned
				// backend created by it gets its exact owned termination requested now, and its
				// record stays until that backend's own settlement proves it gone.
				this.#retireOwnedCodexBackend(ownedBackend);
				if (pty) {
					// A child of this launch exists, so its staged files stay: the owned stop
					// below reaches the real exit, and that exit is what releases them.
					this.#retireNativeStatusRun(statusRun);
					// The child exists but could not be wired: keep ownership and initiate a
					// bounded graceful owned stop rather than leaving an untracked process.
					record.error = publicInstanceError("ptySetup");
					record.lifecycle = "error";
					this.#logLaunchFailure(record, LOGGED_ERROR_REASONS.ptySetup);
					if (!record.exitDisposable && !record.ptyExited) {
						try {
							record.exitDisposable = pty.onExit((event) => this.#onPtyExit(record, event));
						} catch {
							// Without an exit event, ownership remains held fail-closed.
						}
					}
					if (record.ptyExited) {
						this.#disposeExitListener(record);
					}
					try {
						record.dataDisposable?.dispose();
					} catch {
						// Continue toward an owned stop even if listener cleanup fails.
					}
					record.dataDisposable = undefined;
					if (record.ptyExited) {
						this.#disposeReadErrorListener(record);
					}
					this.#safeChanged(record.id);
					if (record.ptyExited) {
						this.#releaseRegistration(record);
						this.#releaseProfile(record);
					} else {
						void this.#gracefulStop(record, DEFAULT_SHUTDOWN_GRACE_MS, DEFAULT_SHUTDOWN_KILL_MS).catch(() => {});
					}
					return;
				}
				// Failed spawn before any child exists: nothing was ever acquired. Any
				// file this launch staged has no child that could ever read it, so it goes now
				// — and the launch is marked abandoned so a provider that answers LATER has
				// its own staged files released by the same decision. An owned backend child of
				// THIS launch is outside that decision: its unsettled record keeps those files,
				// and only its own settlement releases them.
				this.#abandonNativeStatusLaunch(record, statusRun);
				this.#abandonNativeInitialPrompt(record);
				record.error = publicInstanceError(namedStartupTitle === undefined ? "ptySetup" : preparationError);
				record.lifecycle = "error";
				this.#logLaunchFailure(record, LOGGED_ERROR_REASONS.ptySetup);
				this.#releaseRegistration(record);
				this.#releaseProfile(record);
				this.#safeChanged(record.id);
				return;
			}
			// The child exists and is fully wired: bind this run's optional status source
			// to the exact live handle and incarnation now, in the same synchronous stretch
			// as the spawn, so no observation can ever land on a row this run is not it.
			this.#activateNativeStatusRun(record, statusRun, ownedBackend);
			const hostedClaude = record.claudeAttachRouting;
			if (statusRun !== undefined && hostedClaude?.attached === true && statusRun.activated && !statusRun.retired) {
				this.#activateNativeClaudeAttachment(record, statusRun, hostedClaude);
			}
			if (this.#records.get(record.id) === record) {
				this.#safeChanged(record.id);
			}
		} catch {
			// Pre-spawn failure or a stop-aborted launch: no child ever existed, and a
			// native row owns no registration, profile admission, startup payload, or
			// saved-session reservation, so the row simply reports the bounded error.
			// Marking this launch abandoned also covers a provider that fulfills after we
			// stopped waiting for it: its staged files are released on arrival rather than
			// stranded, and shutdown still never waits on it.
			//
			// A backend this launch already created is not covered by that decision: it is
			// asked for its exact owned termination here, and its unsettled record keeps the
			// row's resources and its liveness until that backend's own settlement arrives.
			this.#retireOwnedCodexBackend(ownedBackend);
			this.#abandonNativeStatusLaunch(record, statusRun);
			this.#abandonNativeInitialPrompt(record);
			record.claudeRestoreProblem = daemonRestoreError;
			record.error = publicInstanceError(preparationError);
			record.lifecycle = "error";
			this.#logLaunchFailure(record, daemonRestoreError !== undefined ? LOGGED_RESTORE_REASONS[daemonRestoreError]
				: refusedOwnedProfile ? "unsupported" : LOGGED_ERROR_REASONS[preparationError]);
			this.#releaseRegistration(record);
			this.#releaseProfile(record);
			this.#safeChanged(record.id);
		} finally {
			// Every path ends this row's preparation window, so a row that has settled — as a
			// live child or as an error row — can never be "cancelled" again by a later Stop;
			// those rows are answered by the process truth they actually hold.
			record.nativeCliLaunchPending = false;
		}
	}

	#activateNativeClaudeAttachment(record: ManagedInstance, run: OwnedNativeStatusRun, route: NativeClaudeHostedRoute): void {
		const lane = run.mcpLane;
		const state = lane?.claudeContinuity;
		if (lane === undefined || state === undefined || !run.activated || run.retired) return;
		this.#logSession(record, { event: "session.attach", outcome: "started", reason: "attach" });
		// The exact inventoried daemon job and its authenticated persisted route
		// supply the restore boundary; attaching does not fire a fresh Claude hook.
		this.#routeNativeHookEvent(record, run, {
			backend: "claude", hook_event_name: "SessionStart", source: "resume", session_id: route.conversationId,
			cwd: record.workspace, transcript_path: route.transcriptPath, relayStartedAtMs: nativeMcpClearNow(),
		});
		if (route.inbox !== undefined && run.claudeInbox !== undefined) {
			const candidate = selectClaudeInboxAnnouncement("claude", {
				hook_event_name: "SessionStart", session_id: route.conversationId,
			}, { [CLAUDE_INBOX_SOCKET_ENV]: route.inbox.socketPath, [CLAUDE_INBOX_TOKEN_ENV]: route.inbox.hookToken });
			if (candidate !== undefined) this.#acceptClaudeInboxAnnouncement(record, run, run.claudeInbox, candidate);
		}
		if (route.windowsManaged === true && route.windowsDaemonInbox?.sessionId === route.conversationId && run.claudeInbox !== undefined) {
			// The selected live job and protected rearmed slot agree on this exact
			// session; use its previously authenticated candidate without republishing it.
			const inbox = route.windowsDaemonInbox;
			const candidate = selectWindowsClaudeDaemonInboxAnnouncement("claude", {
				hook_event_name: "SessionStart", session_id: inbox.sessionId,
			}, { [CLAUDE_INBOX_SOCKET_ENV]: inbox.endpoint, [CLAUDE_INBOX_TOKEN_ENV]: inbox.hookToken }, this.#shutdownPlatform);
			if (candidate !== undefined) this.#acceptWindowsClaudeDaemonInbox(record, run, run.claudeInbox, candidate, false);
		}
		this.#observeNativeClaudeDaemon(record, run, route);
	}

	#observeNativeClaudeDaemon(record: ManagedInstance, run: OwnedNativeStatusRun, route: NativeClaudeHostedRoute): void {
		const lane = run.mcpLane;
		const state = lane?.claudeContinuity;
		if (lane === undefined || state === undefined || state.monitoringDaemon || !run.activated || run.retired) return;
		state.monitoringDaemon = true;
		void observeClaudeAttachmentStatus({
			signal: lane.controller.signal,
			read: async (signal) => {
				const id = state.providerId;
				const scope = lane.scope;
				if (id === undefined || state.end !== undefined || !this.#nativeMcpLaneRunFencesHold(record, run, lane)) {
					return { state: "unavailable" };
				}
				let next: Awaited<ReturnType<NativeClaudeHostedRoute["refresh"]>> = undefined;
				if (!route.attached || this.#nativeMcpLiveConnection(lane) !== undefined) {
					try { next = await route.refresh(id, signal); } catch { /* unavailable */ }
				}
				if (signal.aborted || state.providerId !== id || state.end !== undefined
					|| lane.scope !== scope || !this.#nativeMcpLaneRunFencesHold(record, run, lane)) {
					return { state: "unavailable" };
				}
				if (route.attached && this.#nativeMcpLiveConnection(lane) === undefined) next = undefined;
				if (scope !== undefined) {
					// #1020 review: record the daemon observation for the peer
					// guard BEFORE the sidebar projection deduplicates it. An
					// unavailable read never clears a positively observed wait:
					// only the daemon's own idle/busy answer does.
					const prior = run.claudeDaemonPeerInput;
					const observedWait = prior?.scope === scope && prior.providerId === id && prior.pendingInput === true;
					const pendingInput = next === "waiting" ? true
						: next === "idle" || next === "busy" ? false
						: observedWait ? true : null;
					run.claudeDaemonPeerInput = { scope, providerId: id, pendingInput };
				}
				return { state: next ?? "unavailable" };
			},
			onStatus: (status) => {
				if (!this.#nativeMcpLaneRunFencesHold(record, run, lane)) return;
				const previous = record.claudeDaemonForeground;
				record.claudeDaemonForeground = status;
				if (route.attached && status.busy !== null && record.claudeAttachMcpProved !== true) {
					record.claudeAttachMcpProved = true;
					this.#logSession(record, { event: "session.attach", outcome: "succeeded", reason: "attach" });
					const delegate = this.#nativeMcpLane?.delegate;
					const restore = delegate?.restoreAttachedClaude;
					if (restore !== undefined) {
						void this.#dispatchNativeMcpLane(record, run, lane, lane.controller.signal,
							(context) => restore.call(delegate, context), undefined, true).catch(() => undefined);
					}
				}
				if (record.busy === null || record.busy === previous?.busy || (route.attached && status.busy !== null)) record.busy = status.busy;
				if (record.pendingInput === null || record.pendingInput === previous?.pendingInput || (route.attached && status.pendingInput !== null)) {
					record.pendingInput = status.pendingInput;
				}
				this.#logStatus(record, status.busy === null && status.pendingInput === null ? "unavailable" : "refresh");
				this.#safeChanged(record.id);
			},
		}).catch(() => undefined);
	}

	/**
	 * The whole launch is guarded at every async boundary; the spawn itself
	 * (factory call through handler wiring) is one synchronous stretch, so a
	 * concurrent shutdown either saw #stopping false and the child exists, or
	 * the launch aborts before any spawn. Every failure is contained on this
	 * row with truthful state and owned-resource cleanup, and create()
	 * resolves with the row id (an error row) instead of orphaning callers.
	 */
	async #launchInstance(
			record: ManagedInstance,
			options: {
				workspace: string; profile?: string; savedSession?: SavedSessionAdmission;
				initialRequest?: { title: string; prompt: string }; nativeCliTarget?: string;
				createWorkspace?: boolean; clone?: WorkspaceClone; cloneStillAuthorized?: () => boolean;
			},
		): Promise<void> {
		// Only an admitted, owned starting row can prepare a clone. Keep this
		// inside inflightCreates and ahead of both provider setup paths.
		let checkClone: (() => void) | undefined;
		if (options.clone) {
			const controller = record.cloneController!;
			const authorized = options.cloneStillAuthorized;
			const current = () => (!authorized || callerAuthorized(authorized))
				&& !this.#stopping && !this.#disposed && !controller.signal.aborted
				&& !record.stopAdmissionClosed && this.#records.get(record.id) === record;
			const fail = (reason: CloneFailureReason): void => {
				record.cloneFailure = reason;
				record.error = cloneFailureNotice(reason);
				record.lifecycle = "error";
				this.#logLaunchFailure(record, LOGGED_CLONE_REASONS[reason]);
				record.nativeCliLaunchPending = false;
				this.#releaseRegistration(record);
				this.#releaseProfile(record);
				this.#safeChanged(record.id);
			};
			if (!current()) return fail("cancelled");
			// Caller liveness and owner grants are synchronous proofs, with no
			// shared revocation event. Bound the time spent fetching after either
			// lapses, in addition to immediate Stop and shutdown cancellation.
			const monitor = authorized && setInterval(() => {
				if (!current()) controller.abort();
			}, 500);
			monitor?.unref();
			let result;
			try {
				result = await prepareWorkspaceClone(options.workspace, options.clone, controller.signal);
			} catch {
				return fail("git");
			} finally {
				clearInterval(monitor);
			}
			if (!result.ok) return fail(result.reason);
			if (!current()) return fail("cancelled");
			options.workspace = result.workspace;
			record.workspace = result.workspace;
			// From this point on we have a finished checkout. A later problem
			// follows the ordinary launch failure path, including provider cleanup.
			checkClone = () => {
				if (!current()) {
					throw new Error("session-host: workspace clone launch is no longer current");
				}
			};
		}
		const nativeBackend = isNativeCliBackend(record.backend) ? record.backend : undefined;
		if (nativeBackend !== undefined) {
			// One dispatch point, chosen from the row's own recorded backend: a native
			// CLI row never reaches the Pi setup, descriptor, registration, or framing
			// path below, and a Pi row's launch is unchanged.
			await this.#launchNativeCliInstance(record, {
				workspace: options.workspace,
				backend: nativeBackend,
				...(options.nativeCliTarget === undefined ? {} : { targetId: options.nativeCliTarget }),
				...(options.initialRequest === undefined ? {} : { initialRequest: options.initialRequest }),
				...(options.createWorkspace === true ? { createWorkspace: true } : {}),
			}, checkClone);
			return;
		}
		let stagedStartup: ReturnType<typeof stageSessionHostStartupRequest> | undefined;
		try {
			// 1. Setup admission. Native mode shares the fixed Pi root; legacy
			// mode is available only through explicit test injection. No tokens
			// exist yet anywhere.
			const profile = this.#profilePreparer.prepare({
				workspace: options.workspace,
				profile: options.profile === "" ? undefined : options.profile,
				// Workspace-only: the preparer never creates a profile or config directory for it.
				...(options.createWorkspace === true ? { createWorkspace: true } : {}),
			});
			record.profile = profile;
			record.agentDir = profile.agentDir;
			record.workspace = profile.workspace;
			this.#safeChanged(record.id);

			await yieldCheckpoint();
			if (this.#stopping) {
				throw new Error("shutting down; native launch preparation aborted before any token or child existed");
			}

			// 2. Native launch preparation (verbatim; the launch module owns
			// its helper responsibilities; skills publication happens here).
			// The branded saved-session receipt is revalidated by the launch
			// module against the accepted agent directory and live file identity
			// before spawn, then composed as the exact per-child --session pair.
			// This stretch through registration and spawn never yields, so a
			// file/header/root replacement landing at the checkpoint above is
			// caught by the revalidation instead of reaching the child.
			checkClone?.();
			const descriptor: NativeLaunchDescriptor = prepareNativeLaunch({
				nativeSetup: this.#nativeSetup,
				packageRoot: this.#packageRoot,
				agentDir: profile.agentDir,
				workspace: profile.workspace,
				piExecutable: this.#piExecutable,
				args: options.initialRequest === undefined
					? this.#args
					: composeFreshSessionSpawnArgs(this.#args, options.initialRequest.title),
				env: this.#env,
				...(options.savedSession !== undefined ? { savedSession: options.savedSession } : {}),
			});
			record.workspace = descriptor.cwd;

			// 3. Status registration immediately before the spawn; its JSON
			// bootstrap is injected only into a fresh env clone below, at the
			// actual PTY spawn — never during setup work above and
			// never into the caller's or user's environment.
			const registration: { current?: InstanceStatusRegistration } = {};
			const handle = this.#statusRegistrar.register(record.id, {
				onStatus: (update) => this.#onStatus(record, registration, update),
				onDisconnect: () => this.#onDisconnect(record, registration),
				onReconnect: () => this.#onReconnect(record, registration),
				onSpawnRequest: (request) => {
					if (this.#records.get(record.id) !== record || record.ptyExited || record.stopAdmissionClosed || this.#stopping || this.#disposed) {
						return Promise.resolve("failed");
					}
					return this.#onSpawnRequest?.(record.id, request) ?? Promise.resolve("failed");
				},
				// Routed support is advertised only when this host actually routes. The
				// parent proof is re-evaluated on every call: this exact record, its exact
				// current registration, a live unexited child, and no stop or shutdown.
				...(this.#onRoutedSpawnRequest === undefined ? {} : {
					onRoutedSpawnRequest: (request: SessionSpawnInput): Promise<SessionSpawnOutcome> => {
						const routed = this.#onRoutedSpawnRequest;
						const parentStillCurrent = this.#parentRegistrationProof(record, registration);
						if (routed === undefined || !parentStillCurrent()) return Promise.resolve("failed");
						return routed(record.id, request, parentStillCurrent);
					},
					// Declared only when this host's routed handler really honors it.
					...(this.#routedSpawnCreateWorkspace ? { routedSpawnCreateWorkspace: true } : {}),
					...(this.#routedSpawnCloneWorkspace ? { routedSpawnCloneWorkspace: true } : {}),
				}),
				// Read-only discovery is forwarded only beside routed spawn, with the SAME
				// per-call parent proof. A parent that is no longer current is an
				// unavailable inspection (a rejection), never an empty listing.
				...(this.#onRoutedSpawnRequest === undefined || this.#onSessionHostsRequest === undefined ? {} : {
					onSessionHostsRequest: (context: SessionHostsRequestContext): Promise<SessionHostsSnapshot> => {
						const inspect = this.#onSessionHostsRequest;
						const parentStillCurrent = this.#parentRegistrationProof(record, registration);
						if (inspect === undefined || !parentStillCurrent()) {
							return Promise.reject(new Error("session-host: the requesting session is no longer current"));
						}
						return inspect(record.id, context, parentStillCurrent);
					},
				}),
				// #1020: the host's peer messaging client for this exact registration,
				// advertised only when this host supplies one. The proof re-evaluates on
				// every use: this exact record, its exact current registration, a live
				// unexited child, and no stop or shutdown — so a released or replaced
				// registration's client can do nothing. A factory that throws answers
				// nothing for this row; the launch is unchanged.
				...(this.#sessionMessaging === undefined ? {} : (() => {
					const host = this.#sessionMessaging;
					if (host === undefined) return {};
					const current = this.#parentRegistrationProof(record, registration);
					let client: SessionPeerClient | undefined;
					try {
						client = host(record.id, current);
					} catch {
						client = undefined;
					}
					return client === undefined ? {} : { messaging: client };
				})()),
			});
			registration.current = handle;
			record.registration = handle;
			record.registrationReleased = false;
			// The sticky startup phase of this row's own registration begins here, before
			// the child exists, and only on a native-setup launch. It is a host-side fact
			// used to fence a viewer's STARTUP input source; every other fact (a live
			// row, an unreleased registration, a mintable and still-verifying startup
			// token) is still required separately before any startup byte is admitted.
			if (this.#nativeSetup) record.startupInputOpen = true;

			// 4. Synchronous spawn stretch: nothing yields until handlers and
			// the terminal surface are attached, so ownership is recorded
			// before any child callback can fire.
			let pty: InstancePty | undefined;
			try {
				const spawnEnv = { ...descriptor.env };
				if (checkClone) spawnEnv.PWD = descriptor.cwd;
				const titleColumns = this.#sidebarTitleColumnsSnapshot();
				if (titleColumns !== undefined) spawnEnv[SESSION_HOST_TITLE_COLUMNS_ENV] = String(titleColumns);
				if (options.initialRequest !== undefined) {
					const payloadDir = handle.bootstrap.payloadDir;
					if (typeof payloadDir !== "string" || payloadDir.length === 0) {
						// No host-owned namespace: fail closed before any child exists
						// instead of falling back to an inline prompt handoff.
						throw new Error("session-host: startup payload namespace unavailable");
					}
					// The exact JSON text lives only in the registration's private
					// namespace; the one-shot env carries only its bounded reference.
					stagedStartup = stageSessionHostStartupRequest(payloadDir, options.initialRequest);
					record.startupPayload = stagedStartup;
					spawnEnv[SESSION_HOST_STARTUP_REQUEST_ENV] = JSON.stringify(stagedStartup.descriptor);
				}
				spawnEnv[SESSION_HOST_BOOTSTRAP_ENV] = JSON.stringify(handle.bootstrap);
				checkClone?.();
				pty = this.#ptyFactory({
					file: descriptor.file,
					args: descriptor.args,
					env: spawnEnv,
					cwd: descriptor.cwd,
					cols: record.cols,
					rows: record.rows,
				});
				record.pty = pty;
				// #666: record this row's owned-reader settlement for the disposal-time
				// confirmation; the release itself is triggered by the handle's own exit.
				// Settled readers are already history, so they are dropped here instead of
				// retaining a finished handle graph for the manager's whole lifetime.
				for (const settled of this.#ownedConptyReaders) {
					if (settled.settled) this.#ownedConptyReaders.delete(settled);
				}
				const ownedReader = ownedConptyReaderRecord(pty);
				if (ownedReader !== undefined) this.#ownedConptyReaders.add(ownedReader.settlement);
				record.exitDisposable = pty.onExit((event) => this.#onPtyExit(record, event));
				if (record.ptyExited) {
					this.#disposeExitListener(record);
					if (this.#records.get(record.id) !== record) {
						// An exit observer may synchronously close the row while
						// onExit() is registering its listener. Do not allocate a
						// surface or any other resources for a detached record.
						return;
					}
				}
				record.surface = new TerminalSurface(record.cols, record.rows, {
					onReply: (data) => this.#onQueryReply(record, data),
					onChange: () => this.#safeChanged(record.id),
					onBackpressure: (paused) => this.#onBackpressure(record, paused),
					onDiagnostic: (event) => this.#safeTerminalDiagnostic(record.id, event),
					// The row's own CLOSED OSC 52 TEXT capture: Pi's own copy sequence
					// (forced by the launcher's PI_CLIPBOARD_OSC52=1) is parsed here and
					// attributed to this row's last accepted input. Every other OSC number,
					// including a stray private one, keeps the surface's default denial.
					onNativeCliOsc52Copy: this.#hostOsc52Sink(record, pty),
					getSupportedKeyboardFlags: this.#getSupportedKeyboardFlags,
					graphicsBudget: this.#graphicsBudget,
				});
				if (!record.ptyExited) {
					record.readErrorDisposable = subscribePtyReadErrors(pty, () => this.#onPtyReadError(record));
					if (record.ptyExited) {
						this.#disposeReadErrorListener(record);
					}
				}
				if (!record.ptyExited) {
					record.dataDisposable = pty.onData((data) => this.#onPtyData(record, data));
					if (record.ptyExited) {
						// An injected/fake event source may emit synchronously while
						// listener registration is returning; dispose the now-known
						// handle and never revive its row.
						this.#disposeDataListener(record);
					} else if (record.lifecycle === "starting") {
						this.#markAlive(record);
					}
				}
			} catch {
				if (pty) {
					// The child exists but could not be wired: keep ownership and
					// initiate a bounded graceful owned stop rather than leaving
					// an untracked running process behind an error row.
					record.error = publicInstanceError("ptySetup");
					record.lifecycle = "error";
					this.#logLaunchFailure(record, LOGGED_ERROR_REASONS.ptySetup);
					if (!record.exitDisposable && !record.ptyExited) {
						try {
							record.exitDisposable = pty.onExit((event) => this.#onPtyExit(record, event));
						} catch {
							// Without an exit event, ownership remains held fail-closed.
						}
					}
					if (record.ptyExited) {
						this.#disposeExitListener(record);
					}
					try {
						record.dataDisposable?.dispose();
					} catch {
						// Continue toward an owned stop even if listener cleanup fails.
					}
					record.dataDisposable = undefined;
					if (record.ptyExited) {
						this.#disposeReadErrorListener(record);
					}
					this.#safeChanged(record.id);
					if (record.ptyExited) {
						this.#releaseRegistration(record);
						this.#releaseProfile(record);
					} else {
						void this.#gracefulStop(record, DEFAULT_SHUTDOWN_GRACE_MS, DEFAULT_SHUTDOWN_KILL_MS).catch(() => {});
					}
					return;
				}
				// Failed spawn before any child exists: release everything,
				// including the saved-session reservation (no child ever existed).
				record.error = publicInstanceError("ptySetup");
				record.lifecycle = "error";
				this.#logLaunchFailure(record, LOGGED_ERROR_REASONS.ptySetup);
				stagedStartup?.discard();
				this.#releaseRegistration(record);
				this.#releaseProfile(record);
				record.savedReservation = undefined;
				this.#safeChanged(record.id);
				return;
			}
			if (this.#records.get(record.id) === record) {
				this.#safeChanged(record.id);
			}
		} catch {
			// Pre-spawn failure or a stop-aborted launch: release everything
			// acquired so far; no child ever existed to wait for, so the
			// saved-session reservation (if any) is released with it.
			record.error = publicInstanceError("launchPreparation");
			record.lifecycle = "error";
			this.#logLaunchFailure(record, LOGGED_ERROR_REASONS.launchPreparation);
			if (record.pty === undefined) stagedStartup?.discard();
			this.#releaseRegistration(record);
			this.#releaseProfile(record);
			record.savedReservation = undefined;
			this.#safeChanged(record.id);
		}
	}

	#onPtyData(record: ManagedInstance, data: string): void {
		if (this.#disposed) {
			return; // the parse pipeline is closed by design after dispose
		}
		if (this.#records.get(record.id) !== record || record.ptyExited) {
			return; // stale: unknown/disposed/already-exited child
		}
		const surface = record.surface;
		if (!surface) {
			return;
		}
		try {
			surface.write(data);
		} catch {
			// Parser/queue failure is fatal for this row only: contained,
			// truthful, and its owned child gets a graceful stop; siblings
			// are untouched and ownership is never silently lost.
			this.#failRunningInstance(record, "outputParsing");
		}
	}

	#onPtyReadError(record: ManagedInstance): void {
		if (this.#records.get(record.id) !== record || record.ptyExited) {
			return;
		}
		// Never expose the native error object: it may contain process, path,
		// environment, or other upstream details. The owned row gets one safe
		// operation-specific diagnostic and an owned graceful stop.
		this.#failRunningInstance(record, "ptyRead");
	}

	#onQueryReply(record: ManagedInstance, data: string): void {
		if (this.#records.get(record.id) !== record || this.#disposed) {
			return;
		}
		const pty = record.pty;
		if (!pty || record.ptyExited) {
			return;
		}
		try {
			// TerminalSurface replies (DA/DSR/kitty) are host protocol, never user
			// input. They are raw bytes for the child and they NEVER establish or
			// change this row's copy recipient: only owner and viewer input do. On a
			// hosted Pi row a closed seam refuses the reply without writing, and that
			// refusal — like a genuine write failure — keeps the existing owned-row
			// failure path instead of silently typing into a stopping child.
			this.#writeChildInput(record, pty, data);
		} catch {
			this.#failRunningInstance(record, "queryReply");
		}
	}

	#onBackpressure(record: ManagedInstance, paused: boolean): void {
		if (this.#disposed || this.#records.get(record.id) !== record || record.ptyExited) {
			return;
		}
		const pty = record.pty;
		if (!pty) {
			return;
		}
		try {
			if (paused) {
				pty.pause();
			} else {
				pty.resume();
			}
		} catch {
			// TerminalSurface has already committed its pause state. If native
			// flow control failed, fail this owner closed instead of leaving a
			// permanently paused child behind an apparently healthy row.
			this.#failRunningInstance(record, paused ? "ptyPause" : "ptyResume");
		}
	}

	#onPtyExit(record: ManagedInstance, event: { exitCode: number; signal?: number }): void {
		if (this.#records.get(record.id) !== record || record.ptyExited) {
			return; // stale or already-final exit
		}
		record.ptyExited = true;
		// This process incarnation is over. Its private scope key goes with it, so no
		// source minted for it can be re-proven even by a caller holding every public
		// fact unchanged.
		record.nativeCliIncarnation = undefined;
		// The OPTIONAL native status source of this run goes with the process it observed:
		// its broker callbacks are released, its capture generation is retired, and its
		// observer is disposed. Its staged private files are released further below, because
		// THIS genuine exit — not this bookkeeping — is what makes that cleanup safe.
		const statusRun = record.nativeStatusRun;
		this.#retireNativeStatusRun(statusRun);
		// The TUI client is gone, so nothing will talk to this row's owned backend again:
		// its exact owned termination is requested now. This exit is NOT that backend's
		// proof — the unsettled record keeps the row live, keeps it unremovable, and keeps
		// its staged files until the lease itself settles.
		this.#retireOwnedCodexBackend(record.nativeCodexBackend);
		// The routing convention belonged to that process incarnation and goes with it:
		// a replacement child starts with no known recipient at all.
		record.lastInputController = undefined;
		// The process incarnation is over, so its startup phase is over for good.
		this.#closeStartupInput(record, false);
		// A finished child displays nothing: every surface's participation in this
		// row ends here, and its retained last frame stays readable until removal.
		this.#retireViewerTargets(record.id);
		record.callbackDelivery = undefined;
		record.callbackDeliveryScope = undefined;
		record.busy = null;
		record.pendingInput = null;
		record.inputSurface = false;
		record.backgroundTasks = null;
		record.backgroundShells = null;
		record.activeTasks = null;
		record.activeShells = null;
		record.activityRefreshAttempts = 0;
		record.activityRefreshEpisodeOpen = false;
		record.activity = [];
		if (typeof event?.exitCode === "number" && Number.isFinite(event.exitCode)) {
			record.exitCode = event.exitCode;
		}
		if (record.lifecycle === "starting" || record.lifecycle === "alive") {
			record.lifecycle = "exited";
		}
		// A known exit is the only condition (besides a failed spawn before
		// any child exists) under which the admission — and the saved-session
		// reservation — is released; an exited row never blocks reopening.
		this.#releaseRegistration(record);
		this.#disposeDataListener(record);
		this.#disposeExitListener(record);
		this.#disposeReadErrorListener(record);
		this.#releaseProfile(record);
		// The exact child that was told to read this run's staged private files is now
		// known to have exited, so they may be released — still only once a required owned
		// reader has positively settled, and never under an unsettled one.
		this.#releaseNativeStatusArtifacts(record, statusRun);
		this.#releaseNativeInitialPrompt(record);
		record.savedReservation = undefined;
		this.#resolveExitWaiters(record);
		this.#logExit(record);
		this.#safeChanged(record.id);
		// Flush the queued child bytes so the retained last frame is the
		// complete final one before the row freezes.
		const surface = record.surface;
		if (this.#disposed) {
			try {
				surface?.dispose();
			} catch {
				// A late exit after manager disposal still completes per-row cleanup.
			}
			record.surface = undefined;
			return;
		}
		void (async () => {
			try {
				await surface?.flush();
			} catch {
				// Contained: the freeze outcome does not depend on this flush.
			}
			if (this.#records.get(record.id) === record) {
				this.#safeChanged(record.id);
			}
		})();
	}

	#onStatus(
		record: ManagedInstance,
		registration: { current?: InstanceStatusRegistration },
		update: InstanceStatusUpdate,
	): void {
		if (!this.#currentRegistration(record, registration)) {
			return; // stale/released/disposed status event, never cross-row
		}
		// The first ACCEPTED status of this registration (even one reporting a null
		// tuple) ends its startup phase for good; the change published below is the
		// boundary that retires a stated startup source.
		this.#closeStartupInput(record, false);
		record.statusRevision += 1;
		const previousKnownSessionId = record.knownNativeSessionId;
		const previousSessionId = record.nativeSession?.sessionId;
		const savedSessionId = record.savedReservation?.sessionId;
		let identityLoss: ApplicationReason = "invalid";
		record.busy = update && typeof update.busy === "boolean" ? update.busy : null;
		record.pendingInput = update && typeof update.pendingInput === "boolean" ? update.pendingInput : null;
		record.inputSurface = update?.inputSurface === true;
		record.backgroundTasks = normalizedOwnedCount(update?.backgroundTasks);
		record.backgroundShells = normalizedOwnedCount(update?.backgroundShells);
		record.activeTasks = normalizedOwnedCount(update?.activeTasks);
		record.activeShells = normalizedOwnedCount(update?.activeShells);
		record.activity = boundedActivity(update?.activity);
		if (Object.prototype.hasOwnProperty.call(update ?? {}, "nativeSession")) {
			const next = validatedNativeSession(update?.nativeSession);
			const previous = record.lastNativeSession ?? record.nativeSession;
			if (next === null) {
				identityLoss = "missing";
				record.nativeSession = null;
				record.currentNativeSessionFile = undefined;
				record.label = PI_SESSION_NAME_UNAVAILABLE_LABEL;
			} else if (next !== undefined) {
				const { currentFile, ...nextSession } = next;
				if (previous && (nextSession.epoch < previous.epoch
					|| (nextSession.sessionId !== previous.sessionId && nextSession.epoch <= previous.epoch))) {
					identityLoss = "stale";
					record.nativeSession = null;
					record.currentNativeSessionFile = undefined;
					record.label = PI_SESSION_NAME_UNAVAILABLE_LABEL;
				} else {
					// Never forget positive saved evidence for the SAME current binding.
					if (previous?.sessionId === nextSession.sessionId && previous.persistence === "saved") nextSession.persistence = "saved";
					record.nativeSession = nextSession;
					record.lastNativeSession = { ...nextSession };
					record.currentNativeSessionFile = currentFile;
					record.label = nextSession.name;
					// Private duplicate-fencing binding: the CURRENT observed
					// conversation replaces any older one (native /new or
					// /resume) and is retained across later disconnects.
					record.knownNativeSessionId = nextSession.sessionId;
					// A valid newer binding that supersedes the initial saved
					// conversation releases its reservation: this row no longer
					// represents that saved file, so the conversation can be
					// opened again while the new binding stays fenced. Pending
					// (unobserved) reservations are untouched.
					if (record.savedReservation !== undefined
						&& record.savedReservation.sessionId !== nextSession.sessionId) {
						record.savedReservation = undefined;
					}
				}
			} else {
				record.nativeSession = null;
				record.currentNativeSessionFile = undefined;
				record.label = PI_SESSION_NAME_UNAVAILABLE_LABEL;
			}
		} else {
			// An older reporter cannot refresh current-file authority. Keep prior
			// display/duplicate metadata, but revoke its path observation.
			record.currentNativeSessionFile = undefined;
		}
		if (record.knownNativeSessionId !== previousKnownSessionId) {
			// A native /new or /resume is a new observation episode, not a
			// continuation of an exhausted unknown budget.
			record.activityRefreshAttempts = 0;
			record.activityRefreshEpisodeOpen = false;
		}
		this.#noteActivityObservation(record);
		if (record.statusRevision === 1) {
			this.#logSession(record, { event: "session.attach", outcome: "connected", reason: "reporter" });
		}
		if (record.nativeSession !== null) {
			this.#logIdentity(record, previousKnownSessionId, previousSessionId !== undefined,
				previousKnownSessionId === undefined && record.nativeSession.sessionId === savedSessionId);
		} else if (previousSessionId !== undefined) this.#logIdentityLoss(record, previousSessionId, identityLoss);
		this.#logStatus(record, "reporter");
		this.#safeChanged(record.id);
		this.#maybeRequestFreshActivity(record, registration);
	}

	/**
	 * Reset the bounded automatic refresh budget when the ephemeral row state
	 * becomes fully known, and open a fresh episode on a new unknown state.
	 */
	#noteActivityObservation(record: ManagedInstance): void {
		const known = record.busy !== null
			&& record.activeTasks !== null && record.activeShells !== null;
		if (known) {
			record.activityRefreshAttempts = 0;
			record.activityRefreshEpisodeOpen = false;
		}
	}

	/**
	 * Host-side independent recovery: a relevant unknown/lost ephemeral state
	 * asks the exact owning live client for one complete freshly observed
	 * status. Requests are coalesced by the registration/broker and bounded to
	 * MAX_ACTIVITY_REFRESH_ATTEMPTS per unknown episode; there is no timer or
	 * polling. A known observation or a reconnect starts a new episode.
	 */
	#maybeRequestFreshActivity(
		record: ManagedInstance,
		registration: { current?: InstanceStatusRegistration },
	): void {
		if (!this.#currentRegistration(record, registration) || record.ptyExited) return;
		const unknown = record.busy === null
			|| record.activeTasks === null || record.activeShells === null;
		if (!unknown) return;
		if (!record.activityRefreshEpisodeOpen) {
			record.activityRefreshEpisodeOpen = true;
			record.activityRefreshAttempts = 0;
		}
		if (record.activityRefreshAttempts >= MAX_ACTIVITY_REFRESH_ATTEMPTS) return;
		const registrationHandle = record.registration;
		const requestActivity = registrationHandle?.requestActivity;
		if (typeof requestActivity !== "function") return;
		record.activityRefreshAttempts += 1;
		const revision = record.statusRevision;
		void Promise.resolve().then(() => requestActivity.call(registrationHandle)).then(
			(result) => this.#applyActivityRefreshFailure(record, registration, revision, result, true),
			() => this.#applyActivityRefreshFailure(record, registration, revision, undefined, true),
		);
	}

	/**
	 * A read that could not produce a complete fresh snapshot leaves the
	 * ephemeral row state truthfully unknown. It never preserves a stale known
	 * value and never fabricates zero. A stale reply means a newer accepted
	 * status already replaced it, so nothing is changed.
	 */
	#applyActivityRefreshFailure(
		record: ManagedInstance,
		registration: { current?: InstanceStatusRegistration },
		revision: number,
		result: StatusActivityRefreshResult | undefined,
		retryEligible: boolean,
	): void {
		if (!this.#currentRegistration(record, registration)) return;
		// A newer accepted status (including one that arrived while this
		// read-only request was in flight or after it timed out) always wins
		// over an older request's failure. Only the exact observation that
		// motivated this request may be cleared to unknown.
		if (record.statusRevision !== revision) return;
		if (result?.status !== "unavailable" && result?.status !== "timeout" && result?.status !== "disconnected") return;
		record.busy = null;
		record.backgroundTasks = null;
		record.backgroundShells = null;
		record.activeTasks = null;
		record.activeShells = null;
		record.activity = [];
		this.#logStatus(record, "activity-refresh", result.status);
		this.#safeChanged(record.id);
		// A dropped/timed-out automatic reply is a bounded recovery event: retry
		// within the same per-episode attempt budget instead of waiting for a
		// lifecycle transition that may never come. Unsupported peers, stale
		// replies, complete results, and disconnected transports are never
		// retried through this path; a reconnect starts a fresh episode.
		if (retryEligible && (result?.status === "unavailable" || result?.status === "timeout")) {
			this.#maybeRequestFreshActivity(record, registration);
		}
	}

	/** A valid reconnect is a new episode: discard the exhausted budget and request once. */
	/**
	 * The per-call proof that one reporter request still comes from this exact
	 * parent: this record, its exact current registration, a live unexited child,
	 * and no stop or shutdown. Re-evaluated on every call, never cached.
	 */
	#parentRegistrationProof(
		record: ManagedInstance,
		registration: { current?: InstanceStatusRegistration },
	): () => boolean {
		return (): boolean => this.#records.get(record.id) === record
			&& registration.current !== undefined && record.registration === registration.current
			&& record.pty !== undefined && !record.ptyExited && !record.stopAdmissionClosed
			&& !this.#stopping && !this.#disposed;
	}

	#onReconnect(record: ManagedInstance, registration: { current?: InstanceStatusRegistration }): void {
		if (!this.#currentRegistration(record, registration) || record.ptyExited) return;
		// A reconnect means the child's reporter already installed a session, so the
		// startup phase is over; it never reopens.
		this.#closeStartupInput(record, false);
		// Independently discard cached ephemeral row understanding on transport
		// replacement: the live client is reachable but its prior observation
		// may be stale. This is truthfully unknown, never a fabricated zero, and
		// durable identities/ownership are untouched.
		record.busy = null;
		record.pendingInput = null;
		record.inputSurface = false;
		record.backgroundTasks = null;
		record.backgroundShells = null;
		record.activeTasks = null;
		record.activeShells = null;
		record.activity = [];
		record.statusRevision += 1;
		this.#logSession(record, { event: "session.attach", outcome: "recovered", reason: "reconnected" });
		this.#logStatus(record, "reconnected");
		this.#safeChanged(record.id);
		record.activityRefreshAttempts = 0;
		record.activityRefreshEpisodeOpen = true;
		this.#maybeRequestFreshActivity(record, registration);
	}

	#onDisconnect(record: ManagedInstance, registration: { current?: InstanceStatusRegistration }): void {
		if (!this.#currentRegistration(record, registration)) {
			return; // stale/released/disposed disconnect event
		}
		this.#closeStartupInput(record, false);
		// Truthful process telemetry: the reporter is gone, the child may very
		// well still run. Never an exit, never an inferred "Idle" state; busy
		// and pending input collapse to null until a fresh reporter reports.
		record.busy = null;
		record.pendingInput = null;
		record.inputSurface = false;
		record.backgroundTasks = null;
		record.backgroundShells = null;
		record.activeTasks = null;
		record.activeShells = null;
		record.activityRefreshAttempts = 0;
		record.activityRefreshEpisodeOpen = false;
		record.activity = [];
		const lostSessionId = record.nativeSession?.sessionId;
		record.nativeSession = null;
		record.currentNativeSessionFile = undefined;
		record.label = PI_SESSION_NAME_UNAVAILABLE_LABEL;
		this.#logSession(record, { event: "session.attach", level: "warn", outcome: "disconnected", reason: "disconnected" });
		if (lostSessionId !== undefined) this.#logIdentityLoss(record, lostSessionId, "disconnected");
		this.#logStatus(record, "disconnected");
		this.#safeChanged(record.id);
	}

	/** Guard: the record is live and the event belongs to its active registration. */
	#currentRegistration(record: ManagedInstance, registration: { current?: InstanceStatusRegistration }): boolean {
		return this.#records.get(record.id) === record
			&& !this.#disposed
			&& record.registration !== undefined
			&& registration.current === record.registration
			&& !record.registrationReleased;
	}

	#failRunningInstance(record: ManagedInstance, errorCode: InstanceErrorCode): void {
		if (this.#records.get(record.id) !== record) {
			return;
		}
		if (record.ptyExited) {
			// Already-final exit: keep the truthful exited row.
			return;
		}
		record.error = publicInstanceError(errorCode);
		record.lifecycle = "error";
		this.#logStatus(record, LOGGED_ERROR_REASONS[errorCode], "failed");
		if (record.pty && !this.#stopping) {
			// A fatal display error while the PTY is alive must not leave an
			// untracked running process behind an error row: initiate a
			// bounded, owned graceful stop.
			void this.#gracefulStop(record, DEFAULT_SHUTDOWN_GRACE_MS, DEFAULT_SHUTDOWN_KILL_MS).catch(() => {});
		}
		this.#safeChanged(record.id);
	}

	#releaseRegistration(record: ManagedInstance): void {
		// A released (or never-completed) registration has no startup phase left.
		this.#closeStartupInput(record, false);
		// The child may have exited before consuming its initial request. Ownership
		// is discarded through the exact staged inode before the broker removes
		// its empty namespace; a foreign replacement is preserved.
		const startupPayload = record.startupPayload;
		record.startupPayload = undefined;
		startupPayload?.discard();
		if (record.registrationReleased) {
			return;
		}
		// Mark released before calling external code: release may synchronously
		// report a disconnect, which must already be stale at this point.
		record.registrationReleased = true;
		try {
			record.registration?.release();
		} catch {
			// The attempt is recorded but not confirmed; no-child removal stays
			// fail closed and never retries the external release.
			return;
		}
		// Positively settled: either there was no registration owned yet, or the
		// external release returned. Only this authorizes no-child removal.
		record.registrationReleaseSettled = true;
	}

	#disposeDataListener(record: ManagedInstance): void {
		try {
			record.dataDisposable?.dispose();
		} catch {
			// Listener disposal is best-effort during per-instance cleanup.
		}
		record.dataDisposable = undefined;
	}

	#disposeExitListener(record: ManagedInstance): void {
		try {
			record.exitDisposable?.dispose();
		} catch {
			// Listener disposal is best-effort once the child is known exited.
		}
		record.exitDisposable = undefined;
	}

	#disposeReadErrorListener(record: ManagedInstance): void {
		try {
			record.readErrorDisposable?.dispose();
		} catch {
			// The owned child exit remains the source of truth if disposal fails.
		}
		record.readErrorDisposable = undefined;
	}

	#releaseProfile(record: ManagedInstance): void {
		if (record.profileReleased) {
			return;
		}
		record.profileReleased = true;
		// A throwing admission release keeps the confirmed flag false (the
		// caller's existing propagation semantics are preserved); a later
		// idempotent call cannot silently claim success for it.
		record.profile?.release();
		record.profileReleaseSettled = true;
	}

	#resolveExitWaiters(record: ManagedInstance): void {
		const waiters = record.exitWaiters.splice(0);
		for (const waiter of waiters) {
			waiter();
		}
	}

	#waitForExit(record: ManagedInstance, ms: number): Promise<boolean> {
		if (record.ptyExited) {
			return Promise.resolve(true);
		}
		return new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				const index = record.exitWaiters.indexOf(waiter);
				if (index >= 0) {
					record.exitWaiters.splice(index, 1);
				}
				resolve(false);
			}, ms);
			const waiter = () => {
				clearTimeout(timer);
				resolve(true);
			};
			record.exitWaiters.push(waiter);
		});
	}

	/**
	 * Owned graceful stop of one child: ask the active authenticated public
	 * status registration to request native shutdown, bounded by the same grace
	 * deadline as the owned PTY exit wait. On POSIX, unavailable or failed
	 * control falls back to SIGTERM; Windows never treats a PTY signal as
	 * graceful and forces only through the owned handle's no-argument kill().
	 * Forced escalation remains bounded and owned-handle-only.
	 * Releases happen only in the exit handler (confirmed exit) — this routine
	 * never frees an admission for a child that never settled.
	 */
	#gracefulStop(record: ManagedInstance, graceMs: number, killMs: number, alreadyRequested = false): Promise<boolean> {
		const pty = record.pty;
		const hasPty = pty !== undefined && !record.ptyExited;
		const backend = record.nativeCodexBackend;
		const hasBackend = backend !== undefined && !backend.settled;
		if (!hasPty && !hasBackend) {
			return Promise.resolve(true);
		}
		if (record.stopPromise) {
			return record.stopPromise;
		}
		if (hasPty && pty !== undefined) {
			// #666: this ladder's forced escalation is one of the paths that can end the
			// child and so trigger the owned reader's release. That release must fit
			// inside this same stop budget: the cap is shortening-only, so a natural exit
			// well inside the window keeps its existing confirmation time, while a late
			// exit after an exhausted ladder can never renew time this stop already spent.
			ownedConptyReaderRecord(pty)?.settlement.limitConfirmationDeadline(Date.now() + graceMs + killMs);
		}
		// This row has begun its owned stop ladder, so its OPTIONAL native status source
		// is retired now: its callbacks stop immediately rather than reporting for a child
		// that is on its way out. Its staged private files are NOT released here — a child
		// that is stopping has not settled, and only its actual exit (or a required
		// reader's positive settlement) may say otherwise.
		this.#retireNativeStatusRun(record.nativeStatusRun);
		// The same stop reaches a second owned process: an owned backend of this row is
		// asked for its exact owned termination alongside the PTY ladder, and its record
		// stays unsettled — and this row stays live — until that backend settles itself.
		this.#retireOwnedCodexBackend(backend);
		// That request then gets its own settlement window INSIDE this same stop budget,
		// observed in parallel with the PTY ladder below so it never lengthens the stop.
		const backendSettled = this.#awaitOwnedCodexBackendSettled(backend, graceMs + killMs);
		const stopPromise = this.#runOwnedStop(
			record,
			hasPty ? pty : undefined,
			graceMs,
			killMs,
			alreadyRequested,
			backendSettled,
		);
		record.stopPromise = stopPromise;
		return stopPromise;
	}

	/**
	 * One row's complete owned stop: its PTY ladder and its owned backend's settlement
	 * window, both bounded, both required. The result is this row's honest answer — true
	 * only when every process this row owns positively settled — and a false here never
	 * releases ownership: the unsettled record, its barriers, and its private files stay.
	 */
	async #runOwnedStop(
		record: ManagedInstance,
		pty: InstancePty | undefined,
		graceMs: number,
		killMs: number,
		alreadyRequested: boolean,
		backendSettled: Promise<boolean>,
	): Promise<boolean> {
		const ptySettled = pty === undefined
			? true
			: await this.#runGracefulStop(
				record,
				pty,
				graceMs,
				killMs,
				alreadyRequested,
			);
		return ptySettled && await backendSettled;
	}

	/**
	 * Bounded observation of one owned backend's OWN settlement, as part of a stop.
	 *
	 * Retirement asks for the exact owned termination; this gives that request a window
	 * inside the stop budget that already exists, so a backend that does exit is honestly
	 * reported as settled, while one whose child or readers never finish is reported as
	 * remaining — with this manager still owning it, still refusing removal, and still
	 * keeping its files. Nothing here ever claims a settlement a timeout produced.
	 */
	async #awaitOwnedCodexBackendSettled(
		resource: OwnedNativeCodexBackendResource | undefined,
		budgetMs: number,
	): Promise<boolean> {
		if (resource === undefined || resource.settled) {
			return true;
		}
		let timer: NodeJS.Timeout | undefined;
		const window = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), budgetMs);
		});
		await Promise.race([
			// Settlement is already observed for its own sake; this second, bounded view of
			// the same promise exists only so a stop can report the truth it produced.
			Promise.resolve(resource.lease.settlement).then(() => undefined, () => undefined),
			window,
		]);
		if (timer) clearTimeout(timer);
		return resource.settled;
	}

	async #runGracefulStop(
		record: ManagedInstance,
		pty: InstancePty,
		graceMs: number,
		killMs: number,
		alreadyRequested = false,
	): Promise<boolean> {
		const startedAtMs = performance.now();
		// Register the actual-exit waiter before making any public request: a
		// synchronous PTY exit inside shutdown() must win over its acknowledgement.
		const graceExit = this.#waitForExit(record, graceMs);
		const registration = record.registration;
		let requestShutdown: InstanceStatusRegistration["shutdown"] = undefined;
		try {
			if (registration && !record.registrationReleased) {
				requestShutdown = registration.shutdown;
			}
		} catch {
			// A broken optional adapter is equivalent to unavailable control.
		}

		let requested = alreadyRequested;
		if (!alreadyRequested && registration && requestShutdown) {
			let requestTimer: NodeJS.Timeout | undefined;
			const requestTimeout = this.#shutdownPlatform === "win32" ? undefined : new Promise<{ kind: "request-timeout" }>((resolve) => {
				// Reserve half of the single grace window for POSIX SIGTERM to
				// produce an exit. A hung public request must not postpone its
				// fallback until immediately before forced SIGKILL.
				requestTimer = setTimeout(() => resolve({ kind: "request-timeout" }), Math.floor(graceMs / 2));
			});
			let request: Promise<boolean>;
			try {
				// Attach both fulfillment and rejection handlers immediately. A
				// hung or late public response can never outlive the grace wait as
				// an unhandled rejection or change owned-process truth.
				request = Promise.resolve(requestShutdown.call(registration)).then(
					(result) => validShutdownRequest(result),
					() => false,
				);
			} catch {
				request = Promise.resolve(false);
			}
			const first = await Promise.race([
				request.then((accepted) => ({ kind: "request" as const, accepted })),
				graceExit.then((exited) => ({ kind: "exit" as const, exited })),
				...(requestTimeout ? [requestTimeout] : []),
			]);
			if (requestTimer) clearTimeout(requestTimer);
			if (first.kind === "exit" && first.exited) {
				return true;
			}
			if (first.kind === "request") {
				requested = first.accepted;
			}
		}
		if (record.ptyExited) {
			return true;
		}

		// `requested` acknowledges only the public native request. It never
		// substitutes for the owned PTY's actual exit event.
		if (!requested && this.#shutdownPlatform !== "win32") {
			record.sigtermSent = true;
			try {
				pty.kill("SIGTERM");
			} catch {
				// Contained: the escalation still runs against the owned handle.
			}
			if (record.ptyExited) {
				return true;
			}
		}

		// This is the remainder of the original grace window, not a second
		// post-request grace period. On Windows-like injected policy, no PTY
		// signal is sent until the forced owned-handle escalation below.
		const settled = await graceExit;
		if (settled || record.ptyExited) {
			return true;
		}
		// Record the force attempt before invoking a native API that may throw or
		// partially complete; it is never evidence that the PTY actually exited.
		record.sigkillSent = true;
		try {
			// Public node-pty's Windows signal argument is unsupported; its
			// no-argument kill is the forced owned-handle operation there.
			if (this.#shutdownPlatform === "win32") {
				pty.kill();
			} else {
				pty.kill("SIGKILL");
			}
		} catch {
			// Contained: truthfully reported below if the child never settles.
		}
		const exited = await this.#waitForExit(record, killMs);
		if (!exited) {
			this.#logSession(record, {
				event: "session.exit", level: "error", outcome: "timeout",
				reason: this.#stopping ? "shutdown" : record.lifecycle === "error" ? "error" : "user",
				durationMs: performance.now() - startedAtMs,
			});
		}
		return exited;
	}

	/** Bounded stopping pass over owned children, sharing any existing stop ladder. */
	async #stopOwnedProcesses(graceMs: number, killMs: number): Promise<ShutdownResult> {
		const ownsWork = (record: ManagedInstance): boolean =>
			(record.pty !== undefined && !record.ptyExited)
			|| ownsUnsettledCodexBackend(record);
		const targets = [...this.#records.values()].filter(ownsWork);
		const outcomes = await Promise.all(targets.map(async (record) => {
			await this.#gracefulStop(record, graceMs, killMs);
			return { id: record.id, forced: ownedForceEscalationAttempted(record) };
		}));
		// Escalation is historical, but remaining is current truth after every
		// targeted ladder has completed: a late confirmed exit is not remaining. A row
		// counts as remaining while EITHER process it owns is unsettled, because an owned
		// backend whose child or readers never finished is a live process this manager
		// still owns even when its row's TUI already exited.
		// An owned backend's force attempt is historical too, so a retained row whose own
		// settled backend was force-escalated earlier is still reported, even though it is
		// no longer a stop target. Reporting only: targets and remaining are unchanged.
		const forcedIds = outcomes.filter((outcome) => outcome.forced).map((outcome) => outcome.id);
		for (const record of this.#records.values()) {
			if (!forcedIds.includes(record.id) && ownedCodexBackendForceEscalationAttempted(record.nativeCodexBackend)) {
				forcedIds.push(record.id);
			}
		}
		return {
			forcedIds,
			remainingIds: [...this.#records.values()].filter(ownsWork).map((record) => record.id),
		};
	}

	/**
	 * Strict source fence for one verified event: only the row still living in
	 * the map under this id, still holding this exact unreleased registration,
	 * still owning a live unstopped child, and still reporting the same current
	 * native conversation tuple may route a clipboard request. Everything else
	 * is dropped silently — never retried on a sibling, never logged, and never
	 * turned into a host-side result by this module.
	 */
	#forwardNativeClipboard(
		record: ManagedInstance,
		registration: InstanceStatusRegistration,
		event: NativeClipboardEvent,
	): void {
		const forward = this.#onNativeClipboard;
		if (forward === undefined) {
			return;
		}
		if (!this.#clipboardEventLive(record, registration, event)) {
			return;
		}
		try {
			forward(record.id, event);
		} catch {
			// The host's clipboard route is best effort; a refusal cannot break a
			// row or escape into the parser.
		}
	}

	/**
	 * The shared live-source fence for one captured copy event on this row: only the
	 * row still living in the map under this id, still holding this exact unreleased
	 * registration, still owning a live unstopped child, and still reporting the
	 * same current native conversation tuple may route anything. It is the unchanged
	 * local-route fence, reused for a viewer copy so neither route can weaken the
	 * other.
	 */
	#clipboardEventLive(
		record: ManagedInstance,
		registration: InstanceStatusRegistration,
		event: NativeClipboardEvent,
	): boolean {
		if (this.#disposed || this.#stopping
			|| this.#records.get(record.id) !== record
			|| record.registration !== registration || record.registrationReleased
			|| record.pty === undefined || record.ptyExited
			|| record.lifecycle !== "alive" || record.stopAdmissionClosed) {
			return false;
		}
		const nativeSession = record.nativeSession;
		return nativeSession !== null
			&& nativeSession.sessionId === event.sessionId
			&& nativeSession.epoch === event.sessionEpoch;
	}

	/**
	 * Route one host-captured Pi copy to the ONE viewer whose input this row last
	 * accepted.
	 *
	 * A hosted provider row never reaches this route: its captured copy is proved
	 * against its own `nvcli1` scope in {@linkcode #forwardNativeCliViewerCopy}, and
	 * the two copy families never mix on one receipt.
	 *
	 * The stored token is only a lookup commitment: delivery happens only after the
	 * unchanged live-source/tuple fence has re-passed, the viewer record has been
	 * re-read, and its CURRENT facts re-commit to exactly that token under THIS
	 * registration's key — including the CURRENT native tuple.
	 * So a retired or closed viewer, a viewer now showing another row, a replaced row,
	 * a released registration, a new run, a new native epoch, an ABA geometry change,
	 * or a newer viewer revision delivers nothing. Nothing is scanned, broadcast, or
	 * fallen back to the owner's local callback, no copy is attributed to the newest
	 * input or the highest dispatch id, and a throwing sink is contained: an async
	 * copy for an earlier dispatch still arrives with that dispatch's own origin.
	 */
	#forwardViewerNativeClipboard(
		record: ManagedInstance,
		registration: InstanceStatusRegistration,
		controller: HostCopyViewerController,
		event: NativeClipboardEvent,
	): boolean {
		if (!this.#clipboardEventLive(record, registration, event)) {
			return false;
		}
		const viewer = this.#viewers.get(controller.viewerId);
		const sink = viewer?.nativeClipboardSink;
		if (viewer === undefined || sink === undefined || viewer.sessionId !== record.id) {
			return false;
		}
		const facts = this.#viewerScopeFacts(viewer, record, registration);
		if (facts === undefined
			|| !verifyNativeViewerScopeToken(registration.bootstrap, controller.sourceToken, facts)) {
			return false;
		}
		const delivered: NativeViewerClipboardReceipt = Object.freeze({
			source: this.#viewerInputSourceFromFacts(facts, controller.sourceToken),
			event,
			dispatchId: controller.ordinal,
		});
		try {
			sink(delivered);
		} catch {
			// A viewer's own refusal cannot break a row or escape into the parser.
		}
		return true;
	}

	/**
	 * The ONE seam through which every byte the host writes to a hosted Pi child's
	 * PTY passes, for exactly the three admitted sources: local user input
	 * ({@linkcode write}), TerminalSurface protocol replies
	 * ({@linkcode #onQueryReply}), and admitted viewer-origin input
	 * ({@linkcode #writePiViewerInput}). The bytes go out RAW, exactly as a hosted
	 * provider row's always did: there is no encoder, no per-keystroke framing, and
	 * no child-side decoder, and every admission decision is made host-side by the
	 * caller immediately before this seam is invoked. A hosted provider row's viewer
	 * input is handed to its own PTY by {@linkcode #writeNativeCliViewerInput}, which
	 * carries its own ownership and process-incarnation fences.
	 *
	 * This seam changes nothing about ownership: a throwing write stays the caller's
	 * problem to report truthfully (a protocol reply fails the owned row, viewer
	 * input reports `unknown`), and nothing here queues, replays, or retargets a byte.
	 *
	 * Raw input is NOT an admission waiver. A hosted Pi row keeps the same fence the
	 * provider path enforces, re-checked here immediately before every byte leaves:
	 * {@linkcode
	 * #hostInputAdmissible} is re-checked here, on CURRENT facts, so a confirmed or
	 * in-flight Stop that leaves the row `alive` while its child is still running,
	 * a manager-wide stop, disposal, a superseded record, a released registration,
	 * or an exited PTY refuses BOTH remaining write sources — owner input (thrown)
	 * and automatic protocol replies (thrown, so the caller reports the owned-row
	 * failure) — and no byte reaches a child that is on its way out. The refusal is
	 * never a raw fallback, and ownership of the still-running child is retained so
	 * the stop path still settles on the real exit event. A hosted provider row's
	 * owner and protocol writes keep their unchanged behavior: this fence, and the
	 * separate process-incarnation fence on its viewer input path, are Pi-row
	 * machinery that never applied to them.
	 */
	#writeChildInput(record: ManagedInstance, pty: InstancePty, data: string | Buffer): void {
		if (!isNativeCliBackend(record.backend) && !this.#hostInputAdmissible(record, pty)) {
			throw new Error(
				`session-host: instance ${record.id} has no admitted host input seam; refusing input to a stopping or unowned child`,
			);
		}
		pty.write(data);
	}

	/** Forward one surface's bounded diagnostics; delivery failures stay contained. */
	#safeTerminalDiagnostic(id: string, event: TerminalDiagnosticEvent): void {
		try {
			this.#onTerminalDiagnostic?.(id, event);
		} catch {
			// The frontend sink owns its own failures; parsing continues.
		}
	}

	/** Contains host callback failures; lifecycle callbacks of the manager never break rows. */
	#safeChanged(id: string | undefined): void {
		if (this.#disposed || !this.#onChange) {
			return;
		}
		try {
			if (id !== undefined) {
				this.#onChange(id);
			}
		} catch {
			// Contained: frontend change hooks are never load-bearing here.
		}
	}
}

/** One macrotask yield so concurrent create/shutdown interleavings are real. */
function yieldCheckpoint(): Promise<void> {
	return new Promise<void>((resolve) => setImmediate(resolve));
}
