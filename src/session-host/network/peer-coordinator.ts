/**
 * Owned peer coordinator for the network sidebar (issue #482).
 *
 * This is the single backend authority behind the pure sidebar DTOs in
 * `peer-ui-protocol.ts`. It owns, for one host lifecycle:
 *
 * - the optional receiving side (see `peer-receiving.ts`, which owns the listener,
 *   inbound bindings, and receiving authority) and the roster metadata bridge
 *   attached to the SAME owning-host inventory service (never a second roster);
 * - the outgoing side (see `peer-destinations.ts`, which owns every connection to
 *   another host, direct or routed, its roster viewer and last observation, and its
 *   reconnect timers), which this coordinator borrows through leases and views;
 * - the one selected outgoing content stream (see `peer-content-stream.ts`, which
 *   owns the selection, its attempts, endpoint, native input gate, and retirement),
 *   which this coordinator tells about lost connections, rosters, and shutdown;
 * - the exact live consent handles (an incoming {@link PeerPairingRequest} or the
 *   first-use server-key approval) that an opaque DTO id maps onto;
 * - the protected preferences document (hosting intent, Auto, bell, saved
 *   destinations) and the trust store's remembered-key slots.
 *
 * Boundaries that shape the implementation:
 *
 * - Importing and constructing this module creates no key material, file,
 *   directory, socket, listener, or timer. A fresh, default-disabled start only
 *   READS existing protected state. Startup also restores roles the operator
 *   explicitly saved before: saved hosting intent can bind the saved listener,
 *   and eligible saved Auto reconnect attempts can open an outgoing connection.
 *   Startup never generates an identity, pairs, prompts for an unknown key, or
 *   replaces a changed pin; only explicit Enable/Connect does that.
 * - A saved, unavailable, changed, or unsafe trust document is reported as
 *   unavailable and never regenerated, defaulted, or overwritten.
 * - Consent decisions are re-checked against the exact live request/attempt
 *   epoch here even after Main's written-frame fence. A snapshot is display
 *   only: every protected metadata write is authorized by the current trust
 *   store and the exact channel key.
 * - Auto reconnect is off by default. When on, it attempts only destinations
 *   with successful connection history, a currently remembered pin, no explicit
 *   suppression, and no terminal authorization failure. It never pairs, never
 *   prompts for an unknown key, and never replaces a changed pin.
 * - Disconnect suppresses automatic reconnection until an explicit Connect;
 *   Remove forgets only this side's endpoint and remembered key; Revoke removes
 *   only this side's receiving permission. None of them stops a remote session,
 *   closes the owning-host manager, or changes the opposite direction.
 * - An unconfirmed retirement — of the receiving side, an outgoing connection, or a
 *   content endpoint — is sticky for the lifecycle: shutdown rejects with the fixed
 *   close error so the caller keeps ownership.
 *
 * The UI-facing consent windows are deliberate: a receiving human window of two
 * minutes, the same window for the local first-use server-key confirmation, and a
 * pairing-response deadline that allows the remote two-minute window plus finite
 * commit/reply overhead. Transport defaults themselves are unchanged.
 *
 * The native viewport content lane is wired through THIS coordinator and nothing
 * else (see `peer-content.ts` for the contracts). Incoming content channels arrive
 * on the SAME optional listener under the SAME current directional receiving grant,
 * attached to the SAME owning-host service the roster metadata bridge already uses;
 * without a content source the listener keeps refusing content upgrades. Outgoing
 * content is globally singular: at most ONE destination, owner run, and owner row is
 * selected at a time, over ONE dedicated content channel with ONE reconciler task and
 * ONE latest intent/viewport, all owned by `peer-content-stream.ts`, while every
 * other connected host keeps metadata only. Selecting content never pairs, never
 * creates an identity, never prompts for or replaces a pin, never implicitly connects
 * or retries, and never disposes the borrowed destination client. Every new resource
 * is registered through the existing owned-work tracking and retired through the
 * existing bounded settlement graph, so an unconfirmed content or inbound-binding
 * retirement stays the sticky, ownership-retaining failure it already is instead of
 * becoming a fabricated clean close.
 *
 * The one owner-routed Close controller (see `peer-close.ts`) rides that SAME
 * already-connected metadata viewer under the same verified pin and destination
 * epoch. It selects nothing, opens nothing, and removes nothing locally: the
 * owner's own Main provider decides and acts, and only the owner's next
 * authoritative snapshot can change the roster projection.
 *
 * The one ROWLESS owner-create controller (see `peer-create.ts`) rides that same
 * lane under the same verified pin, connection lease, and owner run: it needs no
 * row, selection, native tuple, viewer, or display fact, creates no local row, and
 * selects and focuses nothing. The owner's own Main provider is the only thing
 * that can start a child, and only from the owner's exact current run.
 *
 * The one owner-rename controller (see `peer-rename.ts`) rides that same lane and
 * names one row's EXACT observed native conversation tuple (id plus epoch) in the
 * owner's exact current run, under the same verified pin and connection lease. It
 * keeps no name of its own: there is no second name store, no optimistic caption,
 * and no alias — a confirmed rename becomes visible only through the owner's next
 * complete authoritative roster snapshot, exactly like every other roster fact.
 *
 * The optional NATIVE lane rides that same lane and no other. As a REQUESTER this
 * coordinator offers it, adopts the owner's advertised target catalog only with the
 * complete roster snapshot that published it, and returns those targets to nothing
 * on a stale observation, a disconnect, a resync, or a run replacement; its one
 * create controller then exposes one optional native create that names one exact
 * advertised backend and target id and shares the Pi create's single in-flight slot
 * and single monotonic attempt number. As an OWNER it forwards the pair Main
 * injected — a native create provider and an explicit target catalog — never
 * wrapping or calling either, and acknowledges the lane only when both arrived.
 * There is no second create manager, no native target store, no poll loop, and no
 * local row, selection, or focus change anywhere on this path; a requester's own
 * configured native targets are never addressed, merged, or defaulted.
 *
 * Native AVAILABILITY (#493) is one more description on that lane, not state: an
 * owner whose Main declared `nativeCliAvailability` (a provider that freshly probes
 * launchability on each read) acknowledges it beside the native lane, and each
 * destination DTO then says `availability: "probed"`; every other owner's catalog is
 * `unknown`. The one explicit `refreshNativeTargets` request is the existing viewer
 * resync on an already-connected, availability-negotiated destination with no
 * owner request outstanding — never a connect, pair, retry, or poll — and its
 * result lands only in the ordinary roster observation.
 *
 * Native input and text copies for that selected stream exist only with explicit
 * `nativeIo` callbacks (the production Main supplies them by default). Without
 * them this coordinator is exactly the previous display-only one: no native
 * capability is offered, no input or copy callback exists, and both controller
 * primitives stay inert. With them, the owner-side endpoint's native support and
 * every outgoing endpoint's negotiation are fixed for the lifecycle, and each
 * protected write is gated by the current selection/peer/pin/run/row/source
 * fences, THIS viewer's current remote input/copy preference, AND the caller's own
 * dynamic written-source proof, with the preference, fences, and change
 * generations re-proved after that proof returns; copies reach only the current
 * initiating endpoint's callback while that preference is on, and this
 * coordinator still emits no OSC 52, reads no clipboard, and writes no terminal.
 *
 * The viewer preference changes only what THIS host forwards from its own
 * displayed remote pane. Applying it never restarts, disconnects, or reconnects
 * anything, never re-negotiates or revokes owner framing, never changes Hosting,
 * Auto, a grant, or another viewer, and never cancels owner work already accepted.
 * The separate owner policy for exposing remote saved-history deletion is a live
 * readable fact here ({@link PeerCoordinatorWithHistoryPolicy}). The independent
 * owner opt-in for remote configuration of persisted Review settings is likewise
 * readable live through {@link PeerCoordinatorWithRemoteReviewSettings}; it never
 * changes identity, trust, connections, grants, host permissions, Review
 * configuration, or another saved setting.
 *
 * The optional Saved catalog exchange (see `peer-saved.ts`) rides the SAME
 * metadata lane in two independent halves. OWNER serving exists only when the
 * caller supplies its real Saved catalog view factory: the existing roster
 * bridge then acknowledges the capability, creates at most one view per channel
 * binding lazily after an authorized request, and reads this coordinator's live
 * delete policy at every decision; every actual policy change is pushed to the
 * existing bindings as a description, never as a roster refresh. REQUESTER use
 * exists only with the explicit `savedViewer` opt-in: the viewer then offers the
 * capability, the destination DTO describes support and the owner's (never this
 * host's) delete exposure, and the one {@link PeerSavedController} rides the
 * same verified pin, connection lease, and exact owner run fences as Close and
 * Create. Neither half is gated by native input/copy, a content selection, or
 * the other half, and without either option nothing about the lane changes.
 *
 * The optional Review-settings exchange (see `peer-review-settings.ts`) rides that
 * SAME metadata lane in the same two independent halves. OWNER serving exists only
 * when the caller supplies its real load/save provider: the existing roster bridge
 * then acknowledges the capability, pairs that provider with this coordinator's LIVE
 * remote opt-in (which it re-reads at every admission, before every reply and payload
 * frame, and for the descriptive publication), and pushes every ACTUAL policy change —
 * including loss of the protected settings or of their authority, and close — to the
 * existing bindings as a description, never a roster refresh. REQUESTER use is the
 * coordinator's own two methods, `loadRemoteReviewSettings` and
 * `saveRemoteReviewSettings`: they ride the same verified pin, connection lease, and
 * exact owner run fences as Close, Create, Rename, and Saved, carry only one opaque
 * bounded UTF-8 JSON envelope this coordinator never interprets, and are reached
 * through a narrow optional interface rather than any model-facing tool. A destination
 * whose live description is absent, unknown, or Off is never eligible, and nothing on
 * this path queues, retries, replays, cancels, or implicitly connects anything.
 */

import { randomUUID } from "node:crypto";

import type { OwningHostService } from "../owning-host-service";
import type {
	PeerUiCommand,
	PeerUiHost,
	PeerUiHostReviewSettings,
	PeerUiSettings,
	PeerUiSnapshot,
	PeerUiStorage,
	PeerUiStorageProblem,
	PeerUiStorageRepair,
	PeerUiStorageRepairAdmission,
	PeerUiTrustedPeer,
} from "../peer-ui-protocol";
import type { WorkspaceCreation } from "../workspace-creation";
import type { PeerByteChannel } from "./channel";
import { hostname } from "node:os";
import type { SessionPeerNetwork } from "../session-peer-directory";
import { sessionPeerHostId, type SessionPeerRequest, type SessionPeerResponse } from "../session-peer";
import { PeerRoutes } from "./peer-routes";
import { peerKeysEqual, peerKeyFromSpki, type PeerKey } from "./identity";
import { ownedTimer, settledWithinDeadline } from "./owned-deadline";
import { createPeerClient } from "./peer-client";
import { createPeerHost, type PeerPairingRequest } from "./peer-host";
import { PeerConsents, UNKNOWN_PEER_LABEL } from "./peer-consents";
import {
	copyNativeTargets,
	copyRoster,
	copyHostObservation,
	PeerDestinations,
	type AutoRetryTimer,
	type DestinationLease,
	type DestinationView,
	type ReconnectWatch,
	type RosterObservation,
} from "./peer-destinations";
export { DEFAULT_AUTO_RECONNECT_DELAYS_MS } from "./peer-destinations";
import { PeerReceiving, peerHandleFor, type ListenerFailure } from "./peer-receiving";
import { attachSessionContentViewer } from "./session-content-client";
import {
	createSessionContentHost,
	type SessionContentHost,
	type SessionContentSource,
} from "./session-content-host";
import type {
	PeerContentController,
	PeerContentObservation,
	PeerCoordinatorWithContent,
	PeerNativeIoCallbacks,
} from "./peer-content";
import { PeerContentStream } from "./peer-content-stream";
import type { OwnerCloseHandler, PeerCloseController, PeerCloseResult, PeerCloseTarget, PeerCoordinatorWithClose } from "./peer-close";
import type { OwnerRecoverHandler, PeerRecoverController, PeerRecoverResult, PeerRecoverTarget } from "./peer-recover";
import {
	isOwnerCreateRunStillCurrent,
	isOwnerCreateWorkspace,
	readOwnerCreationField,
	findRemoteNativeCliTarget,
	type OwnerCreateHandler,
	type OwnerSessionSpawnHandler,
	type OwnerSessionSpawnRequest,
	type PeerSpawnTarget,
	captureOwnerSessionSpawn,
	type OwnerNativeCliTargetSource,
	type OwnerNativeCreateHandler,
	type PeerCreateController,
	type PeerCreateOptions,
	type PeerCreateResult,
	type PeerCreateTarget,
	type PeerNativeCreateTarget,
	type PeerNativeTargetsRefreshResult,
	type PeerCoordinatorWithCreate,
	type RemoteNativeCliTarget,
} from "./peer-create";
import { isNativeCliBackend, isNativeCliTargetId } from "../session-backend";
import {
	isOwnerCodexRenameRowStillCurrent,
	isOwnerCodexRenameRequest,
	isOwnerRenameTupleStillCurrent,
	type OwnerCodexRenameHandler,
	type OwnerCodexRenameRequest,
	type OwnerRenameHandler,
	type PeerCoordinatorWithRename,
	type PeerCodexRenameResult,
	type PeerCodexRenameTarget,
	type PeerRenameController,
	type PeerRenameOptions,
	type PeerRenameResult,
	type PeerRenameTarget,
} from "./peer-rename";
import {
	isOwnerSavedIdentifier,
	isOwnerSavedQuery,
	isOwnerSavedScalar,
	type OwnerSavedCatalogViewFactory,
	type OwnerSavedDeleteFacts,
	type OwnerSavedDeleteRequest,
	type OwnerSavedListRequest,
	type OwnerSavedResumeFacts,
	type OwnerSavedResumeRequest,
	type OwnerSavedSearchRequest,
	type OwnerSavedWindowFacts,
	type OwnerSavedWindowRequest,
	type PeerCoordinatorWithSaved,
	type PeerSavedController,
	type PeerSavedControllerOptions,
	type PeerSavedDeleteTarget,
	type PeerSavedListTarget,
	type PeerSavedResult,
	type PeerSavedResumeTarget,
	type PeerSavedSearchTarget,
	type PeerSavedWindowTarget,
} from "./peer-saved";
import {
	copyReviewSettingsPayload,
	type OwnerReviewSettingsHandler,
	type OwnerReviewSettingsPolicyState,
	type PeerReviewSettingsLoadOutcome,
	type PeerReviewSettingsNotSentReason,
	type PeerReviewSettingsResult,
	type PeerReviewSettingsSaveOutcome,
} from "./peer-review-settings";
import {
	DEFAULT_PEER_PREFERENCES,
	MAX_PEER_DESTINATIONS,
	isValidPeerEndpointHost,
	openPeerPreferencesStoreWithPermissions,
	validatePeerPreferences,
	type PeerDestination,
	type PeerPreferences,
	type PeerPreferencesStore,
} from "./peer-preferences-store";
import { openPeerStateStore } from "./peer-state";
import { createPeerStatePermissionPolicy } from "./peer-state-permissions";
import { openPeerStateStoreWithPermissions, type PeerStateStore } from "./peer-state-store";
import type { PeerStatePermissionPolicy } from "./peer-state-permission-policy";
import { peerStorageDiagnostic } from "./peer-storage-diagnostics";
import {
	assessPeerStorageProtection,
	repairPeerStorageProtection,
	type PeerStorageAssessment,
	type PeerStorageRemediationOptions,
	type PeerStorageRepairReport,
} from "./peer-storage-remediation";
import {
	isValidPeerLabel,
	peerError,
	type PeerTransportBounds,
} from "./protocol";
import { isValidNativeSessionId, isValidRenameName } from "../protocol";
import { isRosterBridgeIdentifier } from "./roster-bridge-protocol";
import { logApplicationEvent } from "../application-events";
import {
	channelCloseReason,
	transportFailureReason,
	type NetworkEventReason,
} from "./network-events";
import {
	attachRosterBridgeViewer,
	type RosterBridgeSavedViewer,
	type RosterBridgeReviewSettingsViewer,
	type RosterBridgeViewer,
} from "./roster-bridge-client";
import { createRosterBridgeHost, type RosterBridgeHost } from "./roster-bridge-host";
import { type HostObservation } from "../host-observation";

export function machineLabel(): string {
	try {
		const name = hostname();
		if (isValidPeerLabel(name)) return name;
	} catch { /* No OS host name available. */ }
	return "pi-session-host";
}

/** The real human approval window in the sidebar; never a grant lifetime. */
export const PEER_UI_CONSENT_WINDOW_MS = 120_000;

/** Finite commit/reply overhead allowed after the remote human window elapses. */
export const PEER_UI_PAIRING_RESPONSE_OVERHEAD_MS = 30_000;

/** Outgoing pairing deadline: the remote human window plus finite overhead. */
export const PEER_UI_PAIRING_RESPONSE_TIMEOUT_MS =
	PEER_UI_CONSENT_WINDOW_MS + PEER_UI_PAIRING_RESPONSE_OVERHEAD_MS;

/**
 * Fixed shutdown failure: at least one owned local network resource could not be
 * confirmed settled. The caller must keep whatever ownership it holds; this is
 * never reported as a successful close.
 */
export class PeerCoordinatorCloseError extends Error {
	readonly code = "PEER_COORDINATOR_CLOSE_UNCONFIRMED";

	constructor() {
		super("peer coordinator shutdown could not be confirmed");
		this.name = "PeerCoordinatorCloseError";
	}
}

export function isPeerCoordinatorCloseError(value: unknown): value is PeerCoordinatorCloseError {
	return value instanceof PeerCoordinatorCloseError;
}

/**
 * The OWNER-side remote saved-history deletion exposure policy, read live.
 *
 * This is the one policy fact the owner-side Saved exchange consults on every
 * delete decision and policy publication (only when the caller supplied a Saved
 * catalog view factory); it is not a registry, lease, grant, or receiving
 * permission, it does not gate this host's own local Saved deletion, and it is
 * not a viewer-side toggle. Reading it enables nothing.
 */
export interface PeerCoordinatorWithHistoryPolicy {
	/**
	 * `true` only while this coordinator holds a loaded, valid settings document
	 * whose effective `remoteHistoryDeleteEnabled` is on (absent in the document is
	 * on; an explicit saved Off is off). Before start, after close, and while the
	 * protected settings are unavailable it is `false` (fail closed).
	 */
	readRemoteHistoryDeleteEnabled(): boolean;
}

/**
 * The OWNER-side opt-in for remote configuration of this host's persisted Review
 * settings, read live. It is a saved preference, not a grant: reading it enables
 * nothing and changes no identity, trust, connection, host permission, Review
 * configuration, or other setting.
 */
export interface PeerCoordinatorWithRemoteReviewSettings {
	/**
	 * `true` only while this coordinator holds a loaded, valid settings document
	 * whose effective `remoteReviewSettingsEnabled` is on (absent in the document is
	 * off; only an explicit saved On is on). Before start, after close, and while the
	 * protected settings are unavailable it is `false` (fail closed).
	 */
	readRemoteReviewSettingsEnabled(): boolean;
}

/**
 * Longest bounded wait one caller may ask of the coordinator's ALREADY RUNNING
 * automatic reconnect for one remote Review-settings request. It is one longest
 * automatic reconnect interval: a longer value is refused rather than honoured,
 * and no value at all makes the coordinator wait for nothing.
 */
export const PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS = 30_000;

/**
 * One requester-side remote Review-settings request: this side's local
 * saved-destination handle plus the exact owner run it names. `hostId` is a local
 * action handle and never crosses the wire; `hostRunId` is REQUIRED input naming
 * the exact owner run this side last observed, and it is never rewritten to a
 * newer one. Unknown extra fields (a UI intent's request id, a form generation, a
 * drawn-frame token, a path) are never forwarded.
 */
export interface PeerRemoteReviewSettingsTarget {
	readonly hostId: string;
	readonly hostRunId: string;
}

/**
 * One save: the same destination and exact owner run, plus the exact opaque
 * envelope bytes to hand the owner. The bytes are validated only as one bounded
 * well-formed UTF-8 JSON value and copied once at admission; no field of the
 * envelope is read, interpreted, logged, or stored here, and the caller's copy is
 * never aliased.
 */
export interface PeerRemoteReviewSettingsSaveTarget extends PeerRemoteReviewSettingsTarget {
	readonly payload: Uint8Array;
}

/**
 * The caller's own controls for one remote Review-settings request.
 *
 * - `stillCurrent` is REQUIRED: `true` only while the caller still owns this exact
 *   logical read (or the actually written frame it built the save from). It runs at
 *   admission and again inside the ordered write that is about to call the
 *   transport, with this side's own destination facts re-proved after it returns. A
 *   missing, non-function, `false`, or throwing proof refuses before any write.
 * - `signal` optionally abandons the caller's own interest. It is honoured before
 *   any byte is handed to the transport (including during an optional reconnect
 *   wait); it never cancels, replays, or re-sends bytes already submitted, and an
 *   already-submitted request keeps reporting the transport's own honest answer.
 * - `waitForReconnectMs` optionally waits, at most that long, for this destination's
 *   ALREADY RUNNING automatic reconnect to restore this exact destination, pin, and
 *   owner run. It is entered only while such an automatic attempt is genuinely
 *   pending or in flight AND the missing half is that binding itself: a destination
 *   that is connected is never held open for anything, an owner that is simply Off
 *   never waits, and a restored binding whose owner already described itself Off ends
 *   the wait at once instead of holding it for a policy flip. It never connects,
 *   pairs, retries, or re-dials anything of its own, and it is refused (not clamped)
 *   when it is not an integer in `[1, PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS]`.
 */
export interface PeerRemoteReviewSettingsOptions {
	readonly stillCurrent: () => boolean;
	readonly signal?: AbortSignal;
	readonly waitForReconnectMs?: number;
}

export type PeerRemoteReviewSettingsLoadResult = PeerReviewSettingsResult<PeerReviewSettingsLoadOutcome>;

export type PeerRemoteReviewSettingsSaveResult = PeerReviewSettingsResult<PeerReviewSettingsSaveOutcome>;

/**
 * The requester side of the optional Review-settings exchange, reached through
 * these two coordinator methods rather than through any model tool: the owner's
 * persisted Review configuration is not a model-facing surface, and nothing here
 * interprets it. They ride the destination's existing connected metadata viewer
 * under the same verified pin, connection lease, and exact owner run as Close,
 * Create, Rename, and Saved, and they need no selection, displayed row, native
 * tuple, focus, lease, or on-demand connection.
 *
 * Every method never throws and never surfaces a raw error. `not-sent` is returned
 * only with positive proof that no byte reached the transport; an `owner-result` is
 * exactly what the captured request observed for its own exact owner run; anything
 * else is `unknown`, which is never retried, replayed, reconnected, or cancelled.
 * A save that may have reached the owner is therefore never replayed.
 *
 * Optional so an older coordinator or a fake stays representable (a caller holding
 * one simply finds the methods absent and asks nothing); a coordinator built without
 * an owner-side provider on the far end keeps answering `not-sent` with
 * `capability-unsupported`.
 */
