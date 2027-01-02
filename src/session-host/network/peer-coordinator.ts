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
 * - the requests this side makes of another owner (see `peer-requester-operations.ts`,
 *   which owns their admission, write fences, settlement, reconnect waits, and the
 *   capability facts of each destination DTO), whose controllers this coordinator
 *   exposes and which it tells about publications and shutdown;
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
	PeerUiSettings,
	PeerUiSnapshot,
	PeerUiStorage,
	PeerUiStorageProblem,
	PeerUiStorageRepair,
	PeerUiStorageRepairAdmission,
	PeerUiTrustedPeer,
} from "../peer-ui-protocol";
import type { PeerByteChannel } from "./channel";
import { hostname } from "node:os";
import type { SessionPeerNetwork } from "../session-peer-directory";
import { sessionPeerHostId, type SessionPeerRequest, type SessionPeerResponse } from "../session-peer";
import { PeerRoutes } from "./peer-routes";
import { peerKeyFromSpki, type PeerKey } from "./identity";
import { ownedTimer, settledWithinDeadline } from "./owned-deadline";
import { createPeerClient } from "./peer-client";
import { createPeerHost, type PeerPairingRequest } from "./peer-host";
import { PeerConsents, UNKNOWN_PEER_LABEL } from "./peer-consents";
import {
	copyRoster,
	copyHostObservation,
	PeerDestinations,
	type AutoRetryTimer,
	type DestinationView,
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
import type { OwnerCloseHandler, PeerCloseController, PeerCoordinatorWithClose } from "./peer-close";
import type { OwnerRecoverHandler, PeerRecoverController } from "./peer-recover";
import type {
	OwnerCreateHandler,
	OwnerNativeCliTargetSource,
	OwnerNativeCreateHandler,
	OwnerSessionSpawnHandler,
	PeerCoordinatorWithCreate,
	PeerCreateController,
} from "./peer-create";
import type {
	OwnerCodexRenameHandler,
	OwnerRenameHandler,
	PeerCoordinatorWithRename,
	PeerRenameController,
} from "./peer-rename";
import type { OwnerSavedCatalogViewFactory, PeerCoordinatorWithSaved, PeerSavedController } from "./peer-saved";
import type { OwnerReviewSettingsHandler } from "./peer-review-settings";
import {
	PeerRequesterOperations,
	type PeerCoordinatorWithRemoteReviewSettingsExchange,
	type PeerRemoteReviewSettingsLoadResult,
	type PeerRemoteReviewSettingsOptions,
	type PeerRemoteReviewSettingsSaveResult,
	type PeerRemoteReviewSettingsSaveTarget,
	type PeerRemoteReviewSettingsTarget,
} from "./peer-requester-operations";
export {
	PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS,
	type PeerCoordinatorWithRemoteReviewSettingsExchange,
	type PeerRemoteReviewSettingsLoadResult,
	type PeerRemoteReviewSettingsOptions,
	type PeerRemoteReviewSettingsSaveResult,
	type PeerRemoteReviewSettingsSaveTarget,
	type PeerRemoteReviewSettingsTarget,
} from "./peer-requester-operations";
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
import { logApplicationEvent } from "../application-events";
import {
	channelCloseReason,
	transportFailureReason,
	type NetworkEventReason,
} from "./network-events";
import { attachRosterBridgeViewer } from "./roster-bridge-client";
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
	/** Every owner operation this side can request, and the waits those requests hold. */
	readonly #requester: PeerRequesterOperations;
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
		const savedViewer = options.savedViewer === true;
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
			savedViewer,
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
		this.#requester = new PeerRequesterOperations({
			isClosed: () => this.#closed,
			destinations: this.#destinations,
			savedViewer,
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

	// The requester controllers exist from construction and need nothing selected, focused,
	// or displayed: a request names one saved destination and the exact owner run the
	// caller observed (see `peer-requester-operations.ts`).

	get ownerClose(): PeerCloseController {
		return this.#requester.ownerClose;
	}

	/** The one saved-row recovery controller (#922). */
	get ownerRecover(): PeerRecoverController {
		return this.#requester.ownerRecover;
	}

	get ownerCreate(): PeerCreateController {
		return this.#requester.ownerCreate;
	}

	get ownerRename(): PeerRenameController {
		return this.#requester.ownerRename;
	}

	/** Without the explicit `savedViewer` opt-in every request is refused. */
	get ownerSaved(): PeerSavedController {
		return this.#requester.ownerSaved;
	}

	loadRemoteReviewSettings(
		target: PeerRemoteReviewSettingsTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsLoadResult> {
		return this.#requester.loadRemoteReviewSettings(target, options);
	}

	saveRemoteReviewSettings(
		target: PeerRemoteReviewSettingsSaveTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsSaveResult> {
		return this.#requester.saveRemoteReviewSettings(target, options);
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
		this.#requester.recheckReconnectWaits();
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
		const { nativeNameSupported, ...operations } = this.#requester.describe(view);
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
			// What this destination can be asked for, described live by the requester owner.
			...operations,
			// Owner-reported machine facts are available independently of native
			// create support. Null means negotiated but missing; omit for legacy peers.
			...(view.viewer?.supportsHostObservation === true ? { hostObservation } : {}),
			...(view.refreshing && view.state === "connected" && roster.state !== "current"
				? { discoveryRefreshing: true as const } : {}),
			nativeNameSupported,
		});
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
		// wait watches. It is rechecked AFTER the snapshot is published and never inside
		// the re-entrancy loop: a waiter observes state, it never changes it.
		this.#requester.recheckReconnectWaits();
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