export interface PeerCoordinatorWithRemoteReviewSettingsExchange {
	loadRemoteReviewSettings(
		target: PeerRemoteReviewSettingsTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsLoadResult>;
	saveRemoteReviewSettings(
		target: PeerRemoteReviewSettingsSaveTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsSaveResult>;
}

/**
 * The explicit, human-confirmed storage permission repair (Refs #494). Present
 * on every production coordinator; Main reaches it only after its own written
 * confirmation fence.
 */
export interface PeerCoordinatorWithStorageRepair {
	repairStorageProtection(generation: number): Promise<PeerUiStorageRepairAdmission>;
}

const NOTICE = Object.freeze({
	preferencesUnavailable: "Network settings are unavailable; saved values could not be read.",
	preferencesUnsaved: "Network settings could not be saved.",
	trustUnavailable: "Network identity and trust state are unavailable.",
	identityUnavailable: "A network identity could not be created or loaded.",
	listenerBindFailed: "The listener could not bind the saved address and port.",
	listenerCloseUnconfirmed: "The listener could not be confirmed stopped; its port stays owned until Pi restarts.",
	listenerIdentityMissing: "Saved hosting needs an identity that is no longer present; enable hosting again.",
	invalidRequest: "The network request was ignored.",
	actionFailed: "The network action could not be completed.",
	invalidBind: "Enter an explicit bind address and port.",
	invalidDestination: "Enter a name, host, and port for the destination.",
	invalidAddress: "Enter an explicit destination address.",
	tooManyDestinations: "No more destinations can be saved.",
	unknownDestination: "That saved destination is no longer available.",
	staleDestination: "That saved destination changed while its address was being edited; nothing was changed.",
	unknownPeer: "That peer receiving permission is no longer available.",
	removeUnsaved: "Removal could not be saved.",
	pinNotCleared: "The saved host key could not be cleared.",
	revokeFailed: "The receiving permission could not be revoked.",
	storageRepairStale: "Network storage changed since the repair was shown; nothing was changed. Review it again.",
	storageRepairBusy: "Network work is active; disable hosting and disconnect before repairing. Nothing was changed.",
	storageRepairUnavailable: "The permission repair is not available now; nothing was changed.",
	storageRepairUnchanged: "No permission was changed; see the storage status above.",
	storageRestartRequired: "Restart Pi to reopen Network; no Network action runs before that.",
});

const LISTENER_NOTICE: Readonly<Record<ListenerFailure, string>> = Object.freeze({
	"bind-failed": NOTICE.listenerBindFailed,
	"identity-missing": NOTICE.listenerIdentityMissing,
	"identity-unavailable": NOTICE.identityUnavailable,
	"trust-unavailable": NOTICE.trustUnavailable,
	"close-unconfirmed": NOTICE.listenerCloseUnconfirmed,
});

/** Shown for a destination that connected before but no longer has a remembered key. */
const SAVED_KEY_MISSING = "The saved host key is missing; connect explicitly to confirm it again.";

/** Test-only fixture seams. Production callers pass nothing. */
export interface PeerCoordinatorTestHooks {
	/** Bounded positive automatic reconnect delays (fixture speed only). */
	readonly autoReconnectDelaysMs?: readonly number[];
	/** Replace only the retry clock, keeping real transport and authentication. */
	readonly autoRetryScheduler?: (operation: () => void, delayMs: number) => AutoRetryTimer;
	/** Bounded human consent window override (fixture speed only). */
	readonly consentWindowMs?: number;
	/** Injected protection policy for synthetic preferences fixtures. */
	readonly preferencesPermissions?: PeerStatePermissionPolicy;
	/** Injected protection policy for synthetic trust-store fixtures. */
	readonly peerStatePermissions?: PeerStatePermissionPolicy;
	/** Injected lower-level transport bounds for controlled coupling fixtures. */
	readonly hostBounds?: Partial<PeerTransportBounds>;
	readonly clientBounds?: Partial<PeerTransportBounds>;
	/**
	 * Fixture-only: wrap one already-authenticated outgoing channel so a test can
	 * control or fail its LOCAL closure. It is applied to the metadata channel of a
	 * destination client and, when one is opened, to that same client's dedicated
	 * content-lane channel — which is the only way a test can speak the content
	 * protocol directly at the selected-stream endpoint. Production callers never
	 * pass it.
	 */
	readonly wrapClientChannel?: (channel: PeerByteChannel) => PeerByteChannel;
	/**
	 * Fixture-only replacements for the explicit storage remediation backend, so a
	 * test can drive a partial, refused, or throwing outcome deterministically.
	 * Production uses the real read-only assessment and repair entry points.
	 */
	readonly storageRemediation?: {
		readonly assess?: (options: PeerStorageRemediationOptions) => PeerStorageAssessment;
		readonly repair?: (options: PeerStorageRemediationOptions) => PeerStorageRepairReport;
	};
}

export interface PeerCoordinatorOptions {
	readonly onSessionMessage?: (fromHostId: string, request: SessionPeerRequest, signal: AbortSignal) => Promise<SessionPeerResponse>;
	/** Canonical Pi agent directory owned by the caller's host lifecycle. */
	readonly agentDir: string;
	/** The host's one authoritative inventory source (never a proxy roster). */
	readonly inventory: Pick<OwningHostService, "watchInventory">;
	/**
	 * The SAME owning-host service instance already supplied as `inventory`, narrowed
	 * to the read-only native viewport capabilities the owner side of the content
	 * lane needs. It is never a clone or a second roster/content source. Absent means
	 * this host never accepts an incoming content lane: the listener keeps refusing
	 * content upgrades exactly as it does today, and no content watch or viewer is
	 * ever registered. It grants nothing by itself — every protected content request
	 * is still authorized by the current directional receiving grant.
	 */
	readonly contentSource?: SessionContentSource;
	/**
	 * The host's ONE owner-side Close provider, supplied by Main, which already
	 * owns the only manager, the only roster, and the only row-removal path.
	 *
	 * The owner bridge offers the optional Close capability only when this provider
	 * is present, and every request is reauthorized against the current TLS-proved
	 * peer key and current directional receiving grant before it is reached. The
	 * coordinator never wraps it: Main's own row-stop lifecycle owns the operation,
	 * and a host that supplies nothing (or an old peer that never negotiated the
	 * capability) behaves exactly as it does today.
	 */
	readonly closeOwnedSession?: OwnerCloseHandler;
	/** The host's one exact-slot recovery provider (#922), supplied by Main like Close. */
	readonly recoverOwnedSession?: OwnerRecoverHandler;
	/**
	 * The host's ONE rowless owner-create provider, supplied by Main, which already
	 * owns the only manager, the only run identity, and the only launch path.
	 *
	 * The owner bridge offers the optional create capability only when this provider
	 * is present, and every request is reauthorized against the current TLS-proved
	 * peer key and current directional receiving grant immediately before it is
	 * reached. The coordinator never wraps it and never emulates a create: Main's own
	 * launch lifecycle owns the operation, and a host that supplies nothing (or an
	 * old peer that never negotiated the capability) behaves exactly as it does
	 * today.
	 */
	readonly createOwnedSession?: OwnerCreateHandler;
	/** Main's optional exact prompted launcher; absent means no negotiated support. */
	readonly spawnOwnedSession?: OwnerSessionSpawnHandler;
	/**
	 * The host's ONE owner-side rename provider, supplied by Main, which already owns
	 * the only manager, the only verified native-name seam, and the only roster.
	 *
	 * The owner bridge offers the optional rename capability only when this provider
	 * is present AND the peer offered it, and every request is reauthorized against the
	 * current TLS-proved peer key and current directional receiving grant before it is
	 * reached. The coordinator never wraps it and never renames anything itself: Main's
	 * own verified rename operation owns the write, and a host that supplies nothing
	 * (or an old peer that never negotiated the capability) behaves exactly as it does
	 * today. This option grants no requester anything and stores no name here.
	 */
	readonly renameOwnedSession?: OwnerRenameHandler;
	/**
	 * The host's ONE owner-side NATIVE create provider, supplied by Main, which
	 * already owns the only manager, the only run identity, and the only launch path
	 * (it applies its own existing `startSession({ workspace, backend,
	 * nativeCliTarget })` semantics; it is never an interactive local create).
	 *
	 * It is paired with {@link PeerCoordinatorOptions.nativeCliTargets}: supplying
	 * exactly one of the two is refused at construction, and supplying neither keeps
	 * this host the metadata/close/create/rename/Saved owner it was, because the
	 * native lane is then never acknowledged by either side. Supplying both grants
	 * nothing by itself: every request is reauthorized against the current TLS-proved
	 * peer key and current directional receiving grant immediately before it is
	 * reached, and the owner re-proves the exact advertised target itself.
	 */
	readonly nativeCreateOwnedSession?: OwnerNativeCreateHandler;
	/**
	 * The host's live native target catalog reader: the explicit list of owner
	 * targets this host really advertises, read from its own existing configuration.
	 * The coordinator stores no copy, mirrors nothing, polls nothing, and never calls
	 * it to resolve or launch anything — it exists so the owner can state, and
	 * re-prove, exactly which of ITS targets exist right now. A requester's own
	 * configured native targets are never merged in, substituted, or defaulted.
	 *
	 * It may answer synchronously (configuration only) or with a promise (a fresh
	 * read-only launch probe); the owner bridge awaits it within its existing
	 * deadlines and re-proves every scope fact afterwards.
	 */
	readonly nativeCliTargets?: OwnerNativeCliTargetSource;
	/**
	 * OWNER side: the explicit declaration that {@link PeerCoordinatorOptions.nativeCliTargets}
	 * performs a FRESH read-only launch probe on every read (#493). Only `true`, and
	 * only together with the native pair, lets the owner bridge acknowledge native
	 * availability; absent or `false` keeps the catalog configuration-only (unknown
	 * availability to requesters). It is a description, never a permission or grant,
	 * and it changes no admission or re-proof. A non-boolean value, or `true`
	 * without the native pair, is refused at construction.
	 */
	readonly nativeCliAvailability?: boolean;
	/**
	 * OWNER side: Main's read-only machine observation reader. It is independent
	 * of the native create/target pair, so a Pi-only owner can advertise its own
	 * platform, architecture, CPU, and mount/free bytes when a negotiated viewer
	 * asks for a roster snapshot. The bridge samples it on subscription and resync;
	 * it never derives owner facts from a viewer or grants any operation.
	 */
	readonly hostObservation?: (force?: boolean) => Promise<HostObservation>;
	/**
	 * OWNER side (#493): the explicit declaration that EVERY creation provider
	 * supplied here (blank create, native create, prompted spawn) honors the
	 * optional `createWorkspace` request field. Only `true` lets the owner bridge
	 * acknowledge `roster-create-workspace-v1`, and only beside a creation lane it
	 * acknowledges on that channel. It is implementation support, never a
	 * permission or grant. A non-boolean value, or `true` without any creation
	 * provider, is refused at construction.
	 */
	readonly createWorkspaceSupported?: boolean;
	/** The blank or native New providers can report the fixed workspace-missing fact. */
	readonly createWorkspaceResultSupported?: boolean;
	/**
	 * The owner's explicit declaration (#857) that every creation provider honors
	 * the exact nested clone request within its fixed Git budget and may answer the
	 * fixed `clone-failed` fact. Only `true` lets the owner bridge acknowledge
	 * `roster-clone-workspace-v1`, and only beside acknowledged workspace creation.
	 * A non-boolean value, or `true` without `createWorkspaceSupported: true`, is
	 * refused at construction.
	 */
	readonly cloneWorkspaceSupported?: boolean;
	/**
	 * Main's exact-thread Codex provider. The owner bridge checks the current
	 * inventory and channel; the provider must also re-resolve and re-prove the
	 * local selection at the write edge. No legacy caption handler is accepted.
	 */
	readonly renameCodexOwnedSession?: OwnerCodexRenameHandler;
	/**
	 * OWNER side: the host's real Saved catalog view factory, supplied by Main.
	 *
	 * Present means the owner bridge acknowledges the optional Saved capability and
	 * pairs this factory with this coordinator's LIVE remote-history delete policy
	 * ({@link PeerCoordinatorWithHistoryPolicy.readRemoteHistoryDeleteEnabled}). The
	 * factory is never called here: the bridge creates at most one view per channel
	 * binding, lazily, only after an authorized request. Serving is independent of
	 * this host's own viewer preferences, `savedViewer`, and content selection.
	 * Absent keeps the bridge exactly the metadata/close/create host it was.
	 */
	readonly savedCatalogViewFactory?: OwnerSavedCatalogViewFactory;
	/**
	 * REQUESTER side: explicit opt-in to the Saved catalog exchange on this host's
	 * outgoing metadata viewers. `true` offers the capability, describes each
	 * destination's Saved support and owner delete exposure in its DTO, and arms
	 * {@link PeerCoordinatorWithSaved.ownerSaved}. Absent or `false` is exactly the
	 * legacy coordinator: nothing new is offered or described, and every controller
	 * request is `not-sent` with `capability-unsupported`.
	 */
	readonly savedViewer?: boolean;
	/**
	 * OWNER side: the host's ONE Review-settings load/save provider, supplied by
	 * Main, which already owns the only persisted Review configuration.
	 *
	 * Present means the owner bridge acknowledges the optional Review-settings
	 * exchange and pairs this provider with this coordinator's LIVE remote
	 * Review-settings opt-in
	 * ({@link PeerCoordinatorWithRemoteReviewSettings.readRemoteReviewSettingsEnabled}),
	 * which that bridge re-reads at every admission, before every reply and payload
	 * frame, and for the descriptive policy publication. The provider is never
	 * wrapped and never called here, receives only the operation, the exact owner
	 * run, the authenticated peer of this bound channel, and (for a save) the exact
	 * payload bytes, and this coordinator keeps no copy of any configuration.
	 * Absent keeps the bridge the metadata/close/create/rename/Saved host it was:
	 * this host never acknowledges the exchange and is asked nothing.
	 */
	readonly reviewSettingsProvider?: OwnerReviewSettingsHandler;
	readonly onChange: (snapshot: PeerUiSnapshot) => void;
	/** Advisory, exactly-once-per-new-incoming-handle arrival signal. */
	readonly onIncomingConsentArrival: (consentId: string) => void;
	/**
	 * Advisory observation of the globally selected outgoing content stream. It is
	 * display only: it cannot steal focus or selection, it never means a frame was
	 * written or received, and a callback that throws is contained here.
	 */
	readonly onContentChange?: (observation: PeerContentObservation) => void;
	/**
	 * Optional native input / text-copy callbacks for the selected outgoing content
	 * stream. Omitted (the default) is exactly the legacy display-only coordinator:
	 * no native capability is offered by any endpoint it attaches, both controller
	 * primitives stay inert, and nothing new is created.
	 *
	 * Supplying BOTH functions is what makes the extension exist for this host. It
	 * is not a permission and not a grant: `authorizeInput` is the caller's dynamic
	 * written-source/focus/coverage proof, re-evaluated for every protected write
	 * alongside this coordinator's own current selection, peer, pin, run, row, and
	 * source fences, and `onCopy` only ever receives a copy whose source is still
	 * this coordinator's current stream. A partially or wrongly shaped value is
	 * refused at construction rather than silently enabling anything.
	 */
	readonly nativeIo?: PeerNativeIoCallbacks;
	/** Test-only seams; there is no insecure production fallback for them. */
	readonly testHooks?: PeerCoordinatorTestHooks;
}

/**
 * The owner-side content endpoint's options plus its own explicit native IO
 * enable. That flag is the sibling owner-endpoint option this coordinator is
 * allowed to forward (nothing else about that endpoint changes here), and it is
 * spelled as a local intersection so an absent flag stays a compile-time no-op.
 */
type OwnerContentHostOptions = Parameters<typeof createSessionContentHost>[0] & {
	readonly nativeIo?: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePeerPortText(value: string, allowZero: boolean): number | null {
	const text = value.trim();
	if (!/^[0-9]{1,5}$/.test(text)) return null;
	const port = Number(text);
	if (!Number.isInteger(port) || port < 0 || port > 65_535) return null;
	if (port === 0 && !allowZero) return null;
	return port;
}

/**
 * Validate and copy one Close request. Both owner identifiers must be carryable
 * as opaque protocol identifiers and the confirmation must be a real boolean; a
 * request this contract cannot represent is refused rather than repaired,
 * defaulted to another row, or matched to a sibling destination.
 */
function normalizeCloseTarget(value: unknown): PeerCloseTarget | null {
	if (!isRecord(value)) return null;
	const { hostId, hostRunId, rowId, confirmed } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isRosterBridgeIdentifier(rowId)) return null;
	if (typeof confirmed !== "boolean") return null;
	return Object.freeze({ hostId, hostRunId, rowId, confirmed });
}

/**
 * Validate and copy one rowless create request. The destination handle is a local
 * action handle, the owner run must be carryable as an opaque protocol identifier
 * and is REQUIRED input from the caller's last written form destination, and the
 * workspace must be the canonical single-line text the New form can hold. A
 * request this contract cannot represent is refused rather than repaired,
 * defaulted to another destination or run, or rewritten to a newer one.
 */
function normalizeCreateTarget(value: unknown): PeerCreateTarget | null {
	if (!isRecord(value)) return null;
	// The creation field is read exactly once, through the closed field reader.
	const read = readOwnerCreationField(value);
	if (read === null) return null;
	const { hostId, hostRunId, workspace } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isOwnerCreateWorkspace(workspace)) return null;
	// Only an exact `true` or the immutable copy of an exact clone carries creation
	// intent; `false` is the legacy request.
	return Object.freeze({ hostId, hostRunId, workspace, ...(read.creation === undefined ? {} : { createWorkspace: read.creation }) });
}

/**
 * Validate and copy one native create request. The Pi create's rules apply to the
 * destination handle, owner run, and canonical workspace, and the two extra fields
 * are validated by the host's own closed native rules: the backend must be a
 * native member of the closed session-backend set and the target id must satisfy
 * the one shared native target-id rule. Every field is read exactly once, so a
 * getter cannot hand one value to validation and another to the transport. A
 * request this contract cannot represent is refused rather than repaired, and a
 * Pi backend is never accepted here: asking for Pi is what the Pi create is for.
 */
function normalizeNativeCreateTarget(value: unknown): PeerNativeCreateTarget | null {
	if (!isRecord(value)) return null;
	const read = readOwnerCreationField(value);
	if (read === null) return null;
	const { hostId, hostRunId, workspace, backend, targetId } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isOwnerCreateWorkspace(workspace)) return null;
	if (!isNativeCliBackend(backend)) return null;
	if (!isNativeCliTargetId(targetId)) return null;
	return Object.freeze({
		hostId, hostRunId, workspace, backend, targetId,
		...(read.creation === undefined ? {} : { createWorkspace: read.creation }),
	});
}

/**
 * Validate and copy one rename request. The destination handle is a local action
 * handle that never reaches the wire; the owner run and row must be carryable as
 * opaque protocol identifiers; the native conversation id and epoch must satisfy
 * the SAME canonical native rules the roster row boundary and the lane codec
 * apply; and the name must be a canonical native rename name. Every field is read
 * exactly once, so a getter cannot hand one value to validation and another to the
 * transport. A request this contract cannot represent is refused rather than
 * repaired, trimmed, normalized, or retargeted to a sibling row or a newer tuple.
 */
function normalizeRenameTarget(value: unknown): PeerRenameTarget | null {
	if (!isRecord(value)) return null;
	const { hostId, hostRunId, rowId, expectedSessionId, expectedSessionEpoch, name } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isRosterBridgeIdentifier(rowId)) return null;
	if (!isValidNativeSessionId(expectedSessionId)) return null;
	if (typeof expectedSessionEpoch !== "number"
		|| !Number.isSafeInteger(expectedSessionEpoch)
		|| expectedSessionEpoch < 1) return null;
	if (!isValidRenameName(name)) return null;
	return Object.freeze({ hostId, hostRunId, rowId, expectedSessionId, expectedSessionEpoch, name });
}

/**
 * Capture only the exact written Codex rename fields, not UI bookkeeping or
 * whatever selection a newer snapshot might report.
 */
function normalizeNativeRenameTarget(value: unknown): PeerCodexRenameTarget | null {
	if (!isRecord(value)) return null;
	const { hostId, hostRunId, rowId, backend, nativeNameSelection, name } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isRosterBridgeIdentifier(rowId)) return null;
	const request = { hostRunId, rowId, backend, nativeNameSelection, name };
	if (!isOwnerCodexRenameRequest(request)) return null;
	return Object.freeze({ hostId, ...request });
}

/** The five requester Saved operations, matching the controller's methods. */
type SavedOperation = "list" | "search" | "window" | "resume" | "remove";

/**
 * One validated Saved request on its own closed, frozen copy. Only the fields the
 * owner request names are copied: a UI intent's picker/request ids, paths, or any
 * other extra field never reach the transport.
 */
type NormalizedSavedTarget =
	| { readonly kind: "list"; readonly hostId: string; readonly request: OwnerSavedListRequest }
	| { readonly kind: "search"; readonly hostId: string; readonly request: OwnerSavedSearchRequest }
	| { readonly kind: "window"; readonly hostId: string; readonly request: OwnerSavedWindowRequest }
	| { readonly kind: "resume"; readonly hostId: string; readonly request: OwnerSavedResumeRequest }
	| { readonly kind: "remove"; readonly hostId: string; readonly request: OwnerSavedDeleteRequest };

/** A positive, safe window size. The raw viewer applies the lane's own upper bound. */
function isSavedWindowCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Validate and copy one requester Saved request. Every field is read exactly once
 * (a getter cannot hand one value to validation and another to the wire), the
 * query is preserved verbatim (spaces, Unicode, regex/fuzzy syntax; never trimmed,
 * normalized, or capped here — the only size bound is the lane frame), and a
 * request this contract cannot represent is refused rather than repaired.
 */
function normalizeSavedTarget(kind: SavedOperation, value: unknown): NormalizedSavedTarget | null {
	if (!isRecord(value)) return null;
	const hostId = value.hostId;
	const hostRunId = value.hostRunId;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isOwnerSavedIdentifier(hostRunId)) return null;
	switch (kind) {
		case "list": {
			const query = value.query;
			const offset = value.offset;
			const count = value.count;
			if (!isOwnerSavedQuery(query) || !isOwnerSavedScalar(offset) || !isSavedWindowCount(count)) return null;
			return Object.freeze({ kind, hostId, request: Object.freeze({ hostRunId, query, offset, count }) });
		}
		case "search": {
			const catalogId = value.catalogId;
			const query = value.query;
			const offset = value.offset;
			const count = value.count;
			if (!isOwnerSavedIdentifier(catalogId)) return null;
			if (!isOwnerSavedQuery(query) || !isOwnerSavedScalar(offset) || !isSavedWindowCount(count)) return null;
			return Object.freeze({
				kind,
				hostId,
				request: Object.freeze({ hostRunId, catalogId, query, offset, count }),
			});
		}
		case "window": {
			const catalogId = value.catalogId;
			const resultId = value.resultId;
			const offset = value.offset;
			const count = value.count;
			if (!isOwnerSavedIdentifier(catalogId) || !isOwnerSavedIdentifier(resultId)) return null;
			if (!isOwnerSavedScalar(offset) || !isSavedWindowCount(count)) return null;
			return Object.freeze({
				kind,
				hostId,
				request: Object.freeze({ hostRunId, catalogId, resultId, offset, count }),
			});
		}
		case "resume": {
			const catalogId = value.catalogId;
			const resultId = value.resultId;
			const entryId = value.entryId;
			if (!isOwnerSavedIdentifier(catalogId) || !isOwnerSavedIdentifier(resultId)) return null;
			if (!isOwnerSavedIdentifier(entryId)) return null;
			return Object.freeze({
				kind,
				hostId,
				request: Object.freeze({ hostRunId, catalogId, resultId, entryId }),
			});
		}
		case "remove": {
			const catalogId = value.catalogId;
			const resultId = value.resultId;
			const entryId = value.entryId;
			const confirmed = value.confirmed;
			if (!isOwnerSavedIdentifier(catalogId) || !isOwnerSavedIdentifier(resultId)) return null;
			if (!isOwnerSavedIdentifier(entryId) || typeof confirmed !== "boolean") return null;
			return Object.freeze({
				kind,
				hostId,
				request: Object.freeze({ hostRunId, catalogId, resultId, entryId, confirmed }),
			});
		}
		default:
			return null;
	}
}

/**
 * Whether one owner outcome really answers THIS captured request: a window names
 * the exact requested owner run and offset (plus the same catalog for a search,
 * and the same catalog and result for a window) and never holds more entries than
 * were asked for; a `started` resume names the exact requested run. Anything else
 * establishes nothing about this request and is reported `unknown`, never
 * retargeted to another run or result.
 */
function savedOutcomeAnswers(target: NormalizedSavedTarget, outcome: unknown): boolean {
	if (!isRecord(outcome)) return false;
	const kind = outcome.kind;
	switch (target.kind) {
		case "list":
		case "search":
		case "window": {
			if (kind === "refused" || kind === "unavailable" || kind === "unknown") return true;
			if (kind !== "window") return false;
			const request = target.request;
			if (outcome.hostRunId !== request.hostRunId || outcome.offset !== request.offset) return false;
			if (target.kind !== "list" && outcome.catalogId !== target.request.catalogId) return false;
			if (target.kind === "window" && outcome.resultId !== target.request.resultId) return false;
			const entries = outcome.entries;
			return Array.isArray(entries) && entries.length <= request.count;
		}
		case "resume":
			if (kind === "started") return outcome.hostRunId === target.request.hostRunId;
			return kind === "refused" || kind === "unconfirmed" || kind === "unknown";
		case "remove":
			return kind === "confirmation-required"
				|| kind === "deleted"
				|| kind === "refused"
				|| kind === "unconfirmed"
				|| kind === "unknown";
		default:
			return false;
	}
}

/** A read only describes; a resume or delete is a mutation the owner may have performed. */
function isSavedRead(kind: SavedOperation): boolean {
	return kind === "list" || kind === "search" || kind === "window";
}

/** The two requester Review-settings operations, matching the two methods. */
type ReviewSettingsOperation = "load" | "save";

/**
 * One validated remote Review-settings request on its own closed, frozen copy.
 * Only the destination handle and the exact owner run (plus, for a save, the
 * envelope bytes) are copied: a UI intent's request id, form generation,
 * drawn-frame token, path, or any other extra field never reaches the transport.
 * A load carries no envelope at all, and a supplied one is never ignored or
 * silently forwarded as a save. Every field is read exactly once, so a getter
 * cannot hand one value to validation and another to the wire.
 */
type NormalizedReviewSettingsTarget =
	| { readonly kind: "load"; readonly hostId: string; readonly hostRunId: string }
	| { readonly kind: "save"; readonly hostId: string; readonly hostRunId: string; readonly payload: Uint8Array };

/**
 * Validate and copy one remote Review-settings request. The destination handle is
 * a local action handle, the owner run must be carryable as an opaque protocol
 * identifier and is REQUIRED input naming the exact run this side observed, and a
 * save's envelope is accepted only as one bounded well-formed UTF-8 JSON value in
 * a private copy. A request this contract cannot represent is refused rather than
 * repaired, and the run is never rewritten to a newer one.
 */
function normalizeReviewSettingsTarget(
	kind: ReviewSettingsOperation,
	value: unknown,
): NormalizedReviewSettingsTarget | null {
	if (!isRecord(value)) return null;
	const hostId = value.hostId;
	const hostRunId = value.hostRunId;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (kind === "load") {
		if (Object.prototype.hasOwnProperty.call(value, "payload")) return null;
		return Object.freeze({ kind, hostId, hostRunId });
	}
	const payload = copyReviewSettingsPayload(value.payload);
	if (payload === null) return null;
	return Object.freeze({ kind, hostId, hostRunId, payload });
}

/**
 * A real caller AbortSignal. Duck-typed, so a signal from another realm still
 * works and a lookalike object without the listener contract is refused.
 */
function isAbortSignalLike(value: unknown): value is AbortSignal {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return typeof record.aborted === "boolean"
		&& typeof record.addEventListener === "function"
		&& typeof record.removeEventListener === "function";
}

class OwnedPeerCoordinator implements
	PeerCoordinatorWithContent,
	PeerCoordinatorWithClose,
	PeerCoordinatorWithCreate,
	PeerCoordinatorWithRename,
	PeerCoordinatorWithSaved,
	PeerCoordinatorWithHistoryPolicy,
	PeerCoordinatorWithRemoteReviewSettings,
	PeerCoordinatorWithRemoteReviewSettingsExchange,
	PeerCoordinatorWithStorageRepair {
	readonly #options: PeerCoordinatorOptions;
	/**
	 * Explicit requester-side Saved opt-in, fixed for the lifecycle. False is the
	 * exact legacy viewer: no capability offer, no DTO description, inert controller.
	 */
	readonly #savedViewer: boolean;
	/**
	 * The owner's live remote-history delete exposure as last recorded, so only an
	 * ACTUAL change (including loss of the protected settings or close) is pushed to
	 * the existing owner bindings as a description.
	 */
	#remoteHistoryDeleteEffective = false;
	/**
	 * The owner's live remote Review-settings opt-in as last recorded, so only an
	 * ACTUAL change (including loss of the protected settings or close) is pushed to
	 * the existing owner bindings as a description.
	 */
	#remoteReviewSettingsEffective = false;
	/**
	 * Sticky for the lifecycle: the protected preferences handle was poisoned by a
	 * publication failure at or after its commit point. The viewer native I/O and
	 * owner delete policies consult it (fail closed); unrelated preferences keep
	 * their existing persistence semantics.
	 */
	#preferencesHandleUnusable = false;
	/** A read-only assessment found that protected preferences lost authority. */
	#networkPolicyStorageRefused = false;
	/**
	 * Sanitized storage refusals observed in this lifecycle (Refs #494): which
	 * protected store refused, plus the fixed reason/object its original error
	 * carried. Closed vocabulary only; never a path, errno, SID, or native output.
	 */
	readonly #storageProblems: PeerUiStorageProblem[] = [];
	/**
	 * The last read-only eligibility assessment of the fixed storage targets, run
	 * only on a permission refusal or an explicit repair request (never at render
	 * time or on a timer). `#storageGeneration` advances with every assessment so
	 * a confirmation shown for one assessment can never authorize a later one.
	 */
	#storageAssessment: PeerStorageAssessment | null = null;
	#storageAssessmentFailed = false;
	#storageGeneration = 0;
	/** True only while the one synchronous repair call is running. */
	#storageRepairing = false;
	/**
	 * Every outgoing-destination or inbound-binding retirement that has started
	 * but not settled. It is registered synchronously, BEFORE the runtime or
	 * binding references are cleared, so a storage repair can never treat a
	 * connection that is still closing as inactive Network.
	 */
	readonly #pendingNetworkRetirements = new Set<Promise<void>>();
	/**
	 * Sticky for the lifecycle: a confirmed repair changed, or may have changed,
	 * protection. Network then stays unavailable until a deliberate host restart:
	 * no store is reopened, no saved intent is restored, and no command runs.
	 */
	#storageRestart: { readonly outcome: "repaired" | "partial"; readonly priorExposurePossible: boolean } | null = null;
	/** Set once `#start` has fully returned (not merely flagged started). */
	#startSettled = false;
	readonly #storageAssess: (options: PeerStorageRemediationOptions) => PeerStorageAssessment;
	readonly #storageRepair: (options: PeerStorageRemediationOptions) => PeerStorageRepairReport;
	readonly #consentWindowMs: number;
	readonly #preferencesPermissions: PeerStatePermissionPolicy;
	readonly #peerStatePermissions: PeerStatePermissionPolicy | undefined;

	/**
	 * One-shot nudges of the in-flight bounded waits for an ALREADY RUNNING automatic
	 * reconnect. A waiter only observes a publication; it never connects, retries,
	 * replays, or holds anything beyond its own bounded timer, and it is removed as
	 * soon as it settles.
	 */
	readonly #reviewSettingsWaits = new Set<() => void>();
	readonly #consents: PeerConsents;
	/** Listener, inbound bindings, and this side's receiving authority. */
	readonly #receiving: PeerReceiving;
	/** Outgoing connections, routed views, and their reconnects. */
	readonly #destinations: PeerDestinations;
	/** Every accepted start/perform and owned retirement; shutdown settles them. */
	readonly #activeOperations = new Set<Promise<void>>();

	#preferencesStore: PeerPreferencesStore | null = null;
	#trustStore: PeerStateStore | null = null;
	#bridge: RosterBridgeHost | null = null;
	/**
	 * Owner side of the native viewport content lane, created only when the caller
	 * supplied the same owning-host service as a content source. Creating it binds
	 * nothing and watches nothing: the transport only offers the content lane when
	 * this coordinator hands it a receiver, which happens only for an actual listener.
	 */
	#contentHost: SessionContentHost | null = null;
	/** Sticky: the incoming content endpoint could not confirm every release at shutdown. */
	#contentHostUnconfirmed = false;
	/** The one selected outgoing content stream, its input gate, and its retirement. */
	readonly #contentStream: PeerContentStream;
	/**
	 * The ONE owner-routed Close controller: a property of this coordinator rather
	 * than a second manager, needing no selection, viewer, lease, or on-demand
	 * connection.
	 */
	readonly #ownerCloseController: PeerCloseController = {
		closeSession: (target: PeerCloseTarget): Promise<PeerCloseResult> => this.#closeSession(target),
	};
	/** The one saved-row recovery controller (#922); like Close, it needs no selection. */
	readonly #ownerRecoverController: PeerRecoverController = {
		recoverSession: (target: PeerRecoverTarget): Promise<PeerRecoverResult> => this.#recoverSession(target),
	};
	/**
	 * The ONE rowless owner-create controller: a property of this coordinator rather
	 * than a second manager, needing no selection, row, viewer, lease, or on-demand
	 * connection. The caller's own written-form proof is REQUIRED for every request.
	 */
	readonly #ownerCreateController: PeerCreateController = {
		supportsSessionSpawn: (hostId) => this.#destinations.ownerView(hostId)?.viewer?.supportsSessionSpawn === true,
		// Descriptive negotiated support, read live from the same viewer as the
		// PeerUiHost field; every request still re-proves it at admission.
		supportsCreateWorkspace: (hostId) => this.#createWorkspaceHostSupport(this.#destinations.ownerView(hostId)),
		supportsCloneWorkspace: (hostId) => this.#cloneWorkspaceHostSupport(this.#destinations.ownerView(hostId)),
		spawnSession: (target, options) => this.#spawnSession(target, options),
		createSession: (target: PeerCreateTarget, options: PeerCreateOptions): Promise<PeerCreateResult> =>
			this.#createSession(target, options),
		// The native lane is one extra method on the SAME controller, sharing the
		// destination's one metadata viewer and its one in-flight create: there is no
		// second controller, manager, queue, or attempt counter, and a caller holding
		// an older fake controller simply finds the method absent.
		createNativeSession: (target: PeerNativeCreateTarget, options: PeerCreateOptions): Promise<PeerCreateResult> =>
			this.#createNativeSession(target, options),
		// One explicit resync of the destination's existing viewer; never a connect,
		// pair, retry, poll, or catalog store.
		refreshNativeTargets: (hostId: string): Promise<PeerNativeTargetsRefreshResult> =>
			this.#destinations.refreshNativeTargets(hostId),
	};
	/**
	 * The ONE owner-routed rename controller: a property of this coordinator rather
	 * than a second manager, needing no selection, open form, controller lease, or
	 * on-demand connection. The caller's own written-editor/name proof is REQUIRED for
	 * every request, and this coordinator holds no copy of any name.
	 */
	readonly #ownerRenameController: PeerRenameController = {
		renameSession: (target: PeerRenameTarget, options: PeerRenameOptions): Promise<PeerRenameResult> =>
			this.#renameSession(target, options),
		renameCodexSession: (
			target: PeerCodexRenameTarget,
			options: PeerRenameOptions,
		): Promise<PeerCodexRenameResult> => this.#renameNativeSession(target, options),
	};
	/**
	 * The ONE requester-side Saved controller: a property of this coordinator rather
	 * than a second manager, needing no selection, row, native tuple, focus, lease,
	 * or on-demand connection. The caller's own proof is REQUIRED for every request.
	 */
	readonly #ownerSavedController: PeerSavedController = Object.freeze({
		list: (target: PeerSavedListTarget, options: PeerSavedControllerOptions) =>
			this.#savedRequest("list", target, options) as Promise<PeerSavedResult<OwnerSavedWindowFacts>>,
		search: (target: PeerSavedSearchTarget, options: PeerSavedControllerOptions) =>
			this.#savedRequest("search", target, options) as Promise<PeerSavedResult<OwnerSavedWindowFacts>>,
		window: (target: PeerSavedWindowTarget, options: PeerSavedControllerOptions) =>
			this.#savedRequest("window", target, options) as Promise<PeerSavedResult<OwnerSavedWindowFacts>>,
		resume: (target: PeerSavedResumeTarget, options: PeerSavedControllerOptions) =>
			this.#savedRequest("resume", target, options) as Promise<PeerSavedResult<OwnerSavedResumeFacts>>,
		remove: (target: PeerSavedDeleteTarget, options: PeerSavedControllerOptions) =>
			this.#savedRequest("remove", target, options) as Promise<PeerSavedResult<OwnerSavedDeleteFacts>>,
	});
	#preferences: PeerPreferences | null = null;
	#preferencesLoaded = false;
	#transientNotice: string | null = null;
	#snapshot: PeerUiSnapshot;
	#revision = 0;
	#started = false;
	#startPromise: Promise<void> | null = null;
	#closed = false;
	#tearingDown = false;
	#closePromise: Promise<void> | null = null;
	#emitting = false;
	#emitAgain = false;

	constructor(options: PeerCoordinatorOptions) {
		this.#options = options;
		const hooks = options.testHooks ?? {};
		this.#consentWindowMs = hooks.consentWindowMs ?? PEER_UI_CONSENT_WINDOW_MS;
		this.#preferencesPermissions = hooks.preferencesPermissions ?? createPeerStatePermissionPolicy();
		this.#peerStatePermissions = hooks.peerStatePermissions;
		this.#storageAssess = hooks.storageRemediation?.assess
			?? ((remediation) => assessPeerStorageProtection(remediation));
		this.#storageRepair = hooks.storageRemediation?.repair
			?? ((remediation) => repairPeerStorageProtection(remediation));
		this.#contentStream = new PeerContentStream({
			borrow: (id) => this.#destinations.borrow(id),
			attachViewer: attachSessionContentViewer,
			get wrapChannel() { return options.testHooks?.wrapClientChannel; },
			// Snapshot the validated pair at construction, but look up the display
			// observer at publication and the test channel wrapper at each open.
			get nativeIo() { return options.nativeIo; },
			viewerInputEnabled: () => this.#viewerInputEnabledNow(),
			trackWork: (work) => void this.#track(work),
			get changed() { return options.onContentChange; },
		});
		// Validated at construction admission: only a real `true` opts in.
		this.#savedViewer = options.savedViewer === true;
		this.#consents = new PeerConsents({
			consentWindowMs: this.#consentWindowMs,
			ownedTimer,
			emit: () => this.#emit(),
			onIncomingConsentArrival: (consentId) => this.#options.onIncomingConsentArrival(consentId),
		});
		this.#receiving = new PeerReceiving({
			createTransport: createPeerHost,
			bounds: {
				consentTimeoutMs: this.#consentWindowMs,
				// The first-use server-key decision happens BEFORE any HTTP byte is
				// written, so the server's own header/request timers must cover the
				// whole human window. These are finite and coordinator-specific;
				// global transport defaults are unchanged.
				httpHeadersTimeoutMs: this.#consentWindowMs + PEER_UI_PAIRING_RESPONSE_OVERHEAD_MS,
				requestTimeoutMs: this.#consentWindowMs + PEER_UI_PAIRING_RESPONSE_OVERHEAD_MS,
				...hooks.hostBounds,
			},
			trust: () => this.#trustStore,
			receivers: () => {
				// The content lane is offered only while this coordinator owns an owner-side
				// content endpoint. Without one the transport keeps its existing
				// `unsupported_subprotocol` refusal, so an opt-out host stays metadata-only
				// and no content channel can ever reach a receiver.
				const contentHost = this.#contentHost;
				return {
					onPairingRequest: (request) => this.#onPairingRequest(request),
					onAppChannel: (channel) => this.#onAppChannel(channel),
					...(contentHost === null
						? {}
						: { onContentChannel: (channel: PeerByteChannel): void => this.#onContentChannel(contentHost, channel) }),
				};
			},
			storageRefused: (error) => this.#noteStorageRefusal("trust", error, true),
			authorityChanged: (persisted) => {
				// Set before the refresh, which can publish synchronously.
				if (!persisted) this.#transientNotice = NOTICE.revokeFailed;
				this.#routes?.refresh();
			},
			trackRetirement: (retirement) => this.#trackNetworkRetirement(retirement),
			changed: () => this.#emit(),
		});
		this.#destinations = new PeerDestinations({
			saved: () => this.#preferences?.destinations ?? null,
			updateSaved: (id, patch) => this.#updateSavedDestination(id, patch),
			autoReconnect: () => this.#preferences?.autoReconnect === true,
			mayConnect: () => this.#storageRestart === null,
			identity: () => this.#currentIdentity(),
			ensureIdentity: () => this.#ensureIdentity(),
			remembered: (id) => this.#trustStore?.rememberedFor(id) ?? null,
			consents: this.#consents,
			routes: () => this.#routes?.routes() ?? [],
			attachTransport: (channel) => this.#attachRoutes(channel, true),
			createClient: (client) => createPeerClient({
				...client,
				bounds: {
					consentTimeoutMs: this.#consentWindowMs,
					pairingResponseTimeoutMs: this.#consentWindowMs + PEER_UI_PAIRING_RESPONSE_OVERHEAD_MS,
					...hooks.clientBounds,
				},
			}),
			attachViewer: (viewerOptions) => attachRosterBridgeViewer(viewerOptions),
			savedViewer: this.#savedViewer,
			retryDelaysMs: hooks.autoReconnectDelaysMs,
			schedule: hooks.autoRetryScheduler,
			wrapChannel: hooks.wrapClientChannel,
			storageRefused: (error) => this.#noteStorageRefusal("trust", error, true),
			trackRetirement: (retirement) => this.#trackNetworkRetirement(retirement),
			trackWork: (work) => void this.#track(work),
			connectionLost: (id) => this.#contentStream.connectionLost(id),
			// A projection is the only thing that can make a deliberate selection reachable
			// again: an existing Auto reconnect that brings the SAME exact owner run and row
			// back may restore that one selection, and a projection that no longer holds it
			// stops claiming content. Nothing here connects, retries, pairs, or retargets.
			observationChanged: (id) => this.#contentStream.observationChanged(id),
			// Re-publish so a recorded storage refusal's repair state reflects the
			// now-settled attempt instead of a stale "busy".
			attemptReleased: () => {
				if (this.#storageProblems.length > 0) this.#emit();
			},
			changed: () => this.#emit(),
		});
		this.#snapshot = this.#buildSnapshot(0);
	}

	/**
	 * Open the coordinator's protected stores and restore the roles the operator
	 * saved before. A fresh/default-disabled document performs no network action;
	 * saved hosting intent may bind the saved listener and eligible saved Auto
	 * reconnect may connect, without creating an identity or pairing.
	 */
	start(): Promise<void> {
		// After close admission is latched: a later start is inert, not a restart.
		if (this.#closed) return Promise.resolve();
		if (this.#startPromise === null) this.#startPromise = this.#track(this.#start());
		return this.#startPromise;
	}

	/**
	 * The one selected-content controller. It exists from construction, before any
	 * selection and before startup, and using it creates no channel, watch, viewer,
	 * identity, file, or timer until an explicit selection targets an already
	 * connected destination whose current roster really holds that run and row.
	 */
	get content(): PeerContentController {
		return this.#contentStream.controller;
	}

	/**
	 * The one Close controller. It exists from construction and needs nothing
	 * selected or displayed: a request addresses one already connected destination
	 * by its own saved handle plus the exact owner run and row the last roster
	 * observation named.
	 */
	get ownerClose(): PeerCloseController {
		return this.#ownerCloseController;
	}

	/** The one saved-row recovery controller (#922). */
	get ownerRecover(): PeerRecoverController {
		return this.#ownerRecoverController;
	}

	/**
	 * The one rowless Create controller. It exists from construction and needs
	 * nothing selected or displayed: a request addresses one already connected
	 * destination by its own saved handle plus the exact owner run and workspace its
	 * last written form destination named, and needs no row to exist yet.
	 */
	get ownerCreate(): PeerCreateController {
		return this.#ownerCreateController;
	}

	/**
	 * The one owner-routed Rename controller. It exists from construction and needs
	 * nothing selected, displayed, or open: a request addresses one already connected
	 * destination by its own saved handle plus the exact owner run, row, and native
	 * conversation tuple its LAST observation named, and the new name the caller's own
	 * written editor holds. This coordinator keeps no name, no caption, and no
	 * per-destination rename state of its own.
	 */
	get ownerRename(): PeerRenameController {
		return this.#ownerRenameController;
	}

	/**
	 * The one requester-side Saved controller. It exists from construction and
	 * needs nothing selected, focused, or displayed: a request addresses one
	 * already connected destination by its own saved handle plus the exact owner
	 * run its last observation named (an empty owner roster is a valid target).
	 * Without the explicit `savedViewer` opt-in it is inert.
	 */
	get ownerSaved(): PeerSavedController {
		return this.#ownerSavedController;
	}

	read(): PeerUiSnapshot {
		return this.#snapshot;
	}

	readRemoteHistoryDeleteEnabled(): boolean {
		if (this.#closed || this.#tearingDown || this.#storageRestart !== null) return false;
		// Protected settings that became unavailable mid-lifecycle (a poisoned
		// handle) never keep exposing remote deletion from a cached value.
		if (this.#preferencesHandleUnusable) return false;
		const preferences = this.#preferences;
		return preferences !== null && preferences.remoteHistoryDeleteEnabled === true;
	}

	/**
	 * Effective owner-side opt-in for remote Review-settings configuration right
	 * now. It fails closed to Off before settings load, after close, during
	 * teardown, while a storage repair awaits restart, and whenever the protected
	 * settings handle or its existing storage is no longer authoritative. Reading
	 * it changes nothing.
	 */
	readRemoteReviewSettingsEnabled(): boolean {
		if (!this.#networkPolicyAuthorityAvailable()) return false;
		const preferences = this.#preferences;
		return preferences !== null && preferences.remoteReviewSettingsEnabled === true;
	}

	/**
	 * Whether this lifecycle may still read the saved remote-review opt-in as
	 * authority. A detected refusal on the existing preferences storage (its
	 * `session-host` parent or `peer-preferences` directory) is enough to lose that
	 * authority even when the store's in-memory handle remains readable; ordinary
	 * pre-publication write failures carry no such storage refusal and preserve the
	 * previously loaded value.
	 */
	#networkPolicyAuthorityAvailable(): boolean {
		if (this.#closed || this.#tearingDown || this.#storageRestart !== null) return false;
		if (this.#preferencesHandleUnusable) return false;
		if (this.#networkPolicyStorageRefused) return false;
		// The shared session-host parent is authority for preferences no matter which
		// protected store detected its refusal. `peer-preferences` remains scoped to
		// the settings store, and a `peers` refusal stays independent of preferences.
		if (this.#storageProblems.some((problem) => problem.object === "session-host"
			|| (problem.store === "settings" && problem.object === "peer-preferences"))) return false;
		return this.#preferences !== null;
	}

	decideConsent(id: string, decision: "approve" | "deny"): boolean {
		if (this.#closed || typeof id !== "string") return false;
		if (decision !== "approve" && decision !== "deny") return false;
		return this.#consents.decide(id, decision);
	}

	perform(command: PeerUiCommand): Promise<void> {
		// Admission is latched synchronously by close(); a later action is inert.
		if (this.#closed) return Promise.resolve();
		return this.#track(this.#perform(command));
	}

	/**
	 * Register owned work so shutdown can settle it before resolving. The caller
	 * still observes the real outcome; the tracked view only never rejects.
	 */
	#track<T>(operation: Promise<T>): Promise<T> {
		const settled = operation.then(() => undefined, () => undefined);
		this.#activeOperations.add(settled);
		void settled.then(() => this.#activeOperations.delete(settled));
		return operation;
	}

	/**
	 * Expected action failures are reported through the snapshot, never as a
	 * rejection Main would have to interpret; only an unexpected implementation
	 * fault escapes.
	 */
	async #perform(command: PeerUiCommand): Promise<void> {
		if (this.#closed) return;
		if (!isRecord(command) || typeof command.type !== "string") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		this.#transientNotice = null;
		if (this.#storageRestart !== null) {
			// After a repair that changed (or may have changed) protection, nothing
			// runs before a deliberate restart: no store reopens and no intent applies.
			this.#transientNotice = NOTICE.storageRestartRequired;
			this.#emit();
			return;
		}
		try {
			switch (command.type) {
				case "peer-listener":
					await this.#commandListener(command);
					return;
				case "peer-auto-reconnect":
					this.#commandAutoReconnect(command);
					return;
				case "peer-bell":
					this.#commandBell(command);
					return;
				case "peer-viewer-native-input":
					this.#commandViewerNativeInput(command);
					return;
				case "peer-remote-history-delete":
					this.#commandRemoteHistoryDelete(command);
					return;
				case "peer-bidirectional-sync":
				case "peer-relay-hosts":
				case "peer-inter-session-communication":
				case "peer-allow-host-relay": {
					const field = command.type === "peer-bidirectional-sync" ? "bidirectionalSyncEnabled"
						: command.type === "peer-relay-hosts" ? "relayHostsEnabled"
						: command.type === "peer-inter-session-communication" ? "interSessionCommunicationEnabled" : "allowHostRelay";
					if (typeof command.enabled !== "boolean") this.#transientNotice = NOTICE.invalidRequest;
					else if (!this.#preferences || !this.#networkPolicyAuthorityAvailable()) {
						this.#transientNotice = NOTICE.preferencesUnavailable;
					} else {
						if (this.#savePreferences({ ...this.#preferences, [field]: command.enabled }, { policyField: field })
							&& field === "interSessionCommunicationEnabled" && command.enabled) {
							await this.#ensureIdentity();
						}
					}
					this.#emit();
					return;
				}
				case "peer-remote-review-settings":
					this.#commandRemoteReviewSettings(command);
					return;
				case "peer-add":
					this.#commandAdd(command);
					return;
				case "peer-edit-host":
					await this.#commandEditHost(command);
					return;
				case "peer-connect":
					await this.#commandConnect(command);
					return;
				case "peer-disconnect":
					this.#commandDisconnect(command);
					return;
				case "peer-remove":
					this.#commandRemove(command);
					return;
				case "peer-revoke":
					this.#commandRevoke(command);
					return;
				default:
					this.#transientNotice = NOTICE.invalidRequest;
					this.#emit();
			}
		} catch {
			// A closed/tearing-down coordinator owes nothing to this action.
			if (this.#closed || this.#tearingDown) return;
			this.#transientNotice = NOTICE.actionFailed;
			this.#emit();
		}
	}

	/**
	 * Latch admission synchronously, cancel every owned decision/timer/attempt,
	 * then resolve only once local network resources are confirmed settled. A
	 * rejection is the fixed {@link PeerCoordinatorCloseError}; it is never a
	 * fabricated success, and it never waits for remote work or receipt.
	 */
	close(): Promise<void> {
		if (this.#closePromise !== null) return this.#closePromise;
		this.#closed = true;
		this.#receiving.latchClosed();
		this.#destinations.latchClosed();
		this.#contentStream.latchClosed();
		this.#messaging.abort();
		// A closing coordinator forwards nothing: the viewer preference is now
		// effectively Off, which is an actual change for any in-flight admission.
		this.#contentStream.noteInputPolicy();
		// A closing owner exposes no remote deletion either: the existing bindings
		// are told before teardown retires them, so no delete proof spans the close.
		this.#noteRemoteHistoryPolicy();
		// A closing owner exposes no remote Review configuration either, and any
		// bounded wait for an automatic reconnect has no lifecycle left to watch.
		this.#noteRemoteReviewSettingsPolicy();
		this.#nudgeReviewSettingsWaits();
		this.#transientNotice = null;
		this.#closePromise = this.#teardown();
		return this.#closePromise;
	}

	// ---------------------------------------------------------------- lifecycle

	async #start(): Promise<void> {
		if (this.#closed) return;
		this.#emit();

		try {
			const store = openPeerPreferencesStoreWithPermissions({
				agentDir: this.#options.agentDir,
				permissions: this.#preferencesPermissions,
			});
			this.#preferencesStore = store;
			// Only a genuinely absent document is the in-memory defaults (both
			// default-on flags on); an unreadable or invalid one throws below.
			this.#applyPreferences(store.read() ?? DEFAULT_PEER_PREFERENCES);
			this.#preferencesLoaded = true;
		} catch (error) {
			// The original refusal keeps its own sanitized diagnostic: why it was
			// refused and which fixed object, never a default.
			this.#noteStorageRefusal("settings", error, false);
			this.#preferencesStore = null;
			// Unavailable settings are never defaults: viewer forwarding and the
			// owner history policy both stay off.
			this.#applyPreferences(null);
			this.#preferencesLoaded = false;
		}

		try {
			// The product path uses the existing safe default entry point; the
			// injected policy exists only for synthetic failure fixtures.
			this.#trustStore = this.#peerStatePermissions === undefined
				? openPeerStateStore({ agentDir: this.#options.agentDir })
				: openPeerStateStoreWithPermissions({
					agentDir: this.#options.agentDir,
					permissions: this.#peerStatePermissions,
				});
		} catch (error) {
			this.#noteStorageRefusal("trust", error, false);
			this.#trustStore = null;
		}
		// One read-only eligibility assessment, only for a permission refusal.
		this.#assessStorageIfApplicable();

		try {
			this.#bridge = createRosterBridgeHost({
				inventory: this.#options.inventory,
				authorizePeer: (peerKey) => this.#receiving.isGranted(peerKey),
				...(this.#options.closeOwnedSession === undefined
					? {}
					: { closeOwnedSession: this.#options.closeOwnedSession }),
				...(this.#options.recoverOwnedSession === undefined
					? {}
					: { recoverOwnedSession: this.#options.recoverOwnedSession }),
				// Observation is its own optional owner lane; it does not require a
				// native create provider or a native target catalog.
				...(this.#options.hostObservation === undefined
					? {}
					: { hostObservation: this.#options.hostObservation }),
				...(this.#options.spawnOwnedSession === undefined
					? {} : { spawnOwnedSession: this.#options.spawnOwnedSession }),
				...(this.#options.createOwnedSession === undefined
					? {}
					: { createOwnedSession: this.#options.createOwnedSession }),
				// The rename provider is handed over exactly like Close and Create: never
				// wrapped, never called here, and passed only when the caller really supplied
				// one, so an owner that holds no rename seam never acknowledges the capability.
				...(this.#options.renameOwnedSession === undefined
					? {}
					: { renameOwnedSession: this.#options.renameOwnedSession }),
				// The native pair is handed over exactly like Close, Create, and Rename:
				// never wrapped, never called here, and passed only when the caller really
				// supplied BOTH halves, so an owner without a native launch capability never
				// acknowledges the lane and never advertises a target it cannot launch.
				...(this.#options.nativeCreateOwnedSession === undefined
					|| this.#options.nativeCliTargets === undefined
					? {}
					: {
						nativeCreateOwnedSession: this.#options.nativeCreateOwnedSession,
						nativeCliTargets: this.#options.nativeCliTargets,
						// The owner's explicit fresh-probe declaration rides with the pair it
						// describes, and only as an exact `true`; nothing else claims probing.
						...(this.#options.nativeCliAvailability === true ? { nativeCliAvailability: true } : {}),
					}),
				// The owner's workspace-creation declaration is handed over only as an exact
				// `true`; the bridge acknowledges it only beside a creation lane it serves.
				...(this.#options.createWorkspaceSupported === true ? { createWorkspaceSupported: true } : {}),
				...(this.#options.createWorkspaceResultSupported === true ? { createWorkspaceResultSupported: true } : {}),
				// The clone declaration is likewise handed over only as an exact `true`.
				...(this.#options.cloneWorkspaceSupported === true ? { cloneWorkspaceSupported: true } : {}),
				// Only the exact-thread provider can equip the Codex rename lane, and
				// only alongside the validated native row/backend lane.
				...(this.#options.renameCodexOwnedSession === undefined
					|| this.#options.nativeCreateOwnedSession === undefined
					|| this.#options.nativeCliTargets === undefined
					? {}
					: { renameCodexOwnedSession: this.#options.renameCodexOwnedSession }),
				// The owner Saved pair exists only with the caller's REAL view factory:
				// the factory itself (never wrapped or called here; the bridge creates one
				// view per binding lazily after an authorized request) plus this
				// coordinator's live, fail-closed delete policy. There is no no-op provider
				// and no default permission.
				...(this.#options.savedCatalogViewFactory === undefined
					? {}
					: {
						savedCatalogView: this.#options.savedCatalogViewFactory,
						remoteHistoryDeleteExposed: (): boolean => this.readRemoteHistoryDeleteEnabled(),
					}),
				// The owner Review-settings pair exists only with the caller's REAL provider:
				// the provider itself (never wrapped, never called here, never given any
				// settings interpretation) plus this coordinator's live, fail-closed remote
				// opt-in, which the bridge re-reads at every admission, before every reply and
				// payload frame, and for the descriptive policy publication. There is no no-op
				// provider and no default permission.
				...(this.#options.reviewSettingsProvider === undefined
					? {}
					: {
						reviewSettingsProvider: this.#options.reviewSettingsProvider,
						remoteReviewSettingsExposed: (): boolean => this.readRemoteReviewSettingsEnabled(),
					}),
			});
		} catch {
			this.#bridge = null;
		}

		// Constructing the owner-side content endpoint allocates no socket, watch,
		// viewer, or timer; it becomes reachable only through a listener this
		// coordinator actually starts, and only when the caller supplied its own
		// owning-host service as the content source. Without it the transport keeps
		// refusing content upgrades, exactly as a metadata-only host does today.
		if (this.#options.contentSource !== undefined) {
			// The owner endpoint's own native IO support is enabled ONLY for an explicit
			// callback binding. It grants nothing and authorizes nothing by itself: that
			// endpoint still proves its own current provider, receiving grant, and lower
			// source for every protected request, independently of this side's outgoing
			// written-source proof. Without explicit callbacks the options are byte-for-
			// byte the previous ones.
			const hostOptions: OwnerContentHostOptions = {
				source: this.#options.contentSource,
				authorizePeer: (peerKey) => this.#receiving.mayEnter(peerKey),
				...(this.#contentStream.supportsNativeIo ? { nativeIo: true } : {}),
			};
			try {
				this.#contentHost = createSessionContentHost(hostOptions);
			} catch {
				this.#contentHost = null;
			}
		}

		this.#started = true;
		this.#emit();

		try {
			const preferences = this.#preferences;
			if (preferences?.interSessionCommunicationEnabled && this.#networkPolicyAuthorityAvailable()) await this.#ensureIdentity();
			if (this.#closed) return;
			if (preferences !== null && preferences.hosting.enabled) {
				// The awaited identity work may have overlapped a hosting change.
				const latest = this.#preferences;
				if (latest !== null) await this.#receiving.restore(latest.hosting);
			}
			// Close may have latched while starting; owned roles are never applied then.
			if (this.#closed) return;
			if (preferences !== null && preferences.autoReconnect) this.#destinations.resume();
			this.#emit();
		} finally {
			this.#startSettled = true;
		}
	}

	async #teardown(): Promise<void> {
		// `close()` already latched `#closed` synchronously before calling this.
		this.#tearingDown = true;
		this.#messaging.abort();
		let confirmed = true;

		// 1. Cancel owned human decisions (key approvals and pending incoming
		//    handles) and every automatic attempt/timer before any await.
		this.#consents.releaseAll();
		// The selected content stream is local state too: its display clears and its
		// endpoint is retired before the first await, so no continuation can publish a
		// view after close has latched admission.
		this.#contentStream.stop();
		this.#destinations.releaseRoutes();
		this.#routes?.close();
		this.#routes = null;

		// 2. Settle this side's local network resources. Listener teardown is bounded
		//    by the same owned-settlement deadline as every other retirement, so a
		//    close whose callback never arrives becomes a fixed rejection instead of
		//    an unbounded shutdown; the desired off intent is still persisted by the
		//    command that asked for it.
		this.#destinations.stop();
		if (!await this.#receiving.stop()) confirmed = false;
		const bridge = this.#bridge;
		this.#bridge = null;
		if (bridge !== null) {
			try {
				await bridge.stopAll();
			} catch {
				confirmed = false;
			}
		}
		// The content endpoint retires its own watch and viewer within its own bounded
		// API. A rejected `stopAll()` means at least one binding's local retirement is
		// NOT confirmed: the endpoint retains that evidence and refuses further
		// attaches, and this coordinator keeps the reference and rejects shutdown
		// instead of claiming a settled close. A fulfilled one is not treated as remote
		// receipt — nothing here ever waits for a peer.
		const contentHost = this.#contentHost;
		if (contentHost !== null) {
			let contentSettled = true;
			try {
				await contentHost.stopAll();
			} catch {
				contentSettled = false;
			}
			if (contentSettled) {
				this.#contentHost = null;
			} else {
				confirmed = false;
				this.#contentHostUnconfirmed = true;
			}
		}

		// 3. Wait for every accepted start/perform and every owned retirement to
		//    finish, so no continuation can create or retain a resource after close
		//    resolves. This waits for LOCAL settlement only; remote receipt and
		//    remote work are never awaited. A bounded wait turns an unconfirmed
		//    continuation into a fixed rejection instead of an unbounded shutdown.
		if (!await this.#settleInFlightOperations()) confirmed = false;
		// A continuation that raced the first sweep may have produced a resource;
		// retire it and barrier again before deciding the outcome.
		this.#destinations.stop();
		if (!await this.#receiving.stop()) confirmed = false;
		if (!await this.#settleInFlightOperations()) confirmed = false;

		// 4. Publish the settled local display state (listener off, no connected
		//    host) while the stores are still readable; close never claims a
		//    remote receipt or a remote session outcome.
		this.#emitFinal();

		// 5. Storage handles are ours and close synchronously.
		this.#trustStore?.close();
		this.#trustStore = null;
		this.#preferencesStore?.close();
		this.#preferencesStore = null;

		const settled =
			confirmed
			&& this.#receiving.read().settled
			&& this.#destinations.read().settled
			&& !this.#contentHostUnconfirmed
			&& this.#contentStream.read().settled
			&& this.#bridge === null
			&& this.#contentHost === null
			&& this.#consents.size === 0;
		if (!settled) throw new PeerCoordinatorCloseError();
	}

	/** Bounded barrier over every accepted start/perform and owned retirement. */
	async #settleInFlightOperations(): Promise<boolean> {
		const pending = [...this.#activeOperations];
		if (pending.length === 0) return true;
		return settledWithinDeadline(Promise.all(pending));
	}

	// ------------------------------------------------------------ receiving side

	#onPairingRequest(request: PeerPairingRequest): void {
		if (this.#closed || this.#tearingDown) {
			try {
				request.deny();
			} catch {
				// The request is already gone.
			}
			return;
		}
		this.#consents.addIncoming(request, {
			live: () => !this.#closed && request.isPending(),
			apply: (decision) => {
				try {
					return decision === "approve" ? this.#receiving.approve(request) : request.deny();
				} catch {
					return false;
				}
			},
		});
	}

	// The shared route transport. It also serves inbound peers, messaging, and
	// reverse consent, so it stays here; the views opened over it do not.
	#routes: PeerRoutes | null = null;
	#routesPending = false;

	#messaging = new AbortController();

	readSessionMessaging(): SessionPeerNetwork | undefined {
		if (!this.#networkPolicyAuthorityAvailable() || !this.#preferences?.interSessionCommunicationEnabled) return;
		const key = this.#currentIdentity()?.key;
		if (!key) return;
		const { signal } = this.#messaging;
		const current = () => !signal.aborted && this.#networkPolicyAuthorityAvailable()
			&& this.#preferences?.interSessionCommunicationEnabled === true && this.#currentIdentity()?.key.keyId === key.keyId;
		const hosts = () => current() ? this.#routes?.messagingHosts() ?? [] : [];
		return {
			hostId: sessionPeerHostId(key.keyId), hostName: machineLabel(), signal, hosts,
			destination: selector => {
				const remote = this.#destinations.ownerView(selector)?.key;
				const id = remote && sessionPeerHostId(remote.keyId);
				return id && hosts().includes(id) ? id : undefined;
			},
			message: async (id, request, stop) => {
				if (!current() || !this.#routes || stop.aborted) return { type: "error", result: "unavailable" };
				return this.#routes.message(id, request, AbortSignal.any([signal, stop]));
			},
		};
	}

	#attachRoutes(channel: PeerByteChannel, dialer: boolean): PeerByteChannel {
		if (!channel.routes) return channel;
		const identity = this.#currentIdentity();
		if (!identity) throw peerError("APP_REFUSED");
		if (!this.#routes) {
			this.#routes = new PeerRoutes({
				ownKey: identity.key,
				label: machineLabel(),
				authorize: (key) => this.#receiving.mayEnter(key),
				requestReverse: (key, label, signal) => this.#requestReverse(key, label, signal),
				accept: (stream, outbound) => {
					if (stream.lane === "app") this.#acceptRoster(stream, outbound);
					else if (this.#contentHost) this.#onContentChannel(this.#contentHost, stream, outbound);
					else void stream.close().catch(() => undefined);
				},
				changed: () => this.#scheduleRoutes(),
				onMessage: async (from, request, signal) => {
					const endpoint = this.readSessionMessaging();
					if (!endpoint || !this.#options.onSessionMessage) return { type: "error", result: "refused" };
					return this.#options.onSessionMessage(from, request, AbortSignal.any([signal, endpoint.signal]));
				},
			});
			this.#configureRoutes();
		}
		return this.#routes.attach(channel, dialer);
	}

	#configureRoutes(): void {
		const preferences = this.#networkPolicyAuthorityAvailable() ? this.#preferences : null;
		if (!preferences?.interSessionCommunicationEnabled && !this.#messaging.signal.aborted) {
			this.#messaging.abort();
			this.#messaging = new AbortController();
		}
		this.#routes?.configure({
			bidirectionalSyncEnabled: preferences?.bidirectionalSyncEnabled === true,
			relayHostsEnabled: preferences?.relayHostsEnabled === true,
			allowHostRelay: preferences?.allowHostRelay === true,
		});
	}

	#requestReverse(key: PeerKey, label: string, signal: AbortSignal): void {
		const store = this.#trustStore;
		const identity = this.#currentIdentity();
		if (!identity || !store || signal.aborted || this.#closed || this.#tearingDown) return;
		this.#consents.addReverse(
			{ key, label, signal },
			{
				live: (expiresAt) => !signal.aborted && !this.#closed && !this.#tearingDown
					&& this.#trustStore === store
					&& this.#preferences?.bidirectionalSyncEnabled === true && this.#networkPolicyAuthorityAvailable()
					&& Date.now() < expiresAt,
				apply: (decision) => {
					try {
						if (decision === "approve") this.#receiving.grantReverse(key, label, identity.key.keyId);
						return true;
					} catch (error) {
						this.#noteStorageRefusal("trust", error, true);
						this.#transientNotice = NOTICE.trustUnavailable;
						return false;
					}
				},
			},
		);
	}

	#scheduleRoutes(): void {
		if (this.#routesPending || this.#closed || this.#tearingDown) return;
		this.#routesPending = true;
		queueMicrotask(() => {
			this.#routesPending = false;
			if (this.#closed || this.#tearingDown) return;
			this.#emit();
		});
	}

	#ownerHosts(saved: readonly PeerUiHost[]): readonly PeerUiHost[] {
		if (!this.#routes) return saved;
		const owners = new Map<string, PeerUiHost>();
		const byKey = new Map<string, string>();
		for (const host of saved) {
			const pin = this.#destinations.savedView(host.id).key;
			if (!pin) {
				owners.set(host.id, host);
				continue;
			}
			const id = byKey.get(pin.keyId);
			if (id === undefined) {
				byKey.set(pin.keyId, host.id);
				owners.set(host.id, host);
			} else if (host.roster.state === "current" && owners.get(id)?.roster.state !== "current") {
				owners.delete(id);
				owners.set(host.id, host);
				byKey.set(pin.keyId, host.id);
			}
		}
		const routed = this.#destinations.routedViews();
		for (const view of routed) {
			const { id, via } = view;
			const relayLabel = via && (owners.get(byKey.get(via.keyId) ?? "")?.label
				?? this.#routes.routes().find((r) => !r.via && r.key.keyId === via.keyId)?.label
				?? "relay");
			const destination = this.#destination(id) ?? {
				id, label: view.label, host: "", port: 0, previouslyConnected: false, reconnectSuppressed: false,
			};
			owners.set(id, Object.freeze({
				...this.#hostSnapshot(destination, view),
				...(relayLabel ? { relayLabel } : {}),
			}));
		}
		return routed.length === 0 && owners.size === saved.length ? saved : Object.freeze([...owners.values()]);
	}

	#onAppChannel(channel: PeerByteChannel): void {
		try {
			if (!this.#receiving.mayEnter(channel.peerKey)) throw peerError("APP_REFUSED");
			const roster = this.#attachRoutes(channel, false);
			this.#logAcceptedConnection(channel);
			this.#acceptRoster(roster);
		} catch (error) {
			logApplicationEvent({
				event: "network.connection", level: "warn", outcome: "rejected", reason: transportFailureReason(error),
				peerId: channel.peerKey.keyId, ownerId: this.#currentIdentity()?.key.keyId,
			});
			void channel.close().catch(() => undefined);
		}
	}

	#acceptRoster(channel: PeerByteChannel, outbound = false): void {
		const bridge = this.#bridge;
		this.#receiving.admit(channel, outbound, bridge === null ? null : () => bridge.attach(channel));
	}

	/**
	 * Admit one inbound native viewport channel. It arrives on the SAME listener
	 * under the SAME directional receiving grant as metadata, is attached to the SAME
	 * owning-host service the roster bridge already uses, and is retired by the same
	 * listener teardown/Revoke graph. There is no second receiving authority, store,
	 * or listener here, and the endpoint itself re-checks authority before every
	 * protected write.
	 */
	#onContentChannel(contentHost: SessionContentHost, channel: PeerByteChannel, outbound = false): void {
		this.#receiving.admit(channel, outbound, this.#contentHost === contentHost
			// The endpoint refuses a channel that is not on the content lane, and refuses
			// while its own retirement is unconfirmed.
			? () => contentHost.attach(channel)
			: null);
	}

	// ------------------------------------------------------------- destinations

	#destination(id: string): PeerDestination | undefined {
		const preferences = this.#preferences;
		if (preferences === null) return undefined;
		return preferences.destinations.find((destination) => destination.id === id);
	}

	/** Change one saved destination's history or suppression, for this session even if unsaved. */
	#updateSavedDestination(id: string, patch: Partial<PeerDestination>): boolean {
		const preferences = this.#preferences;
		if (preferences === null) return false;
		return this.#savePreferences({
			...preferences,
			destinations: preferences.destinations.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
		}, { applyOnFailure: true });
	}

	#currentIdentity() {
		const store = this.#trustStore;
		if (store === null) return null;
		try {
			return store.identity;
		} catch {
			return null;
		}
	}

	async #ensureIdentity() {
		const store = this.#trustStore;
		if (store === null) {
			this.#transientNotice = NOTICE.trustUnavailable;
			this.#emit();
			return null;
		}
		try {
			const existing = store.identity;
			if (existing !== null) return existing;
		} catch {
			this.#transientNotice = NOTICE.trustUnavailable;
			this.#emit();
			return null;
		}
		try {
			return await store.initializeIdentity(machineLabel());
		} catch (error) {
			this.#transientNotice = NOTICE.identityUnavailable;
			this.#noteStorageRefusal("trust", error, true);
			this.#emit();
			return null;
		}
	}

	/**
	 * Track one owned retirement both for shutdown settlement and as a storage
	 * repair barrier. Its settlement re-publishes the snapshot so a repair that
	 * was busy only because of it can be offered again.
	 */
	#trackNetworkRetirement(retirement: Promise<void>): void {
		const settled = retirement.then(() => undefined, () => undefined);
		this.#pendingNetworkRetirements.add(settled);
		void settled.then(() => {
			this.#pendingNetworkRetirements.delete(settled);
			this.#emit();
		});
		void this.#track(retirement);
	}

	// ------------------------------------------------------------- owner Close

	/**
	 * Send one owner-routed Close through the destination's EXISTING connected
	 * metadata viewer.
	 *
	 * No selection, published stream, native conversation tuple, controller lease,
	 * or on-demand connection is involved: the request names one local saved
	 * destination plus the exact owner run and row the last roster observation
	 * named, and the owner's own real preflight decides what to do with it.
	 *
	 * The one lease this attempt borrows is revalidated after the await. A
	 * replacement or re-pin cannot inherit an older answer, so a completed result
	 * whose fences no longer hold is reported `unknown` rather than retargeted. The
	 * REVOKE that affects an OUTBOUND close is the owner's own receiving grant for
	 * this viewer; this side's local receiving direction never gates it.
	 */
	async #closeSession(target: PeerCloseTarget): Promise<PeerCloseResult> {
		if (this.#closed || this.#tearingDown) return { kind: "not-sent", reason: "not-ready" };
		const request = normalizeCloseTarget(target);
		if (request === null) return { kind: "not-sent", reason: "invalid-request" };
		// The lease also proves the verified destination facts: the pin saved for this
		// destination is still the key the live metadata channel really proved, and this
		// side's current identity is still the one the connection proves. No new pin is
		// written and no identity is created here.
		const lease = this.#destinations.borrow(request.hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null || !lease.holds()) return { kind: "not-sent", reason: "target-unavailable" };
		// The exact run and row must be present in the LAST observed roster of this
		// destination. A stale observation is allowed — the owner's preflight decides —
		// and the request is never rewritten to a newer run or a sibling row.
		const roster = lease.observation();
		if (roster.hostRunId !== request.hostRunId || roster.rows?.some((row) => row.id === request.rowId) !== true) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		// The owner never acknowledged Close support for this channel: no frame exists.
		if (!viewer.supportsClose) return { kind: "not-sent", reason: "capability-unsupported" };
		const result = await viewer.closeSession(
			{
				hostRunId: request.hostRunId,
				rowId: request.rowId,
				confirmed: request.confirmed,
			},
			{
				// The last-instant half of the SAME fence: the viewer evaluates this
				// synchronously immediately before it calls `channel.send`, so a request
				// whose destination, pin, identity, or connection was replaced while it
				// waited in the send queue is never submitted at all.
				stillCurrent: () => lease.holds(),
			},
		);
		// A positively-not-sent answer stays true regardless of any later change.
		if (result.kind === "not-sent") return result;
		if (!lease.holds()) {
			// The request may already have been submitted, so nothing here can claim it
			// never happened; an answer from a replaced destination is not this one's.
			return { kind: "unknown" };
		}
		return result;
	}

	/**
	 * Ask one connected owner to reopen one row's saved conversation (#922). The
	 * destination, run, row, and lease fences are Close's.
	 */
	async #recoverSession(target: PeerRecoverTarget): Promise<PeerRecoverResult> {
		if (this.#closed || this.#tearingDown) return { kind: "not-sent", reason: "not-ready" };
		if (!isRecord(target) || typeof target.hostId !== "string" || target.hostId.length === 0
			|| !isRosterBridgeIdentifier(target.hostRunId) || !isRosterBridgeIdentifier(target.rowId)) {
			return { kind: "not-sent", reason: "invalid-request" };
		}
		const { hostId, hostRunId, rowId } = target;
		const lease = this.#destinations.borrow(hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null || !lease.holds()
			|| lease.observation().hostRunId !== hostRunId
			|| lease.observation().rows?.some((row) => row.id === rowId) !== true) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		if (viewer.supportsRecover !== true || viewer.recoverSession === undefined) {
			return { kind: "not-sent", reason: "capability-unsupported" };
		}
		const result = await viewer.recoverSession({ hostRunId, rowId }, { stillCurrent: () => lease.holds() });
		return result.kind === "not-sent" || lease.holds() ? result : { kind: "unknown" };
	}

	// ------------------------------------------------------- owner create (rowless)

	/**
	 * Create one blank child in ONE exact owner run through the destination's
	 * EXISTING connected metadata viewer.
	 *
	 * No row, selection, published stream, native conversation tuple, controller
	 * lease, or on-demand connection is involved, and an owner whose current roster
	 * is empty is a perfectly valid first target. The request names one local saved
	 * destination, the exact owner run its last WRITTEN form destination named, and
	 * the canonical workspace that form held; the owner's own provider decides and
	 * starts the child.
	 *
	 * The one lease this attempt borrows is revalidated after the await. The caller's
	 * own written-form/run/workspace proof is REQUIRED and is combined with those
	 * independent owner facts inside the transport write boundary, with the owner
	 * facts re-proved AFTER the callback returns, so an admission-only proof can never
	 * submit a stale create. A completed result whose fences no longer hold is
	 * reported `unknown` rather than retargeted, and nothing is created, selected, or
	 * focused locally.
	 */
	async #spawnSession(target: PeerSpawnTarget, options: PeerCreateOptions): Promise<PeerCreateResult> {
		// Captured from own data descriptors without running any getter, so a getter on
		// another field can never erase or change the clone intent read here; the
		// local `hostId` handle never enters the payload. Key order is kept.
		const input = captureOwnerSessionSpawn(target, true);
		if (input === null || typeof input.hostId !== "string" || input.hostId.length === 0) {
			return { kind: "not-sent", reason: "invalid-request" };
		}
		const { hostId, payload } = input;
		return this.#createSession({ hostId, hostRunId: payload.hostRunId, workspace: payload.workspace }, options, payload);
	}

	async #createSession(target: PeerCreateTarget, options: PeerCreateOptions,
		spawnRequest?: OwnerSessionSpawnRequest): Promise<PeerCreateResult> {
		if (this.#closed || this.#tearingDown) return { kind: "not-sent", reason: "not-ready" };
		const request = spawnRequest === undefined ? normalizeCreateTarget(target) : target;
		if (request === null) return { kind: "not-sent", reason: "invalid-request" };
		// The caller's last-instant proof is required, not optional: without a real
		// written form/run/workspace fence nothing may be submitted at all.
		const proof: unknown = options;
		if (!isRecord(proof) || typeof proof.stillCurrent !== "function") {
			return { kind: "not-sent", reason: "invalid-request" };
		}
		const callerStillCurrent = proof.stillCurrent;
		// A native catalog refresh is retiring and replacing this destination's
		// subscription right now: nothing is submitted beside it or queued behind it.
		// It is checked first, so a connection lost during a refresh still answers `busy`.
		if (this.#destinations.ownerView(request.hostId)?.refreshing) return { kind: "not-sent", reason: "busy" };
		// The exact run the caller's written form destination named must still be the
		// run this side observed for that destination. A row is never required, and a
		// missing, newer, or unknown run is refused rather than rewritten.
		const lease = this.#destinations.borrow(request.hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null || !this.#createFenceHolds(lease, request.hostRunId)) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		// The owner never acknowledged create support for this channel: no frame exists.
		if (spawnRequest === undefined ? !viewer.supportsCreate
			: viewer.supportsSessionSpawn !== true || typeof viewer.spawnSession !== "function") {
			return { kind: "not-sent", reason: "capability-unsupported" };
		}
		// Creation intent is never dropped: without negotiated support nothing is sent.
		const creation = (spawnRequest ?? request).createWorkspace;
		if (!this.#creationHostSupport(lease.view(), creation)) {
			return { kind: "not-sent", reason: "capability-unsupported" };
		}
		const submit = (sendOptions: { readonly stillCurrent: () => boolean }) => spawnRequest === undefined
			? viewer.createSession({
				hostRunId: request.hostRunId,
				workspace: request.workspace,
				...(creation ? { createWorkspace: creation } : {}),
			}, sendOptions)
			: viewer.spawnSession!(spawnRequest, sendOptions);
		const result = await submit(
			{
				stillCurrent: () => {
					let callerOwns = false;
					try {
						callerOwns = callerStillCurrent() === true;
					} catch {
						// An unavailable caller proof is no proof at all.
						return false;
					}
					if (!callerOwns) return false;
					// The independent owner facts are re-proved AFTER the caller's proof
					// returns, so a callback cannot authorize a create on its own, and the
					// requested owner run is re-checked here at the transport boundary.
					return this.#createFenceHolds(lease, request.hostRunId);
				},
			},
		);
		// A positively-not-sent answer stays true regardless of any later change.
		if (result.kind === "not-sent") return result;
		if (spawnRequest === undefined
			? !lease.holds()
			: !this.#createFenceHolds(lease, request.hostRunId)) {
			// Submitted work is never replayed or attributed to a replacement run.
			return { kind: "unknown" };
		}
		return result;
	}

	/**
	 * Send one owner-routed NATIVE create through the destination's EXISTING
	 * connected metadata viewer, and never throw.
	 *
	 * The routing, fencing, and honesty rules are the Pi create's, deliberately
	 * unchanged in kind: this side's last observation must still name the EXACT owner
	 * run the request was built for, the remembered pin must equal the key the live
	 * metadata channel really proved, this side's current identity must equal the key
	 * the borrowed client proves, and the caller's written-form proof is REQUIRED and
	 * combined with those independent facts inside the transport write boundary,
	 * re-proved after it returns. Two things are added and nothing is relaxed:
	 *
	 * - the owner must have acknowledged the native lane for THIS channel, and
	 * - the backend and target id must be one exact descriptor the owner advertised
	 *   in the LAST COMPLETE CURRENT observation of that same run.
	 *
	 * A stale or never observation, another run, a catalog-free observation, an
	 * unknown id, or an id the owner advertised for the other backend is refused
	 * before submission. Nothing falls back to a default target, to the other
	 * backend, or to a Pi create; nothing local is created, selected, or focused; and
	 * a completed result whose fences no longer hold is reported `unknown`, never
	 * retargeted or replayed.
	 */
	async #createNativeSession(
		target: PeerNativeCreateTarget,
		options: PeerCreateOptions,
	): Promise<PeerCreateResult> {
		if (this.#closed || this.#tearingDown) return { kind: "not-sent", reason: "not-ready" };
		const request = normalizeNativeCreateTarget(target);
		if (request === null) return { kind: "not-sent", reason: "invalid-request" };
		// The caller's last-instant proof is required, exactly as for a Pi create.
		const proof: unknown = options;
		if (!isRecord(proof) || typeof proof.stillCurrent !== "function") {
			return { kind: "not-sent", reason: "invalid-request" };
		}
		const callerStillCurrent = proof.stillCurrent;
		// A native catalog refresh is retiring and replacing this destination's
		// subscription right now: nothing is submitted beside it or queued behind it.
		// It is checked first, so a connection lost during a refresh still answers `busy`.
		if (this.#destinations.ownerView(request.hostId)?.refreshing) return { kind: "not-sent", reason: "busy" };
		// The exact run the caller's written form destination named must still be the
		// run this side observed for that destination. A row is never required, and a
		// missing, newer, or unknown run is refused rather than rewritten.
		const lease = this.#destinations.borrow(request.hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null || !this.#createFenceHolds(lease, request.hostRunId)) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		// The owner never acknowledged the native lane: no native frame exists, and a
		// Pi create is never attempted in its place.
		let supported = false;
		try {
			supported = viewer.supportsNative === true;
		} catch {
			supported = false;
		}
		if (!supported) return { kind: "not-sent", reason: "capability-unsupported" };
		// Creation intent is never dropped: without negotiated support nothing is sent.
		const creation = request.createWorkspace;
		if (!this.#creationHostSupport(lease.view(), creation)) {
			return { kind: "not-sent", reason: "capability-unsupported" };
		}
		// Only a CURRENT complete observation of this exact run can authorize a
		// target, and only one the owner itself advertised.
		const roster = lease.observation();
		if (roster.state !== "current" || roster.rows === null) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		const advertised = copyNativeTargets(roster.nativeCliTargets);
		if (advertised === null) return { kind: "not-sent", reason: "target-unavailable" };
		if (findRemoteNativeCliTarget(advertised, request.backend, request.targetId) === null) {
			return { kind: "not-sent", reason: "invalid-request" };
		}
		const result = await viewer.createNativeSession(
			{
				hostRunId: request.hostRunId,
				workspace: request.workspace,
				backend: request.backend,
				targetId: request.targetId,
				...(creation ? { createWorkspace: creation } : {}),
			},
			{
				stillCurrent: () => {
					let callerOwns = false;
					try {
						callerOwns = callerStillCurrent() === true;
					} catch {
						// An unavailable caller proof is no proof at all.
						return false;
					}
					if (!callerOwns) return false;
					// The independent owner facts are re-proved AFTER the caller's proof
					// returns, and so is the exact advertised target, which the owner may
					// have withdrawn while this request waited.
					return this.#nativeCreateFenceHolds(lease, request.hostRunId, request.backend, request.targetId);
				},
			},
		);
		// A positively-not-sent answer stays true regardless of any later change.
		if (result.kind === "not-sent") return result;
		if (!lease.holds()) {
			// The request may already have been submitted, so nothing here can claim it
			// never happened; an answer from a replaced destination is not this one's.
			return { kind: "unknown" };
		}
		return result;
	}

	/**
	 * The native create's last-instant fence: the Pi create's full fence, plus this
	 * side still holding a CURRENT complete observation of the requested run whose
	 * advertised catalog still contains this exact backend and target id.
	 */
	#nativeCreateFenceHolds(lease: DestinationLease, hostRunId: string, backend: unknown, targetId: unknown): boolean {
		if (!this.#createFenceHolds(lease, hostRunId)) return false;
		const roster = lease.observation();
		if (roster.state !== "current" || roster.rows === null) return false;
		const advertised = copyNativeTargets(roster.nativeCliTargets);
		if (advertised === null) return false;
		return findRemoteNativeCliTarget(advertised, backend, targetId) !== null;
	}

	/**
	 * The create-specific last-instant fence: the lease still holds AND this side
	 * still observes the EXACT owner run the request was built for. It is re-proved
	 * after the caller's own proof inside the transport write boundary, so an
	 * over-permissive or stale caller callback can never submit a create for a run
	 * whose observation was replaced while the request waited.
	 *
	 * Close keeps its own fence unchanged: a close names an existing row, while a
	 * create names the run itself.
	 */
	#createFenceHolds(lease: DestinationLease, hostRunId: string): boolean {
		return lease.holds() && isOwnerCreateRunStillCurrent(lease.observation().hostRunId, hostRunId);
	}

	// ------------------------------------------------------------ owner rename

	/**
	 * Send one owner-routed rename of ONE exact native conversation tuple through the
	 * destination's EXISTING connected metadata viewer, and never throw.
	 *
	 * No selection, open form, published stream, controller lease, or on-demand
	 * connection is involved: the request names one local saved destination, the exact
	 * owner run and row of this side's LAST COMPLETE CURRENT roster observation, that
	 * row's observed native conversation id and epoch, and the name the caller's own
	 * written editor holds. A stale or `never` observation, an absent row, a row with
	 * no native conversation, a different id, or a moved epoch is refused rather than
	 * quietly retargeted to a newer tuple or a sibling row, and nothing is ever
	 * renamed, replayed, cancelled, retried, or invented locally here.
	 *
	 * The lease is borrowed BEFORE any callout and revalidated at admission, again
	 * inside the raw viewer's ordered write boundary, and again after the operation
	 * completes, each time with the current run/row/native tuple. The caller's REQUIRED
	 * written-editor proof is combined with those independent facts, which are then
	 * re-proved AFTER that arbitrary callback returns, so a reentrant proof can never
	 * authorize a rename on its own. A completed result whose fences no longer hold is
	 * reported `unknown`, never a success and never a fresh attempt.
	 */
	async #renameSession(target: PeerRenameTarget, options: PeerRenameOptions): Promise<PeerRenameResult> {
		let invoked = false;
		try {
			return await this.#renameSessionFenced(target, options, () => {
				invoked = true;
			});
		} catch {
			// A hostile input or an unavailable raw API never becomes a rejection, and a
			// fault after invocation is never a false claim that nothing was submitted.
			return invoked ? { kind: "unknown" } : { kind: "not-sent", reason: "not-ready" };
		}
	}

	async #renameSessionFenced(
		target: PeerRenameTarget,
		options: PeerRenameOptions,
		markInvoked: () => void,
	): Promise<PeerRenameResult> {
		if (this.#closed || this.#tearingDown) return { kind: "not-sent", reason: "not-ready" };
		const request = normalizeRenameTarget(target);
		if (request === null) return { kind: "not-sent", reason: "invalid-request" };
		// The caller's last-instant proof is REQUIRED, not optional, exactly as for
		// Create: the name comes from the caller's own written editor, and this
		// coordinator holds no written-name authority of its own to substitute for it.
		let proofValue: unknown;
		try {
			proofValue = isRecord(options) ? options.stillCurrent : undefined;
		} catch {
			proofValue = undefined;
		}
		if (typeof proofValue !== "function") return { kind: "not-sent", reason: "invalid-request" };
		const callerProof = proofValue as () => unknown;
		const callerHolds = (): boolean => {
			try {
				return callerProof() === true;
			} catch {
				// An unavailable caller proof is no proof at all.
				return false;
			}
		};
		const lease = this.#destinations.borrow(request.hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null) return { kind: "not-sent", reason: "target-unavailable" };
		// Admission: every independent fact, then the caller's proof, then the same
		// facts re-proved AFTER that arbitrary callback returns.
		if (!this.#renameFenceHolds(lease, request)) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		// The owner never acknowledged rename support for this channel: no frame exists
		// to send, and no local rename is attempted in its place.
		let supported = false;
		try {
			supported = viewer.supportsRename === true;
		} catch {
			supported = false;
		}
		if (!supported) return { kind: "not-sent", reason: "capability-unsupported" };
		if (!callerHolds()) return { kind: "not-sent", reason: "target-unavailable" };
		if (!this.#renameFenceHolds(lease, request)) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		markInvoked();
		const result = await viewer.renameSession(
			{
				hostRunId: request.hostRunId,
				rowId: request.rowId,
				expectedSessionId: request.expectedSessionId,
				expectedSessionEpoch: request.expectedSessionEpoch,
				name: request.name,
			},
			{
				// The last-instant half of the SAME fence, evaluated synchronously by the
				// raw viewer immediately before its queued write calls `channel.send`: the
				// caller's proof, then this side's independent facts re-proved after it, so
				// a request whose destination, pin, identity, run, row, or native tuple moved
				// while it waited in the send queue is never submitted at all.
				stillCurrent: () => {
					if (!callerHolds()) return false;
					return this.#renameFenceHolds(lease, request);
				},
			},
		);
		// A positively-not-sent answer stays true regardless of any later change.
		if (result.kind === "not-sent") return result;
		if (!this.#renameFenceHolds(lease, request)) {
			// The request may already have been submitted, so nothing here can claim it
			// never happened; an answer from a replaced destination, run, row, or native
			// tuple is not this request's and is never reported as this rename's success.
			return { kind: "unknown" };
		}
		return result;
	}

	/**
	 * True only while THIS side's current observation of one destination still names
	 * the exact owner run, row, and native conversation tuple one rename was built
	 * for. A `never` or stale observation, an absent row, no native conversation, a
	 * different id, or a moved epoch is never a match. This is a pure read, so it can
	 * be repeated at admission, inside the raw write boundary, and after completion.
	 */
	#renameRosterCurrent(
		roster: RosterObservation,
		request: Pick<
			PeerRenameTarget,
			"hostRunId" | "rowId" | "expectedSessionId" | "expectedSessionEpoch"
		>,
	): boolean {
		if (roster.state !== "current" || roster.rows === null) return false;
		if (roster.hostRunId !== request.hostRunId) return false;
		const row = roster.rows.find((candidate) => candidate.id === request.rowId);
		return isOwnerRenameTupleStillCurrent(row?.nativeSession, request);
	}

	/**
	 * The rename fence: the lease still holds AND this side still observes the exact
	 * requested run, row, and native conversation tuple in a complete current roster
	 * observation.
	 */
	#renameFenceHolds(
		lease: DestinationLease,
		request: Pick<
			PeerRenameTarget,
			"hostRunId" | "rowId" | "expectedSessionId" | "expectedSessionEpoch"
		>,
	): boolean {
		return lease.holds() && this.#renameRosterCurrent(lease.observation(), request);
	}

	/**
	 * Send one exact Codex rename through the existing metadata viewer, never
	 * substituting a newer selection, caption write, Pi rename, or reconnect.
	 *
	 * The lease is borrowed BEFORE any callout and revalidated at admission, again
	 * inside the raw viewer's ordered write boundary, and again after the operation
	 * completes. The caller's REQUIRED written-editor proof is combined with those
	 * independent facts, which are then re-proved AFTER that arbitrary callback
	 * returns, so a reentrant proof can never authorize a rename on its own. A
	 * completed result whose fences no longer hold is reported `unknown`.
	 */
	async #renameNativeSession(
		target: PeerCodexRenameTarget,
		options: PeerRenameOptions,
	): Promise<PeerCodexRenameResult> {
		let invoked = false;
		try {
			return await this.#renameNativeSessionFenced(target, options, () => {
				invoked = true;
			});
		} catch {
			// A hostile input or an unavailable raw API never becomes a rejection, and a
			// fault after invocation is never a false claim that nothing was submitted.
			return invoked ? { kind: "unknown" } : { kind: "not-sent", reason: "not-ready" };
		}
	}

	async #renameNativeSessionFenced(
		target: PeerCodexRenameTarget,
		options: PeerRenameOptions,
		markInvoked: () => void,
	): Promise<PeerCodexRenameResult> {
		if (this.#closed || this.#tearingDown) return { kind: "not-sent", reason: "not-ready" };
		const request = normalizeNativeRenameTarget(target);
		if (request === null) return { kind: "not-sent", reason: "invalid-request" };
		// The caller's last-instant proof is REQUIRED, exactly as for the Pi rename:
		// the name comes from the caller's own written editor, and this coordinator
		// holds no written-name authority of its own to substitute for it.
		let proofValue: unknown;
		try {
			proofValue = isRecord(options) ? options.stillCurrent : undefined;
		} catch {
			proofValue = undefined;
		}
		if (typeof proofValue !== "function") return { kind: "not-sent", reason: "invalid-request" };
		const callerProof = proofValue as () => unknown;
		const callerHolds = (): boolean => {
			try {
				return callerProof() === true;
			} catch {
				// An unavailable caller proof is no proof at all.
				return false;
			}
		};
		const lease = this.#destinations.borrow(request.hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null) return { kind: "not-sent", reason: "target-unavailable" };
		// An ordinary native channel can still read labels, but cannot rename.
		let supported = false;
		try {
			supported = viewer.supportsNativeName === true;
		} catch {
			supported = false;
		}
		if (!supported) return { kind: "not-sent", reason: "capability-unsupported" };
		if (!this.#nativeRenameFenceHolds(lease, request)) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		if (!callerHolds()) return { kind: "not-sent", reason: "target-unavailable" };
		if (!this.#nativeRenameFenceHolds(lease, request)) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		markInvoked();
		const wire: OwnerCodexRenameRequest = {
			hostRunId: request.hostRunId,
			rowId: request.rowId,
			backend: request.backend,
			nativeNameSelection: request.nativeNameSelection,
			name: request.name,
		};
		const result = await viewer.renameCodexSession(wire, {
			// The last-instant half of the SAME fence, evaluated synchronously by the
			// raw viewer immediately before its queued write calls `channel.send`: the
			// caller's proof, then this side's independent facts re-proved after it, so a
			// request whose destination, pin, identity, run, row, or selection moved while
			// it waited in the send queue is never submitted at all.
			stillCurrent: () => {
				if (!callerHolds()) return false;
				return this.#nativeRenameFenceHolds(lease, request);
			},
		});
		// A positively-not-sent answer stays true regardless of any later change.
		if (result.kind === "not-sent") return result;
		if (!this.#nativeRenameFenceHolds(lease, request)) {
			// The request may already have been submitted, so nothing here can claim it
			// never happened; a result for an old selection never names a successor.
			return { kind: "unknown" };
		}
		return result;
	}

	/**
	 * The exact Codex rename fence: the lease still holds AND this side still observes
	 * the exact requested run, row and opaque Codex selection, in a complete current
	 * roster observation.
	 */
	#nativeRenameFenceHolds(
		lease: DestinationLease,
		request: Pick<PeerCodexRenameTarget, "hostRunId" | "rowId" | "backend" | "nativeNameSelection">,
	): boolean {
		if (!lease.holds()) return false;
		const roster = lease.observation();
		if (roster.state !== "current" || roster.rows === null) return false;
		if (roster.hostRunId !== request.hostRunId) return false;
		const row = roster.rows.find((candidate) => candidate.id === request.rowId);
		return isOwnerCodexRenameRowStillCurrent(row, request);
	}

	// ------------------------------------------------- owner Saved (requester side)

	/**
	 * Send one requester Saved request through the destination's EXISTING connected
	 * metadata viewer, and never throw.
	 *
	 * Until the raw Saved API is invoked, every refusal is positive proof that no
	 * bytes reached the transport (`not-sent`). Once it is invoked, the only honest
	 * answers are the raw API's own `not-sent` (its write boundary refused), the
	 * owner's correlated result, or `unknown`; an unexpected fault after invocation
	 * is `unknown`, never a false `not-sent`.
	 */
	async #savedRequest(kind: SavedOperation, target: unknown, options: unknown): Promise<PeerSavedResult<unknown>> {
		let invoked = false;
		try {
			return await this.#savedRequestFenced(kind, target, options, () => {
				invoked = true;
			});
		} catch {
			return invoked ? { kind: "unknown" } : { kind: "not-sent", reason: "not-ready" };
		}
	}

	/**
	 * The fenced Saved path. Nothing is selected, focused, or required to be
	 * displayed: no native tuple, content source, canonical geometry, or row is
	 * involved, and an owner whose current roster is empty is a valid target. The
	 * request names one local saved destination plus the EXACT owner run this side
	 * last observed for it, and is copied onto a closed frozen request first.
	 *
	 * Fences: the lease, borrowed BEFORE any callout so an A -> B -> A change inside
	 * caller code cannot restore it, and the exact observed owner run. The caller's
	 * REQUIRED proof runs at admission and again inside the raw write boundary, and
	 * these fences are re-proved after it returns each time.
	 *
	 * This viewer's own native input/copy preference and its own (owner-side)
	 * remote-history delete setting never gate a Saved request. Delete/prepare
	 * requires the owner's current positive description at admission and send;
	 * the owner independently decides its policy once when admitting the request.
	 * Nothing is retried, replayed, reconnected,
	 * re-granted, or cancelled here, and an ordinary roster publication or revision
	 * never invalidates a catalog, a result, or an accepted mutation.
	 */
	async #savedRequestFenced(
		kind: SavedOperation,
		target: unknown,
		options: unknown,
		markInvoked: () => void,
	): Promise<PeerSavedResult<unknown>> {
		if (this.#closed || this.#tearingDown) return { kind: "not-sent", reason: "not-ready" };
		let request: NormalizedSavedTarget | null;
		try {
			request = normalizeSavedTarget(kind, target);
		} catch {
			// A hostile getter or revoked proxy is a malformed request, never a rejection.
			request = null;
		}
		if (request === null) return { kind: "not-sent", reason: "invalid-request" };
		// The caller's proof is required, not optional: without a real logical-read or
		// written-mutation fence nothing may be submitted at all.
		let proofValue: unknown;
		try {
			proofValue = isRecord(options) ? options.stillCurrent : undefined;
		} catch {
			proofValue = undefined;
		}
		if (typeof proofValue !== "function") return { kind: "not-sent", reason: "invalid-request" };
		const callerProof = proofValue as () => unknown;
		const callerHolds = (): boolean => {
			try {
				return callerProof() === true;
			} catch {
				// An unavailable caller proof is no proof at all.
				return false;
			}
		};
		// Without the explicit requester opt-in this side never offered Saved, so no
		// Saved frame exists to send at all.
		if (!this.#savedViewer) return { kind: "not-sent", reason: "capability-unsupported" };
		const lease = this.#destinations.borrow(request.hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null) return { kind: "not-sent", reason: "target-unavailable" };
		const hostRunId = request.request.hostRunId;
		if (!this.#savedFenceHolds(lease, hostRunId)) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		// The owner never acknowledged Saved for this channel: no frame exists.
		const saved = viewer.saved;
		if (saved === undefined || saved.supported !== true) {
			return { kind: "not-sent", reason: "capability-unsupported" };
		}
		// Admission: the caller's proof, then every borrowed fact re-proved AFTER it
		// returns, because it is arbitrary code that may reenter this coordinator.
		if (!callerHolds()) return { kind: "not-sent", reason: "target-unavailable" };
		if (!this.#savedFenceHolds(lease, hostRunId)) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		// Current last-advertised owner exposure only: no policy transition history.
		const deleteExposed = (): boolean =>
			this.#savedHostFacts(lease.view())?.deleteExposed === true;
		if (kind === "remove" && (!deleteExposed()
			|| !this.#savedFenceHolds(lease, hostRunId))) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		const sendOptions = Object.freeze({
			// The last-instant half of the same fence, evaluated synchronously by the
			// raw viewer immediately before its queued write calls `channel.send`.
			stillCurrent: (): boolean => {
				if (!callerHolds()) return false;
				if (kind === "remove") {
					if (!this.#savedFenceHolds(lease, hostRunId)) return false;
					if (!deleteExposed()) return false;
				}
				return this.#savedFenceHolds(lease, hostRunId);
			},
		});
		markInvoked();
		const result = await this.#dispatchSaved(saved, request, sendOptions);
		// The raw API's own positive not-sent stays true regardless of later changes.
		if (result.kind === "not-sent") return result;
		if (result.kind !== "owner-result") return { kind: "unknown" };
		// Correlated to the EXACT captured request: another run, catalog, result, or
		// offset establishes nothing about this one and is never retargeted.
		if (!savedOutcomeAnswers(request, result.outcome)) return { kind: "unknown" };
		// A read is description for the destination it was asked of: one that is no
		// longer the same live destination and run is not this request's. A resume or
		// delete the captured request saw completed stays reported exactly as
		// observed, even when the viewer, the owner policy, or a newer request moved
		// on afterwards: it is never turned into a refusal or a not-sent.
		if (
			isSavedRead(request.kind)
			&& !this.#savedFenceHolds(lease, hostRunId)
		) {
			return { kind: "unknown" };
		}
		return result;
	}

	/** Hand one validated request to the matching raw Saved operation. */
	#dispatchSaved(
		saved: RosterBridgeSavedViewer,
		request: NormalizedSavedTarget,
		options: { readonly stillCurrent: () => boolean },
	): Promise<PeerSavedResult<unknown>> {
		switch (request.kind) {
			case "list":
				return saved.list(request.request, options);
			case "search":
				return saved.search(request.request, options);
			case "window":
				return saved.window(request.request, options);
			case "resume":
				return saved.resume(request.request, options);
			case "remove":
				return saved.remove(request.request, options);
			default:
				return Promise.resolve({ kind: "unknown" });
		}
	}

	/**
	 * The Saved fence: the requester opt-in, a lease that still holds, and this side
	 * still observing the EXACT requested owner run. It is a pure read of current
	 * state, so it can be repeated at admission, inside the raw write boundary, and
	 * after a read completes.
	 */
	#savedFenceHolds(lease: DestinationLease, hostRunId: string): boolean {
		if (!this.#savedViewer || !lease.holds()) return false;
		const observed = lease.observation().hostRunId;
		return typeof observed === "string" && observed.length > 0 && observed === hostRunId;
	}

	// -------------------------------------------------- remote Review settings

	/**
	 * Load one owner's persisted Review configuration through that destination's
	 * EXISTING connected metadata viewer. Nothing is selected, focused, or displayed:
	 * the request names one local saved destination plus the EXACT owner run this side
	 * last observed, and the owner's own live opt-in and data layer decide everything
	 * about the configuration itself.
	 */
	loadRemoteReviewSettings(
		target: PeerRemoteReviewSettingsTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsLoadResult> {
		return this.#reviewSettingsRequest<PeerReviewSettingsLoadOutcome>("load", target, options);
	}

	/**
	 * Hand one opaque envelope to one owner's Review configuration through the same
	 * existing connected metadata viewer. This coordinator reads no field of the
	 * envelope, keeps no copy beyond the single admission copy it submits, and never
	 * re-sends it: a save that may have reached the owner is never replayed.
	 */
	saveRemoteReviewSettings(
		target: PeerRemoteReviewSettingsSaveTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsSaveResult> {
		return this.#reviewSettingsRequest<PeerReviewSettingsSaveOutcome>("save", target, options);
	}

	/**
	 * The one fenced Review-settings path behind both methods.
	 *
	 * Fences, all read from live state so an A -> B -> A change inside caller code
	 * cannot restore them: the lease on one exact connection, and this side still
	 * holding a CURRENT complete observation of the EXACT owner run the caller named.
	 * The caller's REQUIRED proof runs at admission and again inside the raw write
	 * boundary, and these fences are re-proved after it returns each time. The owner's
	 * last description of its own opt-in must be a positive On for that exact run:
	 * absent, unknown, and Off are never eligible, and the owner independently re-reads
	 * its live opt-in anyway.
	 *
	 * `not-sent` is produced only where this side can positively prove no byte reached
	 * the transport. Once the write was invoked the only honest answers are the owner's
	 * own result or `unknown`, so a save is never replayed, retried, reconnected, or
	 * cancelled here. A late LOAD answer whose destination, run, pin, or channel is no
	 * longer the one this request was built for is `unknown`, never a payload handed over
	 * for a different connection; a save the captured request saw accepted stays reported
	 * exactly as observed.
	 */
	async #reviewSettingsRequest<Outcome>(
		kind: ReviewSettingsOperation,
		target: PeerRemoteReviewSettingsTarget,
		options: PeerRemoteReviewSettingsOptions | undefined,
	): Promise<PeerReviewSettingsResult<Outcome>> {
		if (this.#closed || this.#tearingDown) return { kind: "not-sent", reason: "not-ready" };
		let request: NormalizedReviewSettingsTarget | null;
		try {
			request = normalizeReviewSettingsTarget(kind, target);
		} catch {
			// A hostile getter or revoked proxy is a malformed request, never a rejection.
			request = null;
		}
		if (request === null) return { kind: "not-sent", reason: "invalid-request" };
		// The caller's proof is required, not optional: without a real logical-read or
		// written-frame fence nothing may be submitted at all.
		let proofValue: unknown;
		let signalValue: unknown;
		let waitValue: unknown;
		try {
			proofValue = isRecord(options) ? options.stillCurrent : undefined;
			signalValue = isRecord(options) ? options.signal : undefined;
			waitValue = isRecord(options) ? options.waitForReconnectMs : undefined;
		} catch {
			proofValue = undefined;
		}
		if (typeof proofValue !== "function") return { kind: "not-sent", reason: "invalid-request" };
		const callerProof = proofValue as () => unknown;
		const callerHolds = (): boolean => {
			try {
				return callerProof() === true;
			} catch {
				// An unavailable caller proof is no proof at all.
				return false;
			}
		};
		let signalAccepted = true;
		try {
			signalAccepted = signalValue === undefined || isAbortSignalLike(signalValue);
		} catch {
			// A throwing `aborted`/`addEventListener` probe is a malformed request,
			// never a rejection out of an API that documents a result for every call.
			signalAccepted = false;
		}
		if (!signalAccepted) return { kind: "not-sent", reason: "invalid-request" };
		const signal = signalValue as AbortSignal | undefined;
		// Read through one helper: `signal?.aborted` must be re-evaluated at every
		// admission, wait check, and transport write, not narrowed once by an earlier
		// check in this same function.
		const aborted = (): boolean => {
			try {
				return signal !== undefined && signal.aborted === true;
			} catch {
				// An unavailable signal is treated as one the caller already abandoned.
				return true;
			}
		};
		if (aborted()) return { kind: "not-sent", reason: "not-ready" };
		// The optional reconnect wait is a real bounded interval or nothing at all:
		// a malformed value is refused rather than clamped or ignored.
		if (waitValue !== undefined
			&& (typeof waitValue !== "number" || !Number.isSafeInteger(waitValue)
				|| waitValue < 1 || waitValue > PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS)) {
			return { kind: "not-sent", reason: "invalid-request" };
		}
		const waitMs = typeof waitValue === "number" ? waitValue : 0;
		const normalized = request;
		// Bind the EXACT connection this request may write on, before anything is
		// awaited. No later attempt, schedule, or replacement channel may answer for it.
		let borrowed = this.#destinations.borrow(request.hostId);
		let refusal = this.#reviewSettingsSendReason(borrowed, normalized.hostRunId);
		// The ONLY thing a wait is for: this exact destination has an automatic
		// reconnect already running and the binding itself (this destination, pin,
		// connection, and owner run) is what is missing. A destination that is
		// bound and connected is never held for any reason — not for its owner's
		// opt-in turning On, not for a policy publication, not for anything else.
		if (refusal === "target-unavailable" && waitMs > 0
			&& (borrowed === null || !this.#reviewSettingsBindingHolds(borrowed, normalized.hostRunId))) {
			// The one attempt worth waiting for is captured here and nowhere later.
			const watch = this.#destinations.watchReconnect(request.hostId);
			if (watch !== null) {
				const outcome = await this.#awaitReviewSettingsReconnect(
					watch, normalized.hostRunId, waitMs, callerHolds, aborted, signal,
				);
				if (typeof outcome === "string") return { kind: "not-sent", reason: outcome };
				borrowed = outcome;
				refusal = null;
			}
		}
		if (refusal !== null) return { kind: "not-sent", reason: refusal };
		if (borrowed === null) return { kind: "not-sent", reason: "target-unavailable" };
		const lease = borrowed;
		const boundReason = (): PeerReviewSettingsNotSentReason | null =>
			this.#reviewSettingsSendReason(lease, normalized.hostRunId);
		refusal = boundReason();
		if (refusal !== null) return { kind: "not-sent", reason: refusal };
		const viewer = lease.viewer;
		if (viewer === null) return { kind: "not-sent", reason: "target-unavailable" };
		let reviewSettings: RosterBridgeReviewSettingsViewer | undefined;
		try {
			reviewSettings = viewer.reviewSettings;
		} catch {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		if (reviewSettings === undefined || reviewSettings.supported !== true) {
			return { kind: "not-sent", reason: "capability-unsupported" };
		}
		// Admission: the caller's proof, then every borrowed fact re-proved AFTER it
		// returns, because it is arbitrary code that may reenter this coordinator.
		if (!callerHolds()) return { kind: "not-sent", reason: "target-unavailable" };
		if (aborted()) return { kind: "not-sent", reason: "not-ready" };
		refusal = boundReason();
		if (refusal !== null) return { kind: "not-sent", reason: refusal };
		const sendOptions = Object.freeze({
			// The last-instant half of the same fence, evaluated synchronously by the
			// raw viewer immediately before its queued write calls `channel.send`.
			stillCurrent: (): boolean => {
				if (!callerHolds()) return false;
				if (aborted()) return false;
				return boundReason() === null;
			},
		});
		let result: PeerReviewSettingsResult<Outcome>;
		try {
			result = (normalized.kind === "save"
				? await reviewSettings.save(
					Object.freeze({ hostRunId: normalized.hostRunId, payload: normalized.payload }),
					sendOptions,
				)
				: await reviewSettings.load(
					Object.freeze({ hostRunId: normalized.hostRunId }),
					sendOptions,
				)) as PeerReviewSettingsResult<Outcome>;
		} catch {
			// The raw lane never throws. Anything that escapes it establishes nothing
			// about whether bytes were written, and a save is never sent a second time.
			return { kind: "unknown" };
		}
		// The raw API's own positive not-sent stays true regardless of later changes.
		if (result.kind === "not-sent") return result;
		if (result.kind !== "owner-result") return { kind: "unknown" };
		// A load is a description for the exact destination and run it was asked of:
		// one that is no longer the same live destination, pin, channel, or run is not
		// this request's answer, and its payload is never handed over for another one.
		// A load is a description for the exact destination, pin, channel, and run it
		// was asked of: one that is no longer the same live binding is not this
		// request's answer, and its payload is never handed over for another one.
		// The owner's opt-in is NOT part of this late check: a definite answer,
		// including a definite `refused/policy`, from the still-current binding is
		// preserved even when a newer Off description arrived first, because that
		// description never retroactively changes what this binding answered.
		if (normalized.kind === "load"
			&& !this.#reviewSettingsBindingHolds(lease, normalized.hostRunId)) {
			return { kind: "unknown" };
		}
		return result;
	}

	/**
	 * Whether the BINDING half of the Review-settings fence still holds: the lease on
	 * this exact connection, and a CURRENT complete observation naming the exact owner
	 * run the caller asked for.
	 *
	 * It deliberately says nothing about the negotiated lane or the owner's described
	 * opt-in, because an answer this binding already produced is not invalidated by a
	 * description that arrived afterwards. That is what lets a definite
	 * `refused/policy` survive an Off description that raced ahead of it, while a
	 * payload belonging to a dead binding, pin, or run is still discarded.
	 */
	#reviewSettingsBindingHolds(lease: DestinationLease, hostRunId: string): boolean {
		if (!lease.holds()) return false;
		// This side still holds a CURRENT complete observation naming the EXACT owner
		// run the caller asked for. A stale or replaced observation is never retargeted
		// to a newer run, and an empty roster is a valid target.
		const roster = lease.observation();
		const observed = roster.hostRunId;
		return roster.state === "current" && roster.rows !== null
			&& typeof observed === "string" && observed.length > 0 && observed === hostRunId;
	}

	/**
	 * Why one captured Review-settings request could NOT be written right now, or
	 * `null` when the binding above is current, the lane is real in both directions,
	 * and the owner's own last description makes this destination eligible. It is a
	 * pure read of current state, so it is repeated before an optional wait, at
	 * admission, and inside the raw write boundary. A late answer is judged by
	 * `#reviewSettingsBindingHolds` alone, never by this method. A null lease is a
	 * destination with no open connection.
	 */
	#reviewSettingsSendReason(
		lease: DestinationLease | null,
		hostRunId: string,
	): PeerReviewSettingsNotSentReason | null {
		if (this.#closed || this.#tearingDown) return "not-ready";
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null || !lease.addressed() || !lease.connected()) return "target-unavailable";
		let reviewSettings: RosterBridgeReviewSettingsViewer | undefined;
		try {
			reviewSettings = viewer.reviewSettings;
		} catch {
			return "target-unavailable";
		}
		// This side never offered the lane, or that owner never acknowledged it: no
		// frame exists to send at all.
		if (reviewSettings === undefined || reviewSettings.supported !== true) return "capability-unsupported";
		if (!this.#reviewSettingsBindingHolds(lease, hostRunId)) return "target-unavailable";
		// The owner's last description for that exact run must be a positive On. It is
		// a description, never authority: the owner re-reads its own live opt-in for
		// both operations regardless.
		const facts = this.#reviewSettingsHostFacts(lease.view());
		if (facts.supported !== true || facts.enabled !== true) return "target-unavailable";
		return null;
	}

	/**
	 * Wait at most `waitMs` for the ONE automatic attempt that `watch` names to restore
	 * this exact endpoint, pin, and owner run. It resolves with the lease on the
	 * connection that attempt opened the moment that lease can carry the request, and
	 * with an honest `not-sent` reason otherwise: the coordinator closed (`not-ready`),
	 * the caller aborted (`not-ready`), the caller's own proof stopped holding, an
	 * explicit mutation took over (Disconnect, Remove, re-address, or an explicit
	 * Connect), the endpoint or pin changed, the observed run differs, that attempt
	 * failed or its channel was lost, the lane or the owner's description came back
	 * definitively unusable, or the interval elapsed (`target-unavailable`).
	 *
	 * The caller's send fence uses that same lease, so a LATER attempt of the same
	 * destination can never adopt this request: if the waited-for attempt is lost before
	 * its policy description arrives, the request ends `not-sent` rather than riding the
	 * next schedule. It never connects, pairs, retries, re-dials, polls on a timer, or
	 * replays anything: it watches this coordinator's own publications and one bounded
	 * timer.
	 */
	#awaitReviewSettingsReconnect(
		watch: ReconnectWatch,
		hostRunId: string,
		waitMs: number,
		callerHolds: () => boolean,
		aborted: () => boolean,
		signal: AbortSignal | undefined,
	): Promise<DestinationLease | PeerReviewSettingsNotSentReason> {
		const runDiffers = (): boolean => {
			const observed = watch.observation().hostRunId;
			return observed !== null && observed !== hostRunId;
		};
		if (runDiffers()) return Promise.resolve("target-unavailable");
		return new Promise<DestinationLease | PeerReviewSettingsNotSentReason>((resolve) => {
			let settled = false;
			let checking = false;
			const finish = (outcome: DestinationLease | PeerReviewSettingsNotSentReason): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.#reviewSettingsWaits.delete(nudge);
				if (signal !== undefined) {
					try {
						signal.removeEventListener("abort", onAbort);
					} catch {
						// The listener is already gone; nothing else is owed.
					}
				}
				resolve(outcome);
			};
			const check = (): void => {
				if (this.#closed || this.#tearingDown) return finish("not-ready");
				if (aborted()) return finish("not-ready");
				if (!callerHolds()) return finish("target-unavailable");
				// The waited-for attempt, and nothing that replaced it.
				if (watch.status() === "over" || runDiffers()) return finish("target-unavailable");
				const lease = watch.lease();
				if (lease === null) return;
				const reason = this.#reviewSettingsSendReason(lease, hostRunId);
				if (reason === null) return finish(lease);
				// A restored attempt that is DEFINITELY unable to answer — no lane, or an
				// owner that already described itself Off — is an honest end, not
				// something to sit open for. A still-undescribed restored attempt is one
				// publication short inside the very attempt being waited for.
				if (this.#reviewSettingsBindingHolds(lease, hostRunId)
					&& (reason === "capability-unsupported"
						|| this.#reviewSettingsHostFacts(lease.view()).enabled === false)) {
					return finish(reason);
				}
			};
			const nudge = (): void => {
				// `callerHolds` is arbitrary caller code that can re-enter this
				// coordinator and publish a snapshot from inside this same check.
				if (settled || checking) return;
				checking = true;
				try {
					check();
				} finally {
					checking = false;
				}
			};
			const onAbort = (): void => {
				finish("not-ready");
			};
			const timer = ownedTimer(() => finish("target-unavailable"), waitMs);
			this.#reviewSettingsWaits.add(nudge);
			if (signal !== undefined) {
				try {
					signal.addEventListener("abort", onAbort, { once: true });
				} catch {
					// An unobservable signal still aborts at the next publication or deadline.
				}
			}
			nudge();
		});
	}

	/**
	 * Release every in-flight bounded Review-settings wait. Shutdown has no lifecycle
	 * left to wait for, so each waiter settles with its own honest reason instead of
	 * holding the caller to its deadline.
	 */
	#nudgeReviewSettingsWaits(): void {
		if (this.#reviewSettingsWaits.size === 0) return;
		for (const waiter of [...this.#reviewSettingsWaits]) {
			try {
				waiter();
			} catch {
				// A waiter's own failure never gates publication or shutdown.
			}
		}
	}

	#logAcceptedConnection(channel: PeerByteChannel): void {
		const ids = { peerId: channel.peerKey.keyId, ownerId: this.#currentIdentity()?.key.keyId };
		const openedAt = performance.now();
		logApplicationEvent({ event: "network.connection", outcome: "accepted", current: "connected", ...ids });
		const ended = (reason: NetworkEventReason): void => logApplicationEvent({
			event: "network.connection", level: reason === "closed" || reason === "peer-closed" ? "info" : "warn",
			outcome: "disconnected", previous: "connected", current: "disconnected", reason, ...ids,
			durationMs: performance.now() - openedAt,
		});
		void channel.closed.then((info) => ended(channelCloseReason(info)), () => ended("other"));
	}

	// --------------------------------------------------------------- commands

	async #commandListener(command: Record<string, unknown>): Promise<void> {
		const enabled = command.enabled;
		const hostText = command.host;
		const portText = command.port;
		if (typeof enabled !== "boolean" || typeof hostText !== "string" || typeof portText !== "string") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		const preferences = this.#preferences;
		if (preferences === null) {
			this.#transientNotice = NOTICE.preferencesUnavailable;
			this.#emit();
			return;
		}
		// Every listener command owns exactly one intent, and taking it invalidates
		// any earlier Enable that is still waiting on identity or teardown.
		const intent = this.#receiving.claimIntent();
		const host = hostText.trim();
		const port = parsePeerPortText(portText, true);

		if (!enabled) {
			// Restrictive action: stop now, then save the DESIRED intent. The
			// teardown outcome is tracked and displayed separately (an unconfirmed
			// stop keeps an error state), so a saved "off" never claims a settled
			// release of the port.
			await this.#receiving.stop();
			if (!this.#receiving.isCurrent(intent)) return;
			// Apply the hosting change to the LATEST document: teardown may have
			// overlapped a destination, suppression, history, or bell change that
			// must survive instead of being overwritten by this captured copy.
			const latest = this.#preferences;
			if (latest !== null) {
				const hosting = {
					enabled: false,
					bindHost: isValidPeerEndpointHost(host) ? host : latest.hosting.bindHost,
					bindPort: port !== null && port > 0 ? port : latest.hosting.bindPort,
				};
				this.#savePreferences({ ...latest, hosting }, { applyOnFailure: true });
			}
			this.#emit();
			return;
		}

		if (!isValidPeerEndpointHost(host) || port === null) {
			this.#transientNotice = NOTICE.invalidBind;
			this.#emit();
			return;
		}
		const hosting = { enabled: true, bindHost: host, bindPort: port };
		// The intent is saved before anything listens; a save failure reports and
		// starts nothing rather than leaving an unsaved background listener.
		if (!this.#savePreferences({ ...preferences, hosting }, { applyOnFailure: false })) return;
		const identity = await this.#ensureIdentity();
		if (!this.#receiving.isCurrent(intent)) return;
		if (identity === null) {
			this.#receiving.fail(intent, "identity-unavailable");
			return;
		}
		await this.#receiving.start(host, port, intent);
	}

	#commandAutoReconnect(command: Record<string, unknown>): void {
		const enabled = command.enabled;
		if (typeof enabled !== "boolean") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		const preferences = this.#preferences;
		if (preferences === null) {
			this.#transientNotice = NOTICE.preferencesUnavailable;
			this.#emit();
			return;
		}
		this.#savePreferences({ ...preferences, autoReconnect: enabled }, { applyOnFailure: true });
		this.#destinations.setAuto(enabled);
		this.#emit();
	}

	#commandBell(command: Record<string, unknown>): void {
		const enabled = command.enabled;
		if (typeof enabled !== "boolean") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		const preferences = this.#preferences;
		if (preferences === null) {
			this.#transientNotice = NOTICE.preferencesUnavailable;
			this.#emit();
			return;
		}
		// A display preference never requires an identity or the key directory.
		this.#savePreferences({ ...preferences, bellEnabled: enabled });
		this.#emit();
	}

	/**
	 * Viewer-side remote native input/copy for THIS host's displayed remote pane.
	 * Saved like every other display preference (write before publish, no identity,
	 * key, listener, or socket); it never disconnects, revokes, reconnects, changes
	 * Hosting/Auto, re-negotiates the content lane, or touches owner framing. The
	 * effective change is recorded synchronously by the one preferences apply path.
	 */
	#commandViewerNativeInput(command: Record<string, unknown>): void {
		const enabled = command.enabled;
		if (typeof enabled !== "boolean") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		const preferences = this.#preferences;
		if (preferences === null) {
			this.#transientNotice = NOTICE.preferencesUnavailable;
			this.#emit();
			return;
		}
		this.#savePreferences({ ...preferences, viewerNativeInputEnabled: enabled });
		this.#emit();
	}

	/**
	 * Owner-side policy for exposing remote saved-history deletion to paired
	 * viewers. Saved like every other preference; it changes no listener, grant,
	 * connection, local Saved deletion, or viewer input, and it exposes nothing by
	 * itself — it is the live fact the owner Saved exchange reads, and an actual
	 * change is described to existing bindings by the one preferences apply path.
	 */
	#commandRemoteHistoryDelete(command: Record<string, unknown>): void {
		const enabled = command.enabled;
		if (typeof enabled !== "boolean") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		const preferences = this.#preferences;
		if (preferences === null) {
			this.#transientNotice = NOTICE.preferencesUnavailable;
			this.#emit();
			return;
		}
		this.#savePreferences({ ...preferences, remoteHistoryDeleteEnabled: enabled });
		this.#emit();
	}

	/**
	 * Owner-side opt-in for remote configuration of this host's persisted Review
	 * settings. It is saved like every other preference and changes no identity,
	 * grant, listener, connection, host permission, Review configuration, or other
	 * setting; it only records the live fact the later destination boundary reads.
	 */
	#commandRemoteReviewSettings(command: Record<string, unknown>): void {
		const enabled = command.enabled;
		if (typeof enabled !== "boolean") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		const preferences = this.#preferences;
		if (preferences === null || !this.#networkPolicyAuthorityAvailable()) {
			this.#transientNotice = NOTICE.preferencesUnavailable;
			this.#emit();
			return;
		}
		this.#savePreferences({ ...preferences, remoteReviewSettingsEnabled: enabled }, { policyField: "remoteReviewSettingsEnabled" });
		this.#emit();
	}

	#commandAdd(command: Record<string, unknown>): void {
		const labelText = command.label;
		const hostText = command.host;
		const portText = command.port;
		if (typeof labelText !== "string" || typeof hostText !== "string" || typeof portText !== "string") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		const preferences = this.#preferences;
		if (preferences === null) {
			this.#transientNotice = NOTICE.preferencesUnavailable;
			this.#emit();
			return;
		}
		const label = labelText.trim();
		const host = hostText.trim();
		const port = parsePeerPortText(portText, false);
		if (!isValidPeerLabel(label) || !isValidPeerEndpointHost(host) || port === null) {
			this.#transientNotice = NOTICE.invalidDestination;
			this.#emit();
			return;
		}
		if (preferences.destinations.length >= MAX_PEER_DESTINATIONS) {
			this.#transientNotice = NOTICE.tooManyDestinations;
			this.#emit();
			return;
		}
		const destination: PeerDestination = {
			id: randomUUID(),
			label,
			host,
			port,
			previouslyConnected: false,
			reconnectSuppressed: false,
		};
		// Saving a destination is configuration only: no identity, key, or socket.
		if (!this.#savePreferences({
			...preferences,
			destinations: [...preferences.destinations, destination],
		})) {
			return;
		}
		this.#destinations.adopt(destination.id);
		this.#emit();
	}

	/**
	 * Change one saved destination's address and reconnect it explicitly — the one
	 * deliberate gesture its edit form's Save action drew. Only the address moves:
	 * the destination keeps its id, label, port, connection history, saved
	 * suppression flag, and remembered server key, so no trust record is written,
	 * cleared, or re-paired here.
	 *
	 * The drawn form names the exact endpoint it replaces. A destination that was
	 * removed, re-added, or re-addressed in the meantime is a stale target and is
	 * refused: nothing is written, retired, or dialed. A refused save changes
	 * nothing at all — no apply, no retirement, no reconnect.
	 *
	 * A saved change retires the old endpoint's live resources (in-flight attempt,
	 * owned retry timer, channel, viewer, content selection, and in-flight
	 * consents) through the same tracked retirement Disconnect and Remove use, so
	 * a late completion of the old attempt can never republish itself against the
	 * new address. B is then reached by the ordinary explicit Connect path, which
	 * alone may clear a saved suppression and alone may prompt for a key: a server
	 * identity that changed with the address still refuses with the existing
	 * terminal key-changed report and prompts for nothing new.
	 */
	async #commandEditHost(command: Record<string, unknown>): Promise<void> {
		const hostId = command.hostId;
		const hostText = command.host;
		const expectedHost = command.expectedHost;
		const expectedPort = command.expectedPort;
		if (typeof hostId !== "string" || typeof hostText !== "string"
			|| typeof expectedHost !== "string" || typeof expectedPort !== "number") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		const host = hostText.trim();
		if (!isValidPeerEndpointHost(host)) {
			this.#transientNotice = NOTICE.invalidAddress;
			this.#emit();
			return;
		}
		const destination = this.#destination(hostId);
		if (destination === undefined) {
			this.#transientNotice = NOTICE.unknownDestination;
			this.#emit();
			return;
		}
		if (destination.host !== expectedHost || destination.port !== expectedPort) {
			this.#transientNotice = NOTICE.staleDestination;
			this.#emit();
			return;
		}
		if (destination.host === host) {
			// Nothing is persisted and no old endpoint exists to retire, exactly as
			// on Android; the deliberate gesture is still an explicit Connect.
			await this.#commandConnect({ hostId });
			return;
		}
		const preferences = this.#preferences;
		if (preferences === null) {
			this.#transientNotice = NOTICE.preferencesUnavailable;
			this.#emit();
			return;
		}
		const next: PeerPreferences = {
			...preferences,
			destinations: preferences.destinations.map((entry) => (
				entry.id === hostId ? { ...entry, host } : entry
			)),
		};
		// Write-before-publish with no apply-on-failure: a refused save leaves both
		// the document and this session's view of it naming A, and reconnects nothing.
		if (!this.#savePreferences(next)) return;
		this.#destinations.retire(hostId);
		await this.#commandConnect({ hostId });
	}

	async #commandConnect(command: Record<string, unknown>): Promise<void> {
		const hostId = command.hostId;
		if (typeof hostId !== "string") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		if (this.#destination(hostId) === undefined) {
			this.#transientNotice = NOTICE.unknownDestination;
			this.#emit();
			return;
		}
		await this.#destinations.connect(hostId);
	}

	#commandDisconnect(command: Record<string, unknown>): void {
		const hostId = command.hostId;
		if (typeof hostId !== "string") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		if (this.#destination(hostId) === undefined) {
			this.#transientNotice = NOTICE.unknownDestination;
			this.#emit();
			return;
		}
		this.#destinations.disconnect(hostId);
	}

	#commandRemove(command: Record<string, unknown>): void {
		const hostId = command.hostId;
		if (typeof hostId !== "string") {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		if (this.#destination(hostId) === undefined) {
			this.#transientNotice = NOTICE.unknownDestination;
			this.#emit();
			return;
		}
		this.#destinations.retire(hostId);
		// The unavailable selection is preserved under its old destination id. Re-adding
		// this endpoint creates a different id and must never retarget that selection.
		if (!this.#destinations.hasRoute(hostId)) this.#contentStream.connectionLost(hostId, true);
		// Forgetting this side's remembered server key is local only. It never
		// revokes the other host's receiving grant and never stops its sessions.
		const store = this.#trustStore;
		if (store !== null) {
			try {
				store.rememberedFor(hostId).clear();
			} catch (error) {
				this.#transientNotice = NOTICE.pinNotCleared;
				// The original refusal keeps its sanitized reason and fixed object.
				this.#noteStorageRefusal("trust", error, true);
			}
		}
		const preferences = this.#preferences;
		if (preferences !== null) {
			const next: PeerPreferences = {
				...preferences,
				destinations: preferences.destinations.filter((entry) => entry.id !== hostId),
			};
			if (this.#savePreferences(next)) {
				this.#destinations.forget(hostId);
			} else {
				this.#transientNotice = NOTICE.removeUnsaved;
			}
		}
		this.#emit();
	}

	#commandRevoke(command: Record<string, unknown>): void {
		const peerId = command.peerId;
		if (typeof peerId !== "string" || peerId.length === 0) {
			this.#transientNotice = NOTICE.invalidRequest;
			this.#emit();
			return;
		}
		const outcome = this.#receiving.revoke(peerId);
		if (outcome === "unavailable") this.#transientNotice = NOTICE.trustUnavailable;
		else if (outcome === "unknown") this.#transientNotice = NOTICE.unknownPeer;
		this.#emit();
	}

	// --------------------------------------------------------------- snapshots

	/**
	 * The ONE place the in-memory preferences change. Every caller keeps its own
	 * existing write-before-publish and apply-on-failure semantics; this only
	 * records an actual change of the effective viewer preference synchronously.
	 */
	#applyPreferences(next: PeerPreferences | null): void {
		this.#preferences = next;
		this.#configureRoutes();
		this.#contentStream.noteInputPolicy();
		this.#noteRemoteHistoryPolicy();
		this.#noteRemoteReviewSettingsPolicy();
	}

	/**
	 * Record an actual effective change of the OWNER's remote-history delete
	 * exposure — On -> Off, Off -> On, protected settings becoming unavailable, or
	 * close — and push it to the existing owner bindings as a description through
	 * the bridge's own notification. This is never a roster refresh, resubscribe, or
	 * rebind, and it never cancels or rewrites a delete the owner already
	 * completed: the bridge re-reads the live policy itself at every decision. An
	 * unchanged value notifies nothing, so an unrelated settings save never
	 * disturbs an in-flight delete proof.
	 */
	#noteRemoteHistoryPolicy(): void {
		const exposed = this.readRemoteHistoryDeleteEnabled();
		if (exposed === this.#remoteHistoryDeleteEffective) return;
		this.#remoteHistoryDeleteEffective = exposed;
		const bridge = this.#bridge;
		if (bridge === null) return;
		try {
			bridge.notifySavedPolicy?.();
		} catch {
			// Description only: every delete is still re-checked against the live policy.
		}
	}

	/**
	 * Record an actual effective change of the OWNER's remote Review-settings opt-in —
	 * On -> Off, Off -> On, the protected settings or their authority becoming
	 * unavailable, or close — and push it to the existing owner bindings as a
	 * description through the bridge's own notification, so an already-connected viewer
	 * sees the change without any reconnection. This is never a roster refresh,
	 * resubscription, or rebind, it never emits a snapshot of its own, and it never
	 * cancels or rewrites a load or save the owner already completed: the bridge
	 * re-reads the live opt-in itself at every admission, reply, and payload frame. An
	 * unchanged value notifies nothing, so an unrelated settings save never disturbs an
	 * in-flight exchange.
	 */
	#noteRemoteReviewSettingsPolicy(): void {
		const enabled = this.readRemoteReviewSettingsEnabled();
		if (enabled === this.#remoteReviewSettingsEffective) return;
		this.#remoteReviewSettingsEffective = enabled;
		const bridge = this.#bridge;
		if (bridge === null) return;
		try {
			bridge.notifyReviewSettingsPolicy?.();
		} catch {
			// Description only: every load and save is still re-checked against the live
			// opt-in, which this publication never replaces or caches.
		}
	}

	/** Effective viewer-side remote input/copy preference right now (fail closed). */
	#viewerInputEnabledNow(): boolean {
		if (this.#closed || this.#tearingDown || this.#preferencesHandleUnusable) return false;
		if (this.#storageRestart !== null) return false;
		const preferences = this.#preferences;
		return preferences !== null && preferences.viewerNativeInputEnabled === true;
	}

	#savePreferences(
		next: PeerPreferences,
		options: { applyOnFailure?: boolean; policyField?: "remoteReviewSettingsEnabled" | "bidirectionalSyncEnabled" | "relayHostsEnabled" | "allowHostRelay" | "interSessionCommunicationEnabled" } = {},
	): boolean {
		const store = this.#preferencesStore;
		if (store === null) {
			this.#transientNotice = this.#transientNotice ?? NOTICE.preferencesUnavailable;
			return false;
		}
		let value: PeerPreferences;
		try {
			value = validatePeerPreferences(next);
		} catch {
			this.#transientNotice = NOTICE.preferencesUnsaved;
			this.#emit();
			return false;
		}
		try {
			// This independent toggle must not commit unrelated session-only changes.
			// Keep those changes in memory, but take the other saved fields from disk's model.
			const persisted = options.policyField !== undefined
				? { ...(store.read() ?? DEFAULT_PEER_PREFERENCES), [options.policyField]: value[options.policyField] }
				: value;
			store.write(persisted);
			this.#applyPreferences(value);
			return true;
		} catch (error) {
			this.#noteStorageRefusal("settings", error, true);
			// A failure at or after the store's commit point poisons its handle: the
			// protected settings are then unavailable for this lifecycle, and both the
			// viewer native I/O and owner delete policies fail closed (recorded BEFORE
			// any apply, so the change-only notifications see the closed value). A pre-commit
			// failure leaves the handle usable and changes nothing here.
			if (!this.#preferencesHandleUsable(store)) {
				this.#preferencesHandleUnusable = true;
				this.#configureRoutes();
			}
			if (options.applyOnFailure === true) {
				// A restrictive or history change takes effect for this session even
				// when it could not be saved; the notice keeps that unsaved.
				this.#applyPreferences(value);
			}
			// Change-only: a usable handle with an unchanged policy notifies nothing.
			this.#contentStream.noteInputPolicy();
			this.#noteRemoteHistoryPolicy();
			this.#noteRemoteReviewSettingsPolicy();
			this.#transientNotice = NOTICE.preferencesUnsaved;
			this.#emit();
			return false;
		}
	}

	/**
	 * Whether the protected preferences handle can still be used. The store's own
	 * `read()` is a pure in-memory check that throws once the handle was poisoned
	 * (a publication failure at or after its commit point) or closed; it performs
	 * no filesystem access.
	 */
	#preferencesHandleUsable(store: PeerPreferencesStore): boolean {
		try {
			store.read();
			return true;
		} catch {
			return false;
		}
	}
	// ------------------------------------------------- storage refusal/repair

	/**
	 * Record one protected-store refusal with the sanitized diagnostic its
	 * ORIGINAL error carried (Refs #494). The error itself is never displayed or
	 * kept; only the closed reason/object is. `assessNow` runs the one read-only
	 * eligibility assessment immediately for a refusal after startup.
	 */
	#noteStorageRefusal(store: PeerUiStorageProblem["store"], error: unknown, assessNow: boolean): void {
		const diagnostic = peerStorageDiagnostic(error);
		// A refusal without a sanitized storage diagnostic during an ordinary
		// command (for example an invalid argument) is not a storage problem.
		if (diagnostic === null && assessNow) return;
		const reason = diagnostic?.reason ?? null;
		const object = diagnostic?.object ?? null;
		if (!this.#storageProblems.some((problem) => problem.store === store
			&& problem.reason === reason && problem.object === object)) {
			this.#storageProblems.push(Object.freeze({ store, reason, object }));
		}
		if (assessNow) this.#assessStorageIfApplicable();
		this.#configureRoutes();
		// A recorded refusal can be what takes the remote Review-settings opt-in's
		// authority away (its `session-host` parent or its own settings store), even
		// when no permission repair applies. Record that actual transition for the
		// existing owner bindings; change-only, so an unrelated refusal is silent.
		this.#noteRemoteReviewSettingsPolicy();
	}

	/**
	 * Run the read-only assessment only when a recorded refusal is a permission
	 * problem the explicit repair could address (broad mode/DACL bits or a
	 * supported granting extended ACL). Other reasons (malformed,
	 * missing-initialized, foreign owner, ...) are explained, never assessed or
	 * offered a repair. This never changes anything on disk.
	 */
	#assessStorageIfApplicable(): void {
		if (this.#storageRestart !== null) return;
		if (!this.#storageProblems.some((problem) => problem.reason === "unsafe-permissions"
			|| problem.reason === "extended-acl")) return;
		this.#assessStorage();
	}

	#assessStorage(): void {
		this.#storageGeneration += 1;
		try {
			const assessment = this.#storageAssess({ agentDir: this.#options.agentDir });
			this.#storageAssessment = assessment;
			// The read-only assessment can see an unsafe preferences target even when
			// the triggering refusal named another store (for example `peers` during
			// Revoke). Treat that evidence as loss of opt-in authority for this
			// lifecycle; trust-only and ordinary write failures remain independent.
			if (assessment.targets.some(({ target, status, reason }) => (
				target === "session-host" || target === "peer-preferences" || target === "preferences-document"
			) && (status === "repairable" || status === "refused" || reason === "missing-initialized"
				|| (status === "absent" && (this.#preferences?.remoteReviewSettingsEnabled === true
					|| this.#preferences?.bidirectionalSyncEnabled === true || this.#preferences?.relayHostsEnabled === true
					|| this.#preferences?.allowHostRelay === true || this.#preferences?.interSessionCommunicationEnabled === true))))) {
				this.#networkPolicyStorageRefused = true;
				this.#configureRoutes();
			}
			this.#storageAssessmentFailed = false;
		} catch {
			this.#storageAssessment = null;
			this.#storageAssessmentFailed = true;
		}
		// The assessment can be what loses the remote Review-settings opt-in's
		// authority (unsafe preferences protection), even when no settings write
		// failed. Record that actual transition for the existing bindings too.
		this.#noteRemoteReviewSettingsPolicy();
	}

	/**
	 * True only when no Network work owns state that a protection change could
	 * race: no listener (bound, starting, or retiring), no outgoing attempt,
	 * client, channel, or viewer, no content endpoint or retirement, and no
	 * unconfirmed teardown. Pending automatic retry TIMERS do not own state and
	 * may be cancelled; everything else refuses the repair instead.
	 */
	#networkQuiescent(): boolean {
		if (!this.#receiving.read().quiescent) return false;
		// A connection or inbound binding that is still closing owns state too.
		if (this.#pendingNetworkRetirements.size > 0) return false;
		if (this.#contentHostUnconfirmed || !this.#contentStream.read().quiescent) return false;
		return this.#destinations.read().quiescent;
	}

	/**
	 * Cancel owned waits that hold no connection: automatic retry timers and any
	 * remaining consent handles. No suppression intent is written, no session is
	 * stopped, and saved preferences are untouched.
	 */
	#cancelOwnedNetworkWaits(): void {
		this.#consents.releaseAll();
		this.#destinations.cancelWaits();
	}

	#storageRepairState(): PeerUiStorageRepair {
		const restart = this.#storageRestart;
		if (restart !== null) {
			return Object.freeze({
				state: "restart-required",
				outcome: restart.outcome,
				priorExposurePossible: restart.priorExposurePossible,
			});
		}
		if (this.#storageAssessmentFailed) return Object.freeze({ state: "unchecked" });
		const assessment = this.#storageAssessment;
		if (assessment === null) return Object.freeze({ state: "none" });
		if (!assessment.supported) return Object.freeze({ state: "unsupported" });
		const blocked = assessment.blocked;
		if (blocked !== null) {
			return Object.freeze({ state: "blocked", target: blocked.target, reason: blocked.reason });
		}
		if (!assessment.repairable) return Object.freeze({ state: "nothing-to-repair" });
		if (!this.#networkQuiescent()) return Object.freeze({ state: "busy" });
		return Object.freeze({
			state: "offered",
			generation: this.#storageGeneration,
			targets: Object.freeze(assessment.targets.map((target) => Object.freeze({
				target: target.target,
				status: target.status,
				reason: target.reason,
			}))),
		});
	}

	#storageSnapshot(): PeerUiStorage | null {
		if (this.#storageProblems.length === 0 && this.#storageRestart === null) return null;
		return Object.freeze({
			platform: process.platform === "win32" ? "windows" : "posix",
			problems: Object.freeze([...this.#storageProblems]),
			repair: this.#storageRepairState(),
		});
	}

	/**
	 * The one explicit, human-confirmed permission repair (Refs #494). Main calls
	 * it only after proving its own written confirmation frame; this method still
	 * re-proves everything that frame could not: the frozen assessment
	 * generation, a fresh read-only eligibility assessment equal to the one shown,
	 * and an inactive Network that owns no listener, connection, or uncertain
	 * teardown. It never hosts, connects, creates keys, reopens stores, restores
	 * saved intent, or retries, and a changed or possibly changed result latches
	 * Network unavailable until a deliberate restart.
	 */
	repairStorageProtection(generation: number): Promise<PeerUiStorageRepairAdmission> {
		if (this.#closed) return Promise.resolve("not-run");
		return this.#track(this.#repairStorage(generation));
	}

	async #repairStorage(generation: number): Promise<PeerUiStorageRepairAdmission> {
		if (this.#closed || this.#tearingDown || !this.#startSettled || this.#storageRepairing
			|| this.#storageRestart !== null) {
			if (!this.#closed && !this.#tearingDown) {
				this.#transientNotice = this.#storageRestart !== null
					? NOTICE.storageRestartRequired
					: NOTICE.storageRepairUnavailable;
				this.#emit();
			}
			return "not-run";
		}
		const shown = this.#storageRepairState();
		if (!Number.isSafeInteger(generation) || shown.state !== "offered" || shown.generation !== generation) {
			this.#transientNotice = shown.state === "busy" ? NOTICE.storageRepairBusy : NOTICE.storageRepairStale;
			this.#emit();
			return shown.state === "busy" ? "busy" : "stale";
		}
		if (!this.#networkQuiescent()) {
			this.#transientNotice = NOTICE.storageRepairBusy;
			this.#emit();
			return "busy";
		}
		// Owned waits that hold no connection are settled first, without writing
		// any suppression intent or stopping a local or remote session.
		this.#cancelOwnedNetworkWaits();
		// Eligibility is re-proved at the actual mutation: a fresh read-only
		// assessment must still describe exactly the targets the operator saw.
		this.#assessStorage();
		const fresh = this.#storageRepairState();
		if (fresh.state !== "offered" || JSON.stringify(fresh.targets) !== JSON.stringify(shown.targets)) {
			this.#transientNotice = fresh.state === "busy" ? NOTICE.storageRepairBusy : NOTICE.storageRepairStale;
			this.#emit();
			return fresh.state === "busy" ? "busy" : "stale";
		}
		this.#storageRepairing = true;
		let report: PeerStorageRepairReport | null = null;
		try {
			report = this.#storageRepair({ agentDir: this.#options.agentDir });
		} catch {
			report = null;
		} finally {
			this.#storageRepairing = false;
		}
		if (report === null || report.changed || report.restartRequired) {
			// A thrown backend call cannot prove that nothing changed: fail closed.
			this.#storageRestart = Object.freeze({
				outcome: report !== null && report.outcome === "repaired" ? "repaired" : "partial",
				priorExposurePossible: report === null ? true : report.priorExposurePossible,
			});
			this.#storageAssessment = null;
			this.#storageAssessmentFailed = false;
			this.#transientNotice = null;
			// Network is unavailable from here on: both live policies fail closed.
			this.#contentStream.noteInputPolicy();
			this.#noteRemoteHistoryPolicy();
			this.#noteRemoteReviewSettingsPolicy();
		} else {
			// Nothing was changed (refused or nothing to repair): show what is
			// true now, from one more read-only assessment.
			this.#assessStorage();
			this.#transientNotice = NOTICE.storageRepairUnchanged;
		}
		this.#emit();
		return "ran";
	}

	#status(): PeerUiSnapshot["status"] {
		if (!this.#started) return "loading";
		if (this.#storageRestart !== null) return "unavailable";
		if (!this.#preferencesLoaded || this.#preferencesStore === null) return "unavailable";
		const store = this.#trustStore;
		if (store === null) return "unavailable";
		try {
			store.identity;
		} catch {
			return "unavailable";
		}
		return "ready";
	}

	#persistentNotice(): string | null {
		// Before start the coordinator has not opened anything: it is loading, not
		// unavailable, so the inert constructor snapshot carries no error notice.
		if (!this.#started) return null;
		if (this.#storageRestart !== null) return NOTICE.storageRestartRequired;
		if (!this.#preferencesLoaded) return NOTICE.preferencesUnavailable;
		const store = this.#trustStore;
		if (store === null) return NOTICE.trustUnavailable;
		try {
			store.identity;
		} catch {
			return NOTICE.trustUnavailable;
		}
		return null;
	}

	#identityFingerprint(): string | null {
		const store = this.#trustStore;
		if (store === null) return null;
		try {
			return store.identity?.key.fingerprint ?? null;
		} catch {
			return null;
		}
	}

	#trustedPeers(): readonly PeerUiTrustedPeer[] | null {
		const store = this.#trustStore;
		if (store === null) return null;
		let trust: ReturnType<PeerStateStore["readTrustSnapshot"]>;
		try {
			trust = store.readTrustSnapshot();
		} catch {
			return null;
		}
		if (trust === null) return Object.freeze([]) as readonly PeerUiTrustedPeer[];
		const accepted = new Map(trust.acceptedPeers.map((record) => [record.key.keyId, record]));
		const granted = new Set(trust.grants.map((record) => record.peerKeyId));
		const ids = [...new Set([...accepted.keys(), ...granted])].sort();
		return Object.freeze(ids.map((keyId) => {
			const record = accepted.get(keyId);
			let fingerprint = record?.key.fingerprint ?? "";
			if (record === undefined) {
				try {
					// A grant without an accepted record is a valid partial fact; the
					// fingerprint is derived from the public key id for display only.
					fingerprint = peerKeyFromSpki(Buffer.from(keyId, "base64")).fingerprint;
				} catch {
					fingerprint = "";
				}
			}
			return Object.freeze({
				id: peerHandleFor(keyId),
				label: record?.label ?? UNKNOWN_PEER_LABEL,
				fingerprint,
				hasInboundGrant: granted.has(keyId),
			});
		}));
	}

	#hostSnapshot(destination: PeerDestination, view: DestinationView): PeerUiHost {
		const { roster } = view;
		const message = view.message
			?? (destination.previouslyConnected && view.key === null ? SAVED_KEY_MISSING : null);
		const hostObservation = this.#hostObservationFacts(view);
		return Object.freeze({
			id: destination.id,
			label: destination.label,
			host: destination.host,
			port: destination.port,
			state: view.state,
			fingerprint: view.key?.fingerprint ?? null,
			message,
			reconnectSuppressed: view.reconnectSuppressed,
			previouslyConnected: destination.previouslyConnected,
			roster: Object.freeze({
				state: roster.state,
				rows: copyRoster(roster.rows),
				hostRunId: roster.hostRunId,
				...(roster.backendReported === undefined ? {} : { backendReported: roster.backendReported }),
			}),
			// Only with the explicit requester opt-in; otherwise the DTO is exactly the
			// legacy one and the Saved picker never offers this destination.
			...(this.#savedViewer ? { saved: this.#savedHostFacts(view) } : {}),
			// Descriptive Review-settings facts, read live from the ONE current metadata
			// viewer and this destination's current complete observation: whether that owner
			// acknowledged the exchange on this channel, and the opt-in it last described for
			// the exact run this side observes (`null` when it described nothing). Never
			// authority: the owner re-reads its live opt-in and re-proves the run itself.
			reviewSettings: this.#reviewSettingsHostFacts(view),
			// Read live from the ONE current metadata viewer: no stored mirror, cached
			// capability list, or per-destination rename state exists here.
			renameSupported: this.#renameHostSupport(view),
			// The owner's negotiated blank Pi create, read live from the same viewer.
			createSupported: this.#createHostSupport(view),
			// Descriptive destination workspace-creation support (#493), read live from
			// the same viewer: the owner negotiated it beside a creation lane. Never
			// authority; every request is re-proved and the owner decides.
			createWorkspaceSupported: this.#createWorkspaceHostSupport(view),
			// Descriptive Git clone destination support (#857), read live from the same
			// viewer; never authority, and absent support means no clone is ever sent.
			cloneWorkspaceSupported: this.#cloneWorkspaceHostSupport(view),
			// Descriptive native-lane facts, also read live from the current viewer and
			// this destination's current complete observation. Always present on this
			// coordinator's own DTO (an absent field would be an older coordinator), and
			// never authority: the owner re-proves the exact advertised descriptor itself.
			nativeCli: this.#nativeHostFacts(view),
			// Owner-reported machine facts are available independently of native
			// create support. Null means negotiated but missing; omit for legacy peers.
			...(view.viewer?.supportsHostObservation === true ? { hostObservation } : {}),
			...(view.refreshing && view.state === "connected" && roster.state !== "current"
				? { discoveryRefreshing: true as const } : {}),
			// Descriptive support for exact Codex rename, read live
			// from the same viewer. Like every other fact here it states what the owner
			// acknowledged and nothing more: the owner must prove the exact selection.
			nativeNameSupported: this.#nativeNameHostSupport(view),
		});
	}

	/**
	 * Shared guard for the descriptive facts below; never authority. The viewer of a
	 * destination that is connected with its channel and client, while this
	 * coordinator is open.
	 */
	#liveViewer(view: DestinationView | null): RosterBridgeViewer | null {
		return view === null || this.#closed || this.#tearingDown || !view.connected ? null : view.viewer;
	}

	/**
	 * True only while the live viewer reports exactly `true`. The capability is read
	 * live on every call, and a read that throws counts as unsupported.
	 */
	#liveViewerSupports(
		view: DestinationView | null,
		capability: "supportsNativeName" | "supportsCreate" | "supportsCreateWorkspace" | "supportsCloneWorkspace" | "supportsRename",
	): boolean {
		const viewer = this.#liveViewer(view);
		if (viewer === null) return false;
		try {
			return viewer[capability] === true;
		} catch {
			return false;
		}
	}

	/**
	 * Descriptive Codex rename capability for one destination; never authority.
	 * True only while connected over a live metadata viewer whose owner acknowledged the separate
	 * capability, with a live channel and borrowed client. It deliberately does NOT
	 * require a current roster row or backend: capability description and per-request
	 * fencing are separate facts, and a destination that cannot currently be named is
	 * still honestly described.
	 */
	#nativeNameHostSupport(view: DestinationView | null): boolean {
		return this.#liveViewerSupports(view, "supportsNativeName");
	}

	/**
	 * Descriptive blank Pi create capability for one destination; never authority.
	 * True only while this destination is connected over a live metadata viewer whose
	 * owner acknowledged the optional create capability, with a live channel and
	 * borrowed client. Like rename it does NOT require a current roster run: the New
	 * form separately requires the exact observed run, and the owner re-proves it.
	 */
	#createHostSupport(view: DestinationView | null): boolean {
		return this.#liveViewerSupports(view, "supportsCreate");
	}

	/**
	 * Descriptive destination workspace-creation capability for one destination;
	 * never authority. True only while this destination is connected over a live
	 * metadata viewer whose owner acknowledged `roster-create-workspace-v1` beside at
	 * least one creation lane, with a live channel and borrowed client. It applies to
	 * every creation lane that owner acknowledged on the channel.
	 */
	#createWorkspaceHostSupport(view: DestinationView | null): boolean {
		return this.#liveViewerSupports(view, "supportsCreateWorkspace");
	}

	/**
	 * Descriptive Git clone destination capability for one destination; never
	 * authority. True only beside workspace-creation support, while the same live
	 * viewer reports that its owner acknowledged `roster-clone-workspace-v1`.
	 */
	#cloneWorkspaceHostSupport(view: DestinationView | null): boolean {
		return this.#createWorkspaceHostSupport(view) && this.#liveViewerSupports(view, "supportsCloneWorkspace");
	}

	/**
	 * Creation intent is never dropped: `true` needs negotiated workspace creation
	 * and a clone additionally needs negotiated clone support, or nothing is sent.
	 */
	#creationHostSupport(view: DestinationView, creation: WorkspaceCreation | undefined): boolean {
		return !creation
			|| (creation === true ? this.#createWorkspaceHostSupport(view) : this.#cloneWorkspaceHostSupport(view));
	}

	/**
	 * Descriptive rename capability for one destination; never authority and never a
	 * name. True only while this destination is connected over a live metadata viewer
	 * whose owner acknowledged the optional rename capability, with a live channel and
	 * borrowed client. It deliberately does NOT require a current roster row or native
	 * tuple: capability description and per-request fencing are separate facts, and a
	 * destination that cannot currently be renamed is still honestly described.
	 */
	#renameHostSupport(view: DestinationView | null): boolean {
		return this.#liveViewerSupports(view, "supportsRename");
	}

	/**
	 * Descriptive Saved facts for one destination; never authority. `supported`
	 * only while this destination is connected over a live viewer whose owner
	 * acknowledged Saved, with a CURRENT complete roster observation naming an owner
	 * run (an empty roster is fine) and a remembered pin equal to the key the live
	 * channel proved. `deleteExposed` is that OWNER's described live policy, and
	 * only when it names the run currently observed; anything else is `null`
	 * (unknown, so Delete stays hidden). This host's own viewer input/copy and
	 * owner-side history settings are never consulted.
	 */
	#savedHostFacts(view: DestinationView): PeerUiHost["saved"] {
		const unavailable = Object.freeze({ supported: false, deleteExposed: null });
		const viewer = this.#liveViewer(view);
		if (viewer === null) return unavailable;
		const { roster, key, peerKey } = view;
		const hostRunId = roster.hostRunId;
		if (roster.state !== "current" || roster.rows === null || hostRunId === null) return unavailable;
		if (key === null || peerKey === null || !peerKeysEqual(key, peerKey)) return unavailable;
		let saved: RosterBridgeSavedViewer | undefined;
		let supported = false;
		let policy: { readonly hostRunId: string; readonly deleteExposed: boolean } | undefined;
		try {
			saved = viewer.saved;
			supported = saved !== undefined && saved.supported === true;
			policy = supported && saved !== undefined ? saved.policy : undefined;
		} catch {
			return unavailable;
		}
		if (!supported) return unavailable;
		const deleteExposed = policy !== undefined
			&& policy.hostRunId === hostRunId
			&& typeof policy.deleteExposed === "boolean"
			? policy.deleteExposed
			: null;
		return Object.freeze({ supported: true, deleteExposed });
	}

	/**
	 * Descriptive Review-settings facts for one destination; never authority.
	 * `supported` is true only while this destination is connected over a live viewer
	 * whose owner acknowledged the optional Review-settings exchange, with a CURRENT
	 * complete roster observation naming an owner run (an empty roster is fine) and a
	 * remembered pin equal to the key the live channel proved — the same shape the
	 * Saved description uses. `enabled` is that OWNER's described live opt-in, and only
	 * when it names the run currently observed; anything else is `null` (unknown),
	 * which is treated exactly like Off: an absent description, an unknown policy, and
	 * an opted-out owner are all ineligible and are asked nothing. This host's own
	 * viewer input/copy and its own owner-side settings are never consulted.
	 */
	#reviewSettingsHostFacts(view: DestinationView): PeerUiHostReviewSettings {
		const unavailable = Object.freeze({ supported: false, enabled: null });
		const viewer = this.#liveViewer(view);
		if (viewer === null) return unavailable;
		const { roster, key, peerKey } = view;
		const hostRunId = roster.hostRunId;
		if (roster.state !== "current" || roster.rows === null || hostRunId === null) return unavailable;
		if (key === null || peerKey === null || !peerKeysEqual(key, peerKey)) return unavailable;
		let reviewSettings: RosterBridgeReviewSettingsViewer | undefined;
		let supported = false;
		let policy: OwnerReviewSettingsPolicyState | undefined;
		try {
			reviewSettings = viewer.reviewSettings;
			supported = reviewSettings !== undefined && reviewSettings.supported === true;
			policy = supported && reviewSettings !== undefined ? reviewSettings.policy : undefined;
		} catch {
			return unavailable;
		}
		if (!supported) return unavailable;
		const enabled = policy !== undefined
			&& policy.hostRunId === hostRunId
			&& typeof policy.enabled === "boolean"
			? policy.enabled
			: null;
		return Object.freeze({ supported: true, enabled });
	}

	/**
	 * Owner-supplied machine facts for the current complete roster observation.
	 * This lane is deliberately independent of `nativeCli`: a Pi-only owner can
	 * report its own OS, architecture, CPU, and volume free bytes without any
	 * native target catalog. Only a current observation on a connected destination
	 * is exposed; stale/disconnected values are not presented as fresh facts.
	 */
	#hostObservationFacts({ state, roster }: DestinationView): HostObservation | null {
		if (this.#closed || this.#tearingDown || state !== "connected") return null;
		if (roster.state !== "current" || roster.rows === null || roster.hostRunId === null) return null;
		return copyHostObservation(roster.hostObservation);
	}

	/**
	 * Descriptive native-lane facts for one destination; never authority.
	 *
	 * `supported` is true only while this destination is connected over a live
	 * metadata viewer whose owner acknowledged the optional native lane, with a live
	 * channel and borrowed client — the same shape the Saved and rename descriptions
	 * use. `targets` are the descriptors of that destination's LAST COMPLETE CURRENT
	 * roster observation: a stale, never, or replaced observation, or one that
	 * carried no catalog, offers nothing, so a reconnect, run replacement, or lost
	 * channel cannot leave last run's targets selectable. The owner independently
	 * re-proves the exact backend and target id against its OWN live catalog on every
	 * request, so this description can never widen what may be launched, and no local
	 * configured native target is ever merged into, substituted for, or defaulted
	 * from it.
	 */
	#nativeHostFacts(view: DestinationView): PeerUiHost["nativeCli"] {
		const unavailable = Object.freeze({
			supported: false,
			targets: Object.freeze([]) as readonly RemoteNativeCliTarget[],
			availability: "unknown" as const,
		});
		const viewer = this.#liveViewer(view);
		if (viewer === null) return unavailable;
		let supported = false;
		try {
			supported = viewer.supportsNative === true;
		} catch {
			return unavailable;
		}
		if (!supported) return unavailable;
		const { roster } = view;
		// The catalog only means something beside the complete observation that
		// published it, on the run that observation names.
		if (roster.state !== "current" || roster.rows === null || roster.hostRunId === null) return unavailable;
		const targets = copyNativeTargets(roster.nativeCliTargets);
		if (targets === null) return unavailable;
		// How the catalog was produced, read live from the same viewer: `probed` only
		// when this owner negotiated availability beside the native lane on THIS
		// channel. A legacy or configuration-only owner is `unknown`, never assumed
		// launchable. Description only, never per-target state or authority.
		let probed = false;
		try {
			probed = viewer.supportsNativeAvailability === true;
		} catch {
			probed = false;
		}
		return Object.freeze({ supported: true, targets, availability: probed ? "probed" as const : "unknown" as const });
	}

	#buildSnapshot(revision: number): PeerUiSnapshot {
		// After a repair changed (or may have changed) protection, the loaded
		// configuration is not authority until a restart: it is shown as unknown.
		const latched = this.#storageRestart !== null;
		const preferences = latched ? null : this.#preferences;
		const policyAuthority = this.#networkPolicyAuthorityAvailable();
		const settings: PeerUiSettings | null = preferences === null ? null : Object.freeze({
			hostingEnabled: preferences.hosting.enabled,
			bindHost: preferences.hosting.bindHost ?? "",
			bindPort: preferences.hosting.bindPort,
			autoReconnect: preferences.autoReconnect,
			bellEnabled: preferences.bellEnabled,
			viewerNativeInputEnabled: preferences.viewerNativeInputEnabled,
			remoteHistoryDeleteEnabled: preferences.remoteHistoryDeleteEnabled,
			// Authority loss omits only these optional owner policies. Every unrelated
			// saved row keeps its real value and stays independently actionable.
			...(policyAuthority ? {
				remoteReviewSettingsEnabled: preferences.remoteReviewSettingsEnabled,
				bidirectionalSyncEnabled: preferences.bidirectionalSyncEnabled === true,
				relayHostsEnabled: preferences.relayHostsEnabled === true,
				allowHostRelay: preferences.allowHostRelay === true,
				interSessionCommunicationEnabled: preferences.interSessionCommunicationEnabled === true,
			} : {}),
		});
		const consents = this.#consents.snapshot();
		const { state, host, port, failure } = this.#receiving.read().listener;
		const storage = this.#storageSnapshot();
		const savedHosts = preferences && Object.freeze(preferences.destinations.map((d) => this.#hostSnapshot(d, this.#destinations.savedView(d.id))));
		const hosts = savedHosts && this.#ownerHosts(savedHosts);
		return Object.freeze({
			revision,
			status: this.#status(),
			settings,
			identityFingerprint: latched ? null : this.#identityFingerprint(),
			listener: Object.freeze({ state, host, port, message: failure === null ? null : LISTENER_NOTICE[failure] }),
			hosts,
			...(savedHosts && hosts !== savedHosts ? { savedHosts } : {}),
			trustedPeers: latched ? null : this.#trustedPeers(),
			consents,
			notice: this.#transientNotice ?? this.#persistentNotice(),
			...(storage === null ? {} : { storage }),
		});
	}

	/** One final snapshot during shutdown; the only emit allowed while tearing down. */
	#emitFinal(): void {
		// A coordinator that never started has no configured role to report.
		if (!this.#started) return;
		const tearingDown = this.#tearingDown;
		this.#tearingDown = false;
		try {
			this.#emit();
		} finally {
			this.#tearingDown = tearingDown;
		}
	}

	#emit(): void {
		if (this.#tearingDown) return;
		if (this.#emitting) {
			this.#emitAgain = true;
			return;
		}
		this.#emitting = true;
		try {
			do {
				this.#emitAgain = false;
				if (this.#routes && !this.#closed && !this.#tearingDown) this.#destinations.reconcileRoutes();
				this.#snapshot = this.#buildSnapshot(++this.#revision);
				try {
					this.#options.onChange(this.#snapshot);
				} catch {
					// The display callback is advisory; it never gates state.
				}
			} while (this.#emitAgain);
		} finally {
			this.#emitting = false;
		}
		// Publication is the only signal a bounded remote Review-settings reconnect
		// wait watches. It is nudged AFTER the snapshot is published and never inside
		// the re-entrancy loop: a waiter observes state, it never changes it.
		this.#nudgeReviewSettingsWaits();
	}
}

function assertOptions(options: unknown): PeerCoordinatorOptions {
	if (!isRecord(options)) throw new TypeError("peer coordinator requires options");
	if (typeof options.agentDir !== "string" || options.agentDir === "") {
		throw new TypeError("peer coordinator requires an agent directory");
	}
	const inventory = options.inventory;
	if (!isRecord(inventory) || typeof inventory.watchInventory !== "function") {
		throw new TypeError("peer coordinator requires the owning-host inventory");
	}
	if (typeof options.onChange !== "function") {
		throw new TypeError("peer coordinator requires a snapshot callback");
	}
	if (typeof options.onIncomingConsentArrival !== "function") {
		throw new TypeError("peer coordinator requires an arrival callback");
	}
	const contentSource = options.contentSource;
	if (contentSource !== undefined) {
		// The content source is the caller's own owning-host service, narrowed. A
		// partial or cloned stand-in is refused rather than half-wired: without every
		// read-only capability the owner side cannot fence a request before a viewer
		// mutation, so the incoming content lane stays entirely unoffered instead.
		if (!isRecord(contentSource)) {
			throw new TypeError("peer coordinator requires the owning-host content source");
		}
		for (const method of [
			"watchSessionContent",
			"readInventorySnapshot",
			"openViewer",
			"readViewer",
			"updateViewer",
			"closeViewer",
		] as const) {
			if (typeof contentSource[method] !== "function") {
				throw new TypeError("peer coordinator requires the owning-host content source");
			}
		}
	}
	if (options.onContentChange !== undefined && typeof options.onContentChange !== "function") {
		throw new TypeError("peer coordinator content callback is invalid");
	}
	if (options.nativeIo !== undefined) {
		// Both callbacks or nothing: a partially shaped option must never look like
		// native IO support this coordinator cannot honour. Validation is pure — no
		// listener, channel, identity, file, or callback is created here.
		const nativeIo = options.nativeIo;
		if (!isRecord(nativeIo)
			|| typeof nativeIo.authorizeInput !== "function"
			|| typeof nativeIo.onCopy !== "function") {
			throw new TypeError("peer coordinator native IO callbacks are invalid");
		}
	}
	if (options.closeOwnedSession !== undefined && typeof options.closeOwnedSession !== "function") {
		// No implicit close provider: a non-callable value would otherwise look like
		// support this host cannot honour.
		throw new TypeError("peer coordinator close provider is invalid");
	}
	if (options.recoverOwnedSession !== undefined && typeof options.recoverOwnedSession !== "function") {
		throw new TypeError("peer coordinator recovery provider is invalid");
	}
	if (options.spawnOwnedSession !== undefined && typeof options.spawnOwnedSession !== "function") {
		throw new TypeError("peer coordinator requires a callable prompted spawn provider");
	}
	if (options.createOwnedSession !== undefined && typeof options.createOwnedSession !== "function") {
		// The same rule for the rowless create provider: no implicit support this host
		// cannot honour.
		throw new TypeError("peer coordinator create provider is invalid");
	}
	if (options.renameOwnedSession !== undefined && typeof options.renameOwnedSession !== "function") {
		// No implicit rename provider: a non-callable value would otherwise look like
		// owner rename support this host cannot honour. It is never called here.
		throw new TypeError("peer coordinator rename provider is invalid");
	}
	if (options.renameCodexOwnedSession !== undefined
		&& typeof options.renameCodexOwnedSession !== "function") {
		throw new TypeError("peer coordinator Codex rename provider is invalid");
	}
	// The native pair is all-or-nothing, like the owner Saved pair: a native create
	// provider without an explicit target catalog (or a catalog without a provider)
	// is a partial configuration, and defaulting either half would let this host
	// acknowledge a native lane it cannot honour or advertise targets it cannot
	// launch. Validation is pure — nothing is called, stored, or launched here.
	const nativeCreateProvider = options.nativeCreateOwnedSession;
	const nativeTargetProvider = options.nativeCliTargets;
	if (nativeCreateProvider !== undefined || nativeTargetProvider !== undefined) {
		if (typeof nativeCreateProvider !== "function" || typeof nativeTargetProvider !== "function") {
			throw new TypeError("peer coordinator native create provider and target catalog are required together");
		}
	}
	if (options.nativeCliAvailability !== undefined) {
		// A real boolean or absent; and a probing declaration describes a provider, so
		// without the native pair it would describe nothing and is refused.
		if (typeof options.nativeCliAvailability !== "boolean") {
			throw new TypeError("peer coordinator native availability declaration is invalid");
		}
		if (options.nativeCliAvailability && nativeCreateProvider === undefined) {
			throw new TypeError("peer coordinator native availability requires the native create provider and target catalog");
		}
	}
	if (options.hostObservation !== undefined && typeof options.hostObservation !== "function") {
		throw new TypeError("peer coordinator host observation provider is invalid");
	}
	if (options.createWorkspaceSupported !== undefined) {
		// A real boolean or absent; and creation support describes creation providers,
		// so a declaration without any of them would describe nothing and is refused.
		if (typeof options.createWorkspaceSupported !== "boolean") {
			throw new TypeError("peer coordinator workspace-creation declaration is invalid");
		}
		if (options.createWorkspaceSupported && options.createOwnedSession === undefined
			&& options.spawnOwnedSession === undefined && nativeCreateProvider === undefined) {
			throw new TypeError("peer coordinator workspace creation requires a creation provider");
		}
	}
	if (options.createWorkspaceResultSupported !== undefined && typeof options.createWorkspaceResultSupported !== "boolean") {
		throw new TypeError("peer coordinator workspace-result declaration is invalid");
	}
	if (options.createWorkspaceResultSupported === true
		&& options.createOwnedSession === undefined && nativeCreateProvider === undefined) {
		throw new TypeError("peer coordinator workspace results require a New session provider");
	}
	if (options.cloneWorkspaceSupported !== undefined && typeof options.cloneWorkspaceSupported !== "boolean") {
		throw new TypeError("peer coordinator clone declaration is invalid");
	}
	if (options.cloneWorkspaceSupported === true && options.createWorkspaceSupported !== true) {
		throw new TypeError("peer coordinator clone support requires workspace creation");
	}
	if (options.savedCatalogViewFactory !== undefined && typeof options.savedCatalogViewFactory !== "function") {
		// No implicit Saved provider: a non-callable value would otherwise look like
		// owner Saved support this host cannot honour. It is never called here.
		throw new TypeError("peer coordinator Saved catalog view factory is invalid");
	}
	if (options.savedViewer !== undefined && typeof options.savedViewer !== "boolean") {
		// The requester opt-in is a real boolean or absent; nothing else enables it.
		throw new TypeError("peer coordinator Saved viewer option is invalid");
	}
	if (options.reviewSettingsProvider !== undefined && typeof options.reviewSettingsProvider !== "function") {
		// No implicit Review-settings provider: a non-callable value would otherwise
		// look like owner support this host cannot honour. It is never called here.
		throw new TypeError("peer coordinator Review-settings provider is invalid");
	}
	if (options.testHooks !== undefined) {
		const hooks = options.testHooks;
		if (!isRecord(hooks)) throw new TypeError("peer coordinator test hooks are invalid");
		if (hooks.autoReconnectDelaysMs !== undefined) {
			const delays = hooks.autoReconnectDelaysMs;
			if (
				!Array.isArray(delays)
				|| delays.length === 0
				|| delays.some((value) => !Number.isSafeInteger(value) || value <= 0)
			) {
				throw new TypeError("peer coordinator test delays are invalid");
			}
		}
		if (hooks.autoRetryScheduler !== undefined && typeof hooks.autoRetryScheduler !== "function") {
			throw new TypeError("peer coordinator automatic retry scheduler fixture seam is invalid");
		}
		if (hooks.wrapClientChannel !== undefined && typeof hooks.wrapClientChannel !== "function") {
			throw new TypeError("peer coordinator channel fixture seam is invalid");
		}
		if (hooks.consentWindowMs !== undefined) {
			const window = hooks.consentWindowMs;
			if (typeof window !== "number" || !Number.isSafeInteger(window) || window <= 0) {
				throw new TypeError("peer coordinator test consent window is invalid");
			}
		}
		if (hooks.storageRemediation !== undefined) {
			const remediation = hooks.storageRemediation;
			if (!isRecord(remediation)
				|| (remediation.assess !== undefined && typeof remediation.assess !== "function")
				|| (remediation.repair !== undefined && typeof remediation.repair !== "function")) {
				throw new TypeError("peer coordinator storage remediation fixture seam is invalid");
			}
		}
	}
	return options as unknown as PeerCoordinatorOptions;
}

/**
 * Create the one host-owned peer coordinator behind the network sidebar.
 *
 * Constructing it is inert. `start()` restores the roles the operator saved
 * before: saved hosting intent may bind the saved listener, and eligible saved
 * Auto reconnect attempts may connect. Startup never generates an identity,
 * pairs, prompts for an unknown key, or replaces a changed pin; a fresh,
 * default-disabled start only reads protected state. Only explicit commands
 * initialize an identity, pair a new key, or change saved intent/trust.
 *
 * The returned coordinator also owns the single selected native viewport content
 * stream: the same optional listener and the same directional authority carry an
 * incoming content lane when the caller supplied its own owning-host service as
 * the content source, and at most one destination/run/row is selected outgoing at
 * a time. A metadata-only caller passes neither and observes exactly the previous
 * behavior.
 *
 * It additionally exposes the one Close controller. Supplying an owner close
 * provider makes the owner side of the existing metadata lane acknowledge the
 * optional Close capability; supplying none changes nothing at all, and the
 * requester side still refuses with `not-sent` for an owner that never
 * acknowledged it.
 *
 * Optional `nativeIo` callbacks add the native input/copy seam for the selected
 * stream and nothing else: they are refused unless both are functions, they never
 * enable anything by themselves, and omitting them keeps every byte and every
 * behavior of the display-only coordinator. With them, this viewer's saved remote
 * input/copy preference (default on) is re-proved for every protected write and
 * completed copy.
 *
 * The owner-side remote history deletion policy is readable live through
 * {@link PeerCoordinatorWithHistoryPolicy.readRemoteHistoryDeleteEnabled}.
 *
 * An optional `savedCatalogViewFactory` makes this host SERVE the Saved catalog
 * exchange (paired with that live policy, every actual change of which is pushed
 * to the existing bindings as a description), and the independent `savedViewer`
 * opt-in makes it REQUEST it through {@link PeerCoordinatorWithSaved.ownerSaved}
 * and describe it in each destination DTO. Omitting both keeps every byte and
 * behavior of the previous coordinator.
 *
 * An optional `renameOwnedSession` makes this host ANSWER the optional owner rename
 * exchange on the existing metadata lane: the capability is acknowledged only for a
 * peer that offered it AND only while this host really holds that provider, and the
 * provider is handed to the bridge unwrapped and is never called here. The one
 * {@link PeerCoordinatorWithRename.ownerRename} controller routes a request naming
 * one exact observed native conversation tuple over the destination's existing
 * connected viewer, and each destination DTO describes the live negotiated support.
 * Omitting the option leaves owner-side rename unsupported; requester negotiation
 * remains independent and still requires the remote owner's acknowledged support.
 *
 * An optional `reviewSettingsProvider` makes this host ANSWER the optional
 * Review-settings exchange on the same lane: the capability is acknowledged only for
 * a peer that offered it AND only while this host really holds that provider, the
 * provider is handed to the bridge unwrapped and is never called or interpreted here,
 * and it is paired with this coordinator's live fail-closed remote opt-in, whose every
 * actual change is pushed to the existing bindings as a description. Independently,
 * every coordinator REQUESTS the lane through
 * {@link PeerCoordinatorWithRemoteReviewSettingsExchange.loadRemoteReviewSettings} and
 * {@link PeerCoordinatorWithRemoteReviewSettingsExchange.saveRemoteReviewSettings} only
 * of a destination whose live description is a positive On, and describes each
 * destination's negotiated support and last described opt-in in its DTO.
 */
export function createPeerCoordinator(
	options: PeerCoordinatorOptions,
): PeerCoordinatorWithContent
	& PeerCoordinatorWithClose
	& { readonly ownerRecover: PeerRecoverController }
	& PeerCoordinatorWithCreate
	& PeerCoordinatorWithRename
	& PeerCoordinatorWithSaved
	& PeerCoordinatorWithHistoryPolicy
	& PeerCoordinatorWithRemoteReviewSettings
	& PeerCoordinatorWithRemoteReviewSettingsExchange
	& { readSessionMessaging(): SessionPeerNetwork | undefined }
	& PeerCoordinatorWithStorageRepair {
	return new OwnedPeerCoordinator(assertOptions(options));
}
