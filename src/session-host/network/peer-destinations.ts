/**
 * The outgoing side of one peer coordinator: which hosts this side is connected
 * to, by which route, and what each of them last showed.
 *
 * This module owns every direct connection to a saved destination and every view
 * opened over a reverse or relayed route: one attempt, client, channel, and roster
 * viewer per destination, its retry and refresh timers, its last observation, the
 * interruption history of each owner, suppression that could not be saved, and the
 * sticky evidence of a retirement that could not be confirmed. The coordinator
 * supplies saved preferences, the open trust store, consent handles, and the shared
 * route transport, and keeps commands, notices, owner requests, the selected
 * content stream, and snapshot emission.
 *
 * - One owned attempt or timer exists per destination, fenced by an epoch that
 *   never leaves this module, so a late completion can never resurrect a removed,
 *   suppressed, or superseded destination.
 * - A caller borrows a connection as a {@link DestinationLease}. The lease belongs
 *   to that exact connection: once it is lost, replaced, re-pinned, or displaced
 *   the lease stops holding, and a later connection never revives it.
 * - Automatic reconnect attempts only a destination with successful connection
 *   history, a remembered pin, no suppression, and no terminal failure. It never
 *   creates an identity, prompts for an unknown key, or replaces a changed pin.
 * - A delegated origin is vouched for by its authenticated relay for the lifetime of
 *   that route only. It is never saved and never becomes a remembered pin.
 * - A retirement is registered synchronously, before the disconnected state is
 *   published, and an unconfirmed one is sticky for the lifecycle.
 */

import { randomUUID } from "node:crypto";

import { logApplicationEvent, type ApplicationEvent, type ApplicationLevel } from "../application-events";
import { parseHostObservation, type HostObservation } from "../host-observation";
import { MAX_PEER_DESTINATIONS, routedPeerHostId } from "../peer-destination-id";
import type { PeerUiHost } from "../peer-ui-protocol";
import type { PeerByteChannel, PeerChannelClose } from "./channel";
import type { PeerServerKeyDecision, PeerServerKeyPrompt } from "./gated-agent";
import { peerKeysEqual, type OwnedPeerIdentity, type PeerKey } from "./identity";
import {
	channelCloseReason,
	stalenessReason,
	transportFailureReason,
	viewerFailureReason,
	type NetworkEventReason,
} from "./network-events";
import { ownedTimer } from "./owned-deadline";
import type { PeerClient, PeerClientOptions, PeerPairResult } from "./peer-client";
import type { PeerConsents } from "./peer-consents";
import { copyRemoteNativeCliTargets, type PeerNativeTargetsRefreshResult, type RemoteNativeCliTarget } from "./peer-create";
import type { PeerDestination } from "./peer-preferences-store";
import { peerHandleFor } from "./peer-receiving";
import type { PeerRoute } from "./peer-routes";
import { isPeerTransportError, peerError, type PeerTransportErrorCode } from "./protocol";
import {
	isRosterBridgeViewerError,
	type attachRosterBridgeViewer,
	type RosterBridgeProjection,
	type RosterBridgeViewer,
} from "./roster-bridge-client";
import {
	ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY,
	ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY,
	ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY,
	ROSTER_BRIDGE_CREATE_CAPABILITY,
	ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY,
	ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY,
	ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY,
	ROSTER_BRIDGE_NATIVE_AVAILABILITY_CAPABILITY,
	ROSTER_BRIDGE_NATIVE_CAPABILITY,
	ROSTER_BRIDGE_NATIVE_NAME_CAPABILITY,
	ROSTER_BRIDGE_NATIVE_STATUS_CAPABILITY,
	ROSTER_BRIDGE_RECOVER_CAPABILITY,
	ROSTER_BRIDGE_RENAME_CAPABILITY,
	ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY,
	ROSTER_BRIDGE_ROSTER_SLOT_CAPABILITY,
	ROSTER_BRIDGE_SAVED_CAPABILITY,
	ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY,
} from "./roster-bridge-protocol";
import type { RemoteSessionMetadata } from "./roster-metadata";
import type { RememberedPeerKeyStore } from "./trust";

/** Automatic reconnect delays; the last value repeats until recovery or cancellation. */
export const DEFAULT_AUTO_RECONNECT_DELAYS_MS: readonly number[] = Object.freeze([
	1_000, 2_000, 4_000, 8_000, 15_000, 30_000,
]);

const MESSAGE = Object.freeze({
	connecting: "Connecting.",
	pairing: "Waiting for local and remote approval.",
	reconnecting: "Reconnecting automatically.",
	connectionLost: "The connection was lost.",
	notConnected: "Not connected.",
	keyChanged: "The saved host key changed; connect explicitly to review it.",
	approvalDeclined: "Host approval was not given.",
	pairingDenied: "Pairing was denied on the other host.",
	pairingExpired: "Pairing approval expired on the other host.",
	notAuthorized: "The other host refused this connection.",
	identityUnavailable: "Network identity or key storage is unavailable.",
	metadataUnavailable: "Connected; the remote session list is unavailable.",
});

/** One pending automatic wait; cancelling it is idempotent. */
export interface AutoRetryTimer {
	cancel(): void;
}

type RetryScheduler = (operation: () => void, delayMs: number) => AutoRetryTimer;

const scheduleAutoRetry: RetryScheduler = (operation, delayMs) => {
	const timer = ownedTimer(operation, delayMs);
	return { cancel: () => clearTimeout(timer) };
};

export interface RosterObservation {
	readonly state: "never" | "current" | "stale";
	readonly rows: readonly RemoteSessionMetadata[] | null;
	/**
	 * Owner run identity of the last complete observation. A stale observation keeps
	 * the run it was observed on; `never` is null. The selected content stream is
	 * fenced against this exact value, so dropping it would let a new owner run be
	 * mistaken for the one the operator selected.
	 */
	readonly hostRunId: string | null;
	/**
	 * The owner's advertised native launch targets, exactly as the last COMPLETE
	 * observation carried them, or null when none was ever carried. A stale or
	 * never observation never keeps a usable catalog: a target list belongs to the
	 * one live run it was published with, so a disconnect, resync, or run
	 * replacement returns it to null rather than letting a later request address a
	 * target of a run this side no longer observes. Descriptive only: it grants
	 * nothing, and the owner re-proves the exact descriptor on every request.
	 */
	readonly nativeCliTargets: readonly RemoteNativeCliTarget[] | null;
	/** Owner-reported facts from the same complete roster observation. */
	readonly hostObservation?: HostObservation | null;
	/**
	 * Whether the channel of the last complete observation negotiated the native
	 * lane, and so could carry a row's typed backend. It belongs to the observed
	 * rows, so a stale observation keeps it; absent only when nothing was observed.
	 * Display only.
	 */
	readonly backendReported?: boolean;
}

const NEVER_OBSERVED: RosterObservation = Object.freeze({
	state: "never", rows: null, hostRunId: null, nativeCliTargets: null,
});

/** One destination as it is right now. Computed on each read; holding one proves nothing. */
export interface DestinationView {
	readonly id: string;
	readonly state: PeerUiHost["state"];
	readonly message: string | null;
	readonly roster: RosterObservation;
	/** The key that vouches for this owner: the remembered pin, or the key its live route names. */
	readonly key: PeerKey | null;
	/** Automatic reconnect is suppressed, whether or not that could be saved. */
	readonly reconnectSuppressed: boolean;
	/** An explicit catalog refresh is replacing the roster subscription. */
	readonly refreshing: boolean;
	/** Connected with its metadata channel and client; the viewer may still be missing. */
	readonly connected: boolean;
	readonly viewer: RosterBridgeViewer | null;
	/** The key the metadata channel proved, or null without a channel. */
	readonly peerKey: PeerKey | null;
}

/** A host reached over a reverse or relayed route instead of its own connection. */
export interface RoutedDestinationView extends DestinationView {
	readonly label: string;
	/** The relay carrying this view, or null for a direct reverse view. */
	readonly via: PeerKey | null;
}

/**
 * One borrowed connection, bound to the exact connection it was borrowed from.
 * Every method re-reads live state, so each can be repeated after an await.
 */
export interface DestinationLease {
	/** The roster viewer at the time of borrowing; null while none is attached. */
	readonly viewer: RosterBridgeViewer | null;
	/** The key this connection's metadata channel proved. */
	readonly peerKey: PeerKey;
	/** What the destination shows now. */
	view(): DestinationView;
	/** The roster the destination shows now. */
	observation(): RosterObservation;
	/** Still the connection that serves this destination id. */
	addressed(): boolean;
	/** This exact connection is still open. Says nothing about keys or the viewer. */
	connected(): boolean;
	/** Why the key that vouches for this owner does not match the one it proved. */
	keyRefusal(): "key-unavailable" | "key-changed" | null;
	/** Whether this side still holds the identity the connection was opened with. */
	identityRefusal(): "identity-unavailable" | null;
	/** Everything one protected owner request depends on is still true. */
	holds(): boolean;
	/** Open a content channel on this connection. It never pairs, prompts, or replaces a pin. */
	openContent(signal: AbortSignal): PeerByteChannel | Promise<PeerByteChannel>;
}

/** One named automatic attempt. A later attempt is never adopted. */
export interface ReconnectWatch {
	/** `over` once that attempt failed or can no longer restore the endpoint and key it was for. */
	status(): "waiting" | "over";
	/** The roster the destination shows now. */
	observation(): RosterObservation;
	/** The connection that attempt opened, or null until it has one. */
	lease(): DestinationLease | null;
}

type DestinationClient = Pick<PeerClient, "key" | "pair" | "connectApp" | "dispose">;

export interface PeerDestinationsOptions {
	/** Saved destinations, or null while the settings are unavailable. */
	readonly saved: () => readonly PeerDestination[] | null;
	/**
	 * Save connection history or suppression for one destination. The change applies to
	 * this session even when it is refused; false means it was not saved.
	 */
	readonly updateSaved: (
		id: string,
		patch: Partial<Pick<PeerDestination, "previouslyConnected" | "reconnectSuppressed">>,
	) => boolean;
	readonly autoReconnect: () => boolean;
	/** False once this lifecycle may no longer open connections. */
	readonly mayConnect: () => boolean;
	/** This side's current identity, or null while it is missing or unreadable. */
	readonly identity: () => OwnedPeerIdentity | null;
	/** Create the identity an explicit Connect needs; null reports its own failure. */
	readonly ensureIdentity: () => Promise<OwnedPeerIdentity | null>;
	/** The remembered key slot of one destination, or null while trust is unavailable. */
	readonly remembered: (id: string) => RememberedPeerKeyStore | null;
	readonly consents: Pick<PeerConsents, "requestServerKey" | "releaseAttempt">;
	/** Routes other connections currently offer. */
	readonly routes: () => readonly PeerRoute[];
	/** Put one authenticated outgoing channel on the shared route transport. */
	readonly attachTransport: (channel: PeerByteChannel) => PeerByteChannel;
	readonly createClient: (options: Pick<PeerClientOptions, "identity" | "remembered" | "onServerKey">) => DestinationClient;
	readonly attachViewer: typeof attachRosterBridgeViewer;
	readonly savedViewer: boolean;
	readonly retryDelaysMs?: readonly number[];
	readonly schedule?: RetryScheduler;
	readonly wrapChannel?: (channel: PeerByteChannel) => PeerByteChannel;
	/** A connection or pin write failed; only a storage refusal is worth recording. */
	readonly storageRefused: (error: unknown) => void;
	/** Own one connection's retirement until it settles. */
	readonly trackRetirement: (retirement: Promise<void>) => void;
	/** Own work that no command is waiting for. */
	readonly trackWork: (work: Promise<void>) => void;
	/** The connection serving this id is gone. Called before its retirement starts. */
	readonly connectionLost: (id: string) => void;
	/** The roster serving this id changed and was already published. */
	readonly observationChanged: (id: string) => void;
	/** A failed attempt released its client, after its failure was published. */
	readonly attemptReleased: () => void;
	/** Something a snapshot shows changed. */
	readonly changed: () => void;
}

/** What one connection can be asked for, whether it was dialed or opened over a route. */
interface OwnerTransport {
	/** The identity of this side that the connection proves. */
	readonly key: PeerKey;
	openContent(signal: AbortSignal): PeerByteChannel | Promise<PeerByteChannel>;
	dispose(): void;
}

interface DestinationRuntime {
	readonly id: string;
	state: PeerUiHost["state"];
	message: string | null;
	roster: RosterObservation;
	/** Automatic retries since the last connection; the delay table saturates, this does not. */
	autoAttempts: number;
	/** When the current attempt started, or the current connection opened. */
	activeSince: number;
	/** Reason of the last failed attempt, so only a new one is reported above debug. */
	failureReason: NetworkEventReason | null;
	retryTimer: AutoRetryTimer | null;
	mode: "explicit" | "auto" | null;
	abort: AbortController | null;
	client: OwnerTransport | null;
	viewer: RosterBridgeViewer | null;
	channel: PeerByteChannel | null;
	epoch: number;
	/**
	 * Marker for the ONE native catalog refresh (an explicit resync of the current
	 * viewer) in flight on this destination, or null. It holds no catalog: the
	 * roster observation stays the only requester-side truth. While it is set no
	 * create of any lane is submitted here, and a second request shares its result.
	 */
	nativeRefresh: Promise<PeerNativeTargetsRefreshResult> | null;
	/** Pending fresh-roster request for a viewer that went stale on an open channel. */
	recoveryTimer: AutoRetryTimer | null;
	/** Refreshes tried on this channel; a new channel or complete snapshot resets it. */
	recoveryAttempts: number;
}

function newRuntime(id: string): DestinationRuntime {
	return {
		id,
		state: "disconnected",
		message: null,
		roster: NEVER_OBSERVED,
		autoAttempts: 0,
		activeSince: 0,
		failureReason: null,
		retryTimer: null,
		mode: null,
		abort: null,
		client: null,
		viewer: null,
		channel: null,
		epoch: 0,
		nativeRefresh: null,
		recoveryTimer: null,
		recoveryAttempts: 0,
	};
}

/** One open view of an owner over the route that currently carries it. */
interface RoutedDestination {
	readonly route: PeerRoute;
	readonly runtime: DestinationRuntime;
}

/** Backoff of one route whose last stream ended before a complete snapshot. */
interface RouteRetry {
	attempts: number;
	timer: AutoRetryTimer | null;
}

/** One owner whose sessions stopped being current here, until they are current again. */
interface RosterInterruption {
	readonly id: string;
	readonly since: number;
	readonly reason: NetworkEventReason;
}

interface PeerFailure {
	readonly terminal: boolean;
	readonly message: string;
	readonly reason: NetworkEventReason;
}

/**
 * Immutable display copy of one remote row. `onChange`/`read()` must hand out
 * state a consumer cannot mutate back into the observed projection.
 */
function copyRosterRow(row: RemoteSessionMetadata): RemoteSessionMetadata {
	return Object.freeze({
		...row,
		activity: Object.freeze([...row.activity]),
		nativeSession: row.nativeSession === null ? null : Object.freeze({ ...row.nativeSession }),
	});
}

export function copyRoster(rows: readonly RemoteSessionMetadata[] | null): readonly RemoteSessionMetadata[] | null {
	if (rows === null) return null;
	return Object.freeze(rows.map(copyRosterRow));
}

/**
 * Validate and copy one owner-advertised native catalog. The owner's descriptors
 * are re-checked against the same closed rules here (through the shared copier) so
 * a hostile or malformed viewer projection cannot hand an unvalidated object to the
 * UI or to a later request; a catalog this boundary cannot represent becomes
 * `null`, which is honest absence rather than a partial offer. Nothing is sorted,
 * filtered, merged with local configuration, or defaulted.
 */
export function copyNativeTargets(
	value: readonly RemoteNativeCliTarget[] | null | undefined,
): readonly RemoteNativeCliTarget[] | null {
	if (value === undefined || value === null) return null;
	return copyRemoteNativeCliTargets(value, Number.MAX_SAFE_INTEGER);
}

/** Revalidate and copy owner facts before they cross the coordinator/UI boundary. */
export function copyHostObservation(value: HostObservation | null | undefined): HostObservation | null {
	if (value === undefined || value === null) return null;
	return parseHostObservation(value) ?? null;
}

function pairFailure(result: PeerPairResult): PeerFailure {
	if (result.status === "denied") return { terminal: true, message: MESSAGE.pairingDenied, reason: "rejected" };
	if (result.status === "timeout") return { terminal: true, message: MESSAGE.pairingExpired, reason: "timeout" };
	if (result.status === "http_error" && result.httpStatus === 403) {
		return { terminal: true, message: MESSAGE.pairingDenied, reason: "rejected" };
	}
	return { terminal: false, message: MESSAGE.notConnected, reason: "failure" };
}

const IDENTITY_UNAVAILABLE: PeerFailure = Object.freeze({
	terminal: true, message: MESSAGE.identityUnavailable, reason: "storage",
});

const TERMINAL_ERROR_CODES: ReadonlySet<PeerTransportErrorCode> = new Set<PeerTransportErrorCode>([
	"CONSENT_LIMIT_REACHED",
	"IDENTITY_ENCODING_INVALID",
	"IDENTITY_KEY_MISMATCH",
	"INVALID_ARGUMENT",
	"PAIRING_DENIED",
	"PAIRING_HANDSHAKE_COUNT_MISMATCH",
	"PAIRING_KEY_ECHO_MISMATCH",
	"PAIRING_RESPONSE_INVALID",
	"PAIRING_RESPONSE_TOO_LARGE",
	"PEER_CERTIFICATE_INVALID",
	"PEER_CERTIFICATE_MISSING",
	"PEER_KEY_APPROVER_FAILED",
	"PEER_KEY_CANCELLED",
	"PEER_KEY_CHANGED",
	"PEER_KEY_DECISION_INVALID",
	"PEER_KEY_MISMATCH",
	"PEER_KEY_PROMPT_TIMEOUT",
	"PEER_KEY_REJECTED",
	"TRUST_STORE_FAILED",
	"UNSUPPORTED_KEY_TYPE",
]);

/**
 * Separate a terminal authorization/identity failure from a bounded network
 * loss. The distinction uses the transport's actual typed errors only; a
 * terminal failure never becomes an automatic retry loop.
 */
function describePeerFailure(error: unknown): PeerFailure {
	return { ...describePeerFailureMessage(error), reason: transportFailureReason(error) };
}

function describePeerFailureMessage(error: unknown): Omit<PeerFailure, "reason"> {
	if (!isPeerTransportError(error)) return { terminal: false, message: MESSAGE.notConnected };
	const code = error.code;
	if (code === "APP_REFUSED") {
		return error.statusCode === 403
			? { terminal: true, message: MESSAGE.notAuthorized }
			: { terminal: false, message: MESSAGE.notConnected };
	}
	if (!TERMINAL_ERROR_CODES.has(code)) return { terminal: false, message: MESSAGE.notConnected };
	switch (code) {
		case "PEER_KEY_MISMATCH":
		case "PEER_KEY_CHANGED":
			return { terminal: true, message: MESSAGE.keyChanged };
		case "PEER_KEY_REJECTED":
		case "PEER_KEY_CANCELLED":
		case "PEER_KEY_PROMPT_TIMEOUT":
		case "PEER_KEY_DECISION_INVALID":
		case "PEER_KEY_APPROVER_FAILED":
			return { terminal: true, message: MESSAGE.approvalDeclined };
		case "TRUST_STORE_FAILED":
			return { terminal: true, message: MESSAGE.identityUnavailable };
		case "PAIRING_DENIED":
			return { terminal: true, message: MESSAGE.pairingDenied };
		default:
			return { terminal: true, message: MESSAGE.notConnected };
	}
}

/** The one outgoing-destination owner for one OwnedPeerCoordinator lifecycle. */
export class PeerDestinations {
	readonly #options: PeerDestinationsOptions;
	readonly #retryDelaysMs: readonly number[];
	readonly #schedule: RetryScheduler;
	/** Each saved destination's own connection, in the order it was first used. */
	readonly #direct = new Map<string, DestinationRuntime>();
	/**
	 * Views opened over a route. Routes never enter either persistent store, and the
	 * direct runtime stays independently reconnectable while a route serves its origin.
	 */
	readonly #routed = new Map<string, RoutedDestination>();
	/**
	 * A stream that ends before a complete snapshot is retried only on its own
	 * backoff. Publication of an unrelated snapshot must not start a loop of
	 * open/refuse attempts.
	 */
	readonly #routeRetries = new Map<PeerRoute, RouteRetry>();
	/** Routes whose refusal to open was already reported; a sync retries them often. */
	readonly #unopenableRoutes = new WeakSet<PeerRoute>();
	/** Separates this lifecycle's connection operations from an earlier host run's. */
	readonly #lifecycleId = randomUUID();
	/** By owner key, so one interruption spans a move between direct and relayed routes. */
	readonly #interruptions = new Map<string, RosterInterruption>();
	/** Explicit Disconnects whose save was refused; they still suppress for this session. */
	readonly #unsavedSuppressions = new Set<string>();
	/** Sticky: one owned connection could not be confirmed released. */
	#retirementUnconfirmed = false;
	#closed = false;

	constructor(options: PeerDestinationsOptions) {
		this.#options = options;
		this.#retryDelaysMs = options.retryDelaysMs ?? DEFAULT_AUTO_RECONNECT_DELAYS_MS;
		this.#schedule = options.schedule ?? scheduleAutoRetry;
	}

	// --------------------------------------------------------------- lifecycle

	/** Own one newly saved destination. Nothing connects until it is asked to. */
	adopt(id: string): void {
		this.#runtimeFor(id);
	}

	/** Schedule an automatic attempt for every destination that is eligible for one. */
	resume(): void {
		for (const { id } of this.#options.saved() ?? []) {
			// Startup has no runtime yet; automatic eligibility must still be
			// evaluated for a remembered, previously connected destination.
			this.#runtimeFor(id);
			if (!this.#autoEligible(id)) continue;
			this.#scheduleRetry(id);
		}
	}

	/** Apply a changed Auto preference. Off cancels automatic attempts, not healthy connections. */
	setAuto(enabled: boolean): void {
		if (!enabled) {
			this.#cancelAutomaticAttempts();
			return;
		}
		for (const runtime of this.#direct.values()) runtime.autoAttempts = 0;
		this.resume();
	}

	/**
	 * Connect one saved destination explicitly. It lifts a suppression, overrides an
	 * automatic attempt that is still in flight, and may ask for a first-use key. A
	 * second explicit attempt is ignored rather than interleaved.
	 */
	async connect(id: string): Promise<void> {
		const destination = this.#saved(id);
		if (destination === undefined) return;
		const runtime = this.#runtimeFor(id);
		this.#cancelRetry(runtime);
		if (runtime.mode === "auto") {
			this.#logActivityEnded(runtime, "superseded");
			this.#abandonAutoAttempt(runtime);
		}
		runtime.autoAttempts = 0;
		runtime.failureReason = null;
		if (this.#suppressed(destination)) {
			// Explicit Connect re-arms this destination even if the save fails; the
			// notice reports that the persisted suppression was not updated.
			this.#options.updateSaved(id, { reconnectSuppressed: false });
			this.#unsavedSuppressions.delete(id);
			this.#options.changed();
		}
		await this.#attempt(id, "explicit");
	}

	/**
	 * End one destination's connection and suppress automatic attempts until an
	 * explicit Connect. Association, trust, and history are preserved.
	 */
	disconnect(id: string): void {
		this.retire(id);
		this.#unsavedSuppressions.add(id);
		if (this.#options.updateSaved(id, { reconnectSuppressed: true })) this.#unsavedSuppressions.delete(id);
		this.#options.changed();
	}

	/** End everything one destination's own connection is doing, without suppressing it. */
	retire(id: string): void {
		const runtime = this.#direct.get(id);
		if (runtime === undefined) return;
		this.#endActivity(runtime, "user");
		// Dropping a saved socket does not retire a different connection's
		// selected stream, even if both use the same local destination handle.
		if (this.#serving(id) === runtime) this.#options.connectionLost(id);
		// Register the retirement BEFORE publishing the disconnected snapshot, so
		// an immediate close() sees the still-owned connection.
		this.#release(runtime);
		this.#options.changed();
	}

	/** Drop a destination that is no longer saved. Its connection was already retired. */
	forget(id: string): void {
		this.#direct.delete(id);
		this.#unsavedSuppressions.delete(id);
	}

	/**
	 * Cancel waits that hold no connection, before a storage repair. No suppression
	 * intent is written and saved preferences are untouched.
	 */
	cancelWaits(): void {
		for (const runtime of this.#direct.values()) {
			this.#logActivityEnded(runtime, "storage");
			this.#cancelRetry(runtime);
			runtime.epoch += 1;
			runtime.mode = null;
			if (runtime.state === "retrying") {
				runtime.state = "disconnected";
				runtime.message = null;
			}
		}
	}

	/** Latch shutdown synchronously: nothing connects, observes, or holds a lease any more. */
	latchClosed(): void {
		this.#closed = true;
	}

	/** Shutdown: retire every routed view while the routes that carry them still exist. */
	releaseRoutes(): void {
		for (const { runtime } of this.#routed.values()) this.#release(runtime);
		this.#routed.clear();
		for (const route of [...this.#routeRetries.keys()]) this.#forgetRouteRetry(route);
	}

	/**
	 * Shutdown: end every direct connection. It is repeated once in-flight work has
	 * settled, because a continuation that raced the first pass may have left one.
	 */
	stop(): void {
		// The final display state is last-observed, never fabricated current.
		for (const runtime of this.#direct.values()) this.#endActivity(runtime, "shutdown");
		for (const runtime of this.#direct.values()) this.#release(runtime);
	}

	read(): { readonly quiescent: boolean; readonly settled: boolean } {
		const runtimes = [...this.#direct.values()];
		const settled = !this.#retirementUnconfirmed && runtimes.every((runtime) => (
			runtime.viewer === null && runtime.channel === null && runtime.client === null
		));
		return {
			/** No attempt or connection owns state that a storage protection change could race. */
			quiescent: settled && runtimes.every((runtime) => runtime.abort === null
				&& runtime.state !== "connected" && runtime.state !== "connecting" && runtime.state !== "pairing"),
			/** Every direct connection was released, and every release was confirmed. */
			settled,
		};
	}

	// ------------------------------------------------------------ observations

	/** One saved destination's own connection, even while a route serves that owner. */
	savedView(id: string): DestinationView {
		return this.#describe(this.#direct.get(id) ?? newRuntime(id), this.#pin(id));
	}

	/** The connection currently serving this id, direct or routed, or null when there is none. */
	ownerView(id: string): DestinationView | null {
		const runtime = this.#serving(id);
		return runtime === undefined ? null : this.#describe(runtime, this.#ownerKey(runtime));
	}

	/** Every view opened over a route, in the order it was opened. */
	routedViews(): readonly RoutedDestinationView[] {
		return [...this.#routed.values()].map(({ route, runtime }) => Object.freeze({
			...this.#describe(runtime, this.#ownerKey(runtime)),
			label: route.label,
			via: route.via,
		}));
	}

	hasRoute(id: string): boolean {
		return this.#routed.has(id);
	}

	#describe(runtime: DestinationRuntime, key: PeerKey | null): DestinationView {
		return Object.freeze({
			id: runtime.id,
			state: runtime.state,
			message: runtime.message,
			roster: runtime.roster,
			key,
			reconnectSuppressed: this.#unsavedSuppressions.has(runtime.id)
				|| this.#saved(runtime.id)?.reconnectSuppressed === true,
			refreshing: runtime.nativeRefresh !== null,
			connected: runtime.state === "connected" && runtime.channel !== null && runtime.client !== null,
			viewer: runtime.viewer,
			peerKey: runtime.channel?.peerKey ?? null,
		});
	}

	// --------------------------------------------------------------- borrowing

	/** Borrow the connection currently serving this id, or null when none is open. */
	borrow(id: string): DestinationLease | null {
		const runtime = this.#serving(id);
		return runtime === undefined ? null : this.#lease(runtime);
	}

	#lease(runtime: DestinationRuntime): DestinationLease | null {
		const { viewer, channel, client, epoch } = runtime;
		if (runtime.state !== "connected" || channel === null || client === null) return null;
		const addressed = (): boolean => this.#serving(runtime.id) === runtime;
		const connected = (): boolean => runtime.state === "connected" && runtime.channel === channel
			&& runtime.client === client && runtime.epoch === epoch;
		const keyRefusal = (): "key-unavailable" | "key-changed" | null => {
			const key = this.#ownerKey(runtime);
			if (key === null) return "key-unavailable";
			return peerKeysEqual(key, channel.peerKey) ? null : "key-changed";
		};
		const identityRefusal = (): "identity-unavailable" | null => {
			const identity = this.#options.identity();
			return identity !== null && peerKeysEqual(identity.key, client.key) ? null : "identity-unavailable";
		};
		return Object.freeze({
			viewer,
			peerKey: channel.peerKey,
			view: () => this.#describe(runtime, this.#ownerKey(runtime)),
			observation: () => runtime.roster,
			addressed,
			connected,
			keyRefusal,
			identityRefusal,
			holds: () => !this.#closed && addressed() && connected() && runtime.viewer === viewer
				&& keyRefusal() === null && identityRefusal() === null,
			openContent: (signal: AbortSignal) => client.openContent(signal),
		});
	}

	/**
	 * Watch the automatic attempt that is already pending or in flight for this
	 * destination, or return null when there is none worth waiting for. It starts
	 * nothing, never pairs, and never re-dials.
	 */
	watchReconnect(id: string): ReconnectWatch | null {
		const runtime = this.#serving(id);
		const destination = this.#saved(id);
		if (runtime === undefined || destination === undefined || !this.#mayReconnect(runtime)) return null;
		const timer = runtime.retryTimer;
		if (timer === null && (runtime.mode !== "auto" || runtime.state === "connected")) return null;
		const key = this.#ownerKey(runtime);
		if (key === null) return null;
		// A pending attempt has not run yet, so it will take the NEXT epoch; an attempt
		// already in flight owns the current one.
		const epoch = timer === null ? runtime.epoch : runtime.epoch + 1;
		const owned = (): boolean => {
			if (!this.#mayReconnect(runtime) || runtime.mode === "explicit") return false;
			// Until the captured attempt starts, only that very same pending timer may
			// still start it. A cleared or replaced timer ends the watch.
			if (timer !== null && runtime.epoch === epoch - 1) return runtime.retryTimer === timer;
			// If the attempt fails, the epoch advances past it, and the next schedule is a
			// different attempt.
			return runtime.epoch === epoch && (runtime.mode === "auto" || runtime.state === "connected");
		};
		return Object.freeze({
			status: () => {
				const current = this.#saved(id);
				const currentKey = this.#ownerKey(runtime);
				return this.#serving(id) === runtime
					&& current !== undefined && current.host === destination.host && current.port === destination.port
					&& currentKey !== null && peerKeysEqual(key, currentKey)
					&& owned() ? "waiting" as const : "over" as const;
			},
			observation: () => runtime.roster,
			lease: () => runtime.epoch === epoch ? this.#lease(runtime) : null,
		});
	}

	/** Automatic attempts are allowed for this destination and its last failure was not terminal. */
	#mayReconnect(runtime: DestinationRuntime): boolean {
		if (this.#closed || !this.#options.mayConnect() || !this.#options.autoReconnect()) return false;
		const destination = this.#saved(runtime.id);
		return destination !== undefined && !this.#suppressed(destination) && runtime.state !== "error";
	}

	/**
	 * Ask one destination's EXISTING connected viewer for a fresh, complete roster
	 * observation so its owner re-reads (re-probes) its native catalog now (#493).
	 *
	 * It is the viewer's existing explicit resync — retire the one subscription, wait
	 * for its acknowledgement, subscribe afresh, await its first complete snapshot —
	 * bounded by that viewer's existing stop-acknowledgement, snapshot-start, and
	 * transfer deadlines. It never connects, pairs, retries, polls, or falls back, and
	 * it stores nothing: the committed snapshot becomes this destination's ordinary
	 * roster observation, which `PeerUiHost.nativeCli` already reads.
	 *
	 * Admission requires a connection whose lease holds, an owner that negotiated
	 * native availability or host observation on that channel, and no owner request
	 * outstanding on the viewer (a create of either lane or a prompted spawn above
	 * all: the owner answers it only on the subscription it was made under). While a
	 * refresh runs, every create on this destination is refused `busy`.
	 *
	 * After the await the lease and the negotiated description are re-proved. The
	 * resync's returned snapshot is never replayed over the observation: the viewer's
	 * LIVE projection must still be current on that same fresh subscription and must
	 * match what the ordinary projection listener already committed, so a newer
	 * snapshot or a terminal owner error that landed first is what stays published.
	 */
	async refreshNativeTargets(id: unknown): Promise<PeerNativeTargetsRefreshResult> {
		if (this.#closed) return { kind: "not-sent", reason: "not-ready" };
		if (typeof id !== "string" || id.length === 0) return { kind: "not-sent", reason: "invalid-request" };
		const runtime = this.#serving(id);
		const lease = runtime === undefined ? null : this.#lease(runtime);
		const viewer = lease?.viewer ?? null;
		if (runtime === undefined || lease === null || viewer === null || !lease.holds()) {
			return { kind: "not-sent", reason: "target-unavailable" };
		}
		let eligible = false;
		let outstanding: unknown;
		try {
			const nativeRefresh = viewer.supportsNative === true && viewer.supportsNativeAvailability === true;
			const observationRefresh = viewer.supportsHostObservation === true;
			eligible = (nativeRefresh || observationRefresh) && typeof viewer.resync === "function";
			outstanding = viewer.ownerRequestInFlight;
		} catch {
			return { kind: "not-sent", reason: "not-ready" };
		}
		// A configuration-only (legacy) catalog is never refreshed as if it were
		// probed, and a viewer that cannot state its outstanding work is not resynced.
		if (!eligible) return { kind: "not-sent", reason: "capability-unsupported" };
		if (typeof outstanding !== "boolean") return { kind: "not-sent", reason: "not-ready" };
		// One resync at a time: a request made meanwhile asks for exactly its result.
		if (runtime.nativeRefresh !== null) return runtime.nativeRefresh;
		if (outstanding) return { kind: "not-sent", reason: "busy" };
		const refresh = Promise.resolve().then(() => this.#resyncNativeTargets(runtime, lease, viewer));
		runtime.nativeRefresh = refresh;
		return refresh;
	}

	async #resyncNativeTargets(
		runtime: DestinationRuntime,
		lease: DestinationLease,
		viewer: RosterBridgeViewer,
	): Promise<PeerNativeTargetsRefreshResult> {
		let projection: RosterBridgeProjection | null = null;
		try {
			projection = await viewer.resync();
		} catch {
			projection = null;
		} finally {
			runtime.nativeRefresh = null;
		}
		// The destination was replaced, lost, re-pinned, or closed meanwhile: its
		// own lifecycle already describes it, and nothing here speaks for it.
		if (!lease.holds()) return { kind: "failed" };
		if (projection === null) {
			// The connection exists but its metadata view is not current; it is never
			// replaced by a fabricated empty roster. This refresh reports failure
			// rather than waiting; a later read-only roster request may be scheduled.
			const { epoch } = runtime;
			runtime.message = MESSAGE.metadataUnavailable;
			this.#options.changed();
			this.#scheduleRosterRecovery(runtime, epoch, viewer);
			return { kind: "failed" };
		}
		// The returned first snapshot is NEVER replayed: by the time this continuation
		// runs, the same viewer may already have committed a newer snapshot or an owner
		// error, and the ordinary projection listener has already applied it to this
		// destination's observation. Only the LIVE projection of the SAME fresh
		// subscription, as already committed here, can be reported.
		let nativeSupported = false;
		let live: RosterBridgeProjection;
		try {
			nativeSupported = viewer.supportsNative === true && viewer.supportsNativeAvailability === true;
			const observationSupported = viewer.supportsHostObservation === true;
			live = viewer.projection;
			if (!nativeSupported && !observationSupported) return { kind: "failed" };
		} catch {
			return { kind: "failed" };
		}
		const roster = runtime.roster;
		if (live.state !== "current"
			|| live.subscriptionId === null
			|| live.subscriptionId !== projection.subscriptionId
			|| live.hostRunId === null
			|| roster.state !== "current"
			|| roster.rows === null
			|| roster.hostRunId !== live.hostRunId
			|| (nativeSupported && roster.nativeCliTargets === null)) {
			return { kind: "failed" };
		}
		// A complete fresh observation retires an earlier refresh's own unavailability
		// notice; any other message belongs to its own lifecycle and is left alone.
		if (runtime.message === MESSAGE.metadataUnavailable) {
			runtime.message = null;
			this.#options.changed();
		}
		return { kind: "refreshed", hostRunId: live.hostRunId };
	}

	// ------------------------------------------------------------ saved facts

	#saved(id: string): PeerDestination | undefined {
		return this.#options.saved()?.find((destination) => destination.id === id);
	}

	#suppressed(destination: PeerDestination): boolean {
		return destination.reconnectSuppressed || this.#unsavedSuppressions.has(destination.id);
	}

	#pin(id: string): PeerKey | null {
		try {
			return this.#options.remembered(id)?.read() ?? null;
		} catch {
			return null;
		}
	}

	#runtimeFor(id: string): DestinationRuntime {
		const existing = this.#direct.get(id);
		if (existing !== undefined) return existing;
		const runtime = newRuntime(id);
		this.#direct.set(id, runtime);
		return runtime;
	}

	#serving(id: string): DestinationRuntime | undefined {
		return this.#routed.get(id)?.runtime ?? this.#direct.get(id);
	}

	/** The route carrying this exact runtime, or null for a direct or replaced one. */
	#routeOf(runtime: DestinationRuntime): PeerRoute | null {
		const routed = this.#routed.get(runtime.id);
		return routed?.runtime === runtime ? routed.route : null;
	}

	/** A direct runtime displaced by a route, or a route no longer offered, has no key. */
	#ownerKey(runtime: DestinationRuntime): PeerKey | null {
		const active = this.#routed.get(runtime.id);
		if (active === undefined) return this.#pin(runtime.id);
		if (active.runtime !== runtime || !this.#options.routes().includes(active.route)) return null;
		return active.route.key;
	}

	// ------------------------------------------------------- automatic attempts

	#retryDelay(attempts: number): number {
		// Saturate the index, not the number of retries.
		return this.#retryDelaysMs[Math.min(attempts, this.#retryDelaysMs.length - 1)] as number;
	}

	#autoEligible(id: string): boolean {
		if (this.#closed || !this.#options.mayConnect() || !this.#options.autoReconnect()) return false;
		const destination = this.#saved(id);
		if (destination === undefined || !destination.previouslyConnected || this.#suppressed(destination)) return false;
		const runtime = this.#direct.get(id);
		if (runtime !== undefined) {
			// A terminal authorization/identity failure is never retried in the
			// background; only an explicit Connect may try it again.
			if (runtime.state === "connected" || runtime.state === "error") return false;
			if (runtime.retryTimer !== null) return false;
			// Re-enabling Auto must not queue a timer alongside an in-flight attempt.
			if (runtime.mode !== null) return false;
		}
		return this.#options.identity() !== null && this.#pin(id) !== null;
	}

	#scheduleRetry(id: string): void {
		const runtime = this.#direct.get(id);
		if (runtime === undefined || !this.#autoEligible(id)) return;
		const delay = this.#retryDelay(runtime.autoAttempts);
		runtime.autoAttempts += 1;
		logApplicationEvent({
			event: "network.recovery", level: runtime.autoAttempts === 1 ? "info" : "debug", outcome: "deferred",
			reason: "retry", ...this.#rosterIds(runtime), correlationId: this.#interruptionId(runtime),
			attempt: runtime.autoAttempts, retryAfterMs: delay,
		});
		runtime.state = "retrying";
		runtime.message = MESSAGE.reconnecting;
		runtime.retryTimer = this.#schedule(() => {
			runtime.retryTimer = null;
			void this.#runAutoAttempt(id).catch(() => undefined);
		}, delay);
		this.#options.changed();
	}

	async #runAutoAttempt(id: string): Promise<void> {
		if (this.#closed) return;
		const runtime = this.#direct.get(id);
		if (runtime === undefined) return;
		if (!this.#autoEligible(id)) {
			if (runtime.state === "retrying") {
				runtime.state = "disconnected";
				runtime.message = null;
				this.#options.changed();
			}
			return;
		}
		await this.#attempt(id, "auto");
	}

	#cancelRetry(runtime: DestinationRuntime): void {
		runtime.retryTimer?.cancel();
		runtime.retryTimer = null;
	}

	/** Abort an automatic attempt that has not connected yet; its late completion publishes nothing. */
	#abandonAutoAttempt(runtime: DestinationRuntime): void {
		runtime.epoch += 1;
		const abort = runtime.abort;
		runtime.abort = null;
		abort?.abort();
		const client = runtime.client;
		runtime.client = null;
		client?.dispose();
		runtime.mode = null;
		runtime.state = "disconnected";
		runtime.message = null;
	}

	#cancelAutomaticAttempts(): void {
		for (const runtime of this.#direct.values()) {
			// A healthy or explicit connection continues; only automatic work ends here.
			if (runtime.retryTimer !== null || runtime.mode === "auto") this.#logActivityEnded(runtime, "disabled");
			this.#cancelRetry(runtime);
			if (runtime.mode === "auto" && runtime.state !== "connected") {
				this.#abandonAutoAttempt(runtime);
			} else if (runtime.state === "retrying") {
				// A healthy connected session is never canceled by Auto off.
				runtime.state = "disconnected";
				runtime.message = null;
			}
		}
		this.#options.changed();
	}

	// -------------------------------------------------------------- connection

	async #attempt(id: string, mode: "explicit" | "auto"): Promise<void> {
		if (this.#closed || !this.#options.mayConnect()) return;
		const destination = this.#saved(id);
		if (destination === undefined) return;
		const runtime = this.#runtimeFor(id);
		if (runtime.mode !== null || runtime.state === "connected") return;

		const epoch = ++runtime.epoch;
		const abort = new AbortController();
		runtime.abort = abort;
		runtime.mode = mode;
		runtime.state = "connecting";
		runtime.message = mode === "auto" ? MESSAGE.reconnecting : MESSAGE.connecting;
		runtime.activeSince = performance.now();
		this.#logConnection(runtime, {
			level: mode === "auto" ? "debug" : "info", outcome: "started", reason: mode === "auto" ? "retry" : "user",
		});
		this.#options.changed();

		let transport: OwnerTransport | null = null;
		let connected = false;
		try {
			let identity = this.#options.identity();
			if (identity === null) {
				if (mode === "auto") {
					// Automatic recovery never creates an identity.
					this.#logConnection(runtime, { level: "warn", outcome: "skipped", reason: "missing" });
					runtime.mode = null;
					runtime.abort = null;
					runtime.state = "disconnected";
					runtime.message = null;
					this.#options.changed();
					return;
				}
				identity = await this.#options.ensureIdentity();
				if (identity === null) {
					this.#failAttempt(runtime, epoch, IDENTITY_UNAVAILABLE);
					return;
				}
				if (runtime.epoch !== epoch || this.#closed) return;
			}

			const remembered = this.#options.remembered(id);
			if (remembered === null) {
				this.#failAttempt(runtime, epoch, IDENTITY_UNAVAILABLE);
				return;
			}
			const client = this.#options.createClient({
				identity,
				// The transport replaces a pin-write failure with its own fixed error, so
				// the ORIGINAL refusal's sanitized diagnostic is recorded here, at the
				// write itself, before it is rethrown unchanged.
				remembered: {
					read: () => remembered.read(),
					write: (key: PeerKey) => {
						try {
							remembered.write(key);
						} catch (error) {
							this.#options.storageRefused(error);
							throw error;
						}
					},
					clear: () => remembered.clear(),
				},
				onServerKey: mode === "auto"
					// Background recovery never prompts for an unknown key.
					? () => "reject" as const
					: (prompt) => this.#requestServerKeyApproval(runtime, epoch, prompt),
			});
			transport = {
				key: client.key,
				openContent: (signal) => this.#dialContent(id, client, signal),
				dispose: () => client.dispose(),
			};
			runtime.client = transport;

			if (mode === "explicit") {
				runtime.state = "pairing";
				runtime.message = this.#pin(id) === null ? MESSAGE.pairing : MESSAGE.connecting;
				this.#options.changed();
				const paired = await client.pair({
					host: destination.host,
					port: destination.port,
					signal: abort.signal,
				});
				if (runtime.epoch !== epoch || this.#closed) return;
				if (!paired.ok) {
					this.#failAttempt(runtime, epoch, pairFailure(paired));
					return;
				}
			}

			runtime.state = "connecting";
			runtime.message = MESSAGE.connecting;
			this.#options.changed();
			let channel = await client.connectApp({
				routes: true,
				messaging: true,
				host: destination.host,
				port: destination.port,
				signal: abort.signal,
			});
			channel = this.#options.attachTransport(channel);
			const wrapChannel = this.#options.wrapChannel;
			if (wrapChannel !== undefined) {
				try {
					channel = wrapChannel(channel);
				} catch {
					try {
						await channel.close();
					} catch {
						// Already gone.
					}
					throw peerError("APP_REFUSED");
				}
			}
			if (runtime.epoch !== epoch || this.#closed) {
				try {
					await channel.close();
				} catch {
					// Already gone.
				}
				return;
			}

			// Only an authenticated service connection counts as history.
			connected = true;
			runtime.channel = channel;
			this.#logConnection(runtime, {
				outcome: "connected", previous: "pending", current: "connected",
				reason: mode === "auto" ? "reconnected" : "user", durationMs: performance.now() - runtime.activeSince,
			});
			runtime.activeSince = performance.now();
			runtime.failureReason = null;
			runtime.client = transport;
			runtime.abort = null;
			runtime.mode = null;
			runtime.state = "connected";
			runtime.message = null;
			runtime.autoAttempts = 0;
			runtime.recoveryAttempts = 0;
			runtime.roster = NEVER_OBSERVED;
			// Successful-connection history is real state even when the save fails, so
			// this session's Auto eligibility stays truthful; the notice reports it.
			if (this.#saved(id)?.previouslyConnected === false) {
				this.#options.updateSaved(id, { previouslyConnected: true });
			}
			this.#options.changed();
			this.#watchChannel(runtime, epoch, channel);
			await this.#startViewer(runtime, epoch, channel);
		} catch (error) {
			if (runtime.epoch !== epoch || this.#closed) return;
			// A trust-store refusal during pinning keeps its sanitized diagnostic;
			// any error without one records nothing here.
			this.#options.storageRefused(error);
			this.#failAttempt(runtime, epoch, describePeerFailure(error));
		} finally {
			if (!connected && transport !== null) {
				transport.dispose();
				if (runtime.client === transport) runtime.client = null;
			}
			if (runtime.epoch === epoch) {
				runtime.mode = null;
				if (!connected) runtime.abort = null;
			}
			this.#options.consents.releaseAttempt(id, epoch);
			if (!connected) this.#options.attemptReleased();
		}
	}

	#requestServerKeyApproval(
		runtime: DestinationRuntime,
		epoch: number,
		prompt: PeerServerKeyPrompt,
	): Promise<PeerServerKeyDecision> {
		if (this.#closed || runtime.epoch !== epoch) return Promise.resolve("cancel");
		return this.#options.consents.requestServerKey(runtime.id, epoch, prompt, {
			destinationLabel: (id) => this.#saved(id)?.label,
			live: () => !this.#closed && runtime.epoch === epoch && runtime.mode !== null,
		});
	}

	/**
	 * The borrowed destination client only. This per-connection approver rejects, so
	 * a missing or changed key fails closed instead of prompting, pairing, creating
	 * an identity, replacing a pin, or connecting anything new.
	 */
	#dialContent(id: string, client: DestinationClient, signal: AbortSignal): Promise<PeerByteChannel> {
		const destination = this.#saved(id);
		if (destination === undefined) throw peerError("APP_REFUSED");
		return client.connectApp({
			host: destination.host,
			port: destination.port,
			lane: "content",
			approveServerKey: () => "reject" as const,
			signal,
		});
	}

	/**
	 * Settle one failed attempt. A network loss is eligible for the owned Auto
	 * schedule (never for an unpaired or suppressed destination); a terminal
	 * authorization/identity failure is reported and never retried in the
	 * background.
	 */
	#failAttempt(runtime: DestinationRuntime, epoch: number, failure: PeerFailure): void {
		if (runtime.epoch !== epoch || this.#closed) return;
		// A host that stays away fails the same way every retry: report it once.
		this.#logConnection(runtime, {
			level: failure.terminal || runtime.failureReason !== failure.reason ? "warn" : "debug",
			outcome: "failed", current: failure.terminal ? "error" : "disconnected", reason: failure.reason,
			durationMs: performance.now() - runtime.activeSince,
		});
		runtime.failureReason = failure.reason;
		runtime.mode = null;
		runtime.abort = null;
		runtime.state = failure.terminal ? "error" : "disconnected";
		runtime.message = failure.message;
		if (!failure.terminal) this.#scheduleRetry(runtime.id);
		this.#options.changed();
	}

	#watchChannel(runtime: DestinationRuntime, epoch: number, channel: PeerByteChannel): void {
		void channel.closed.then(
			(info) => this.#handleUnexpectedLoss(runtime, epoch, channelCloseReason(info)),
			() => this.#handleUnexpectedLoss(runtime, epoch, "other"),
		);
	}

	#handleUnexpectedLoss(runtime: DestinationRuntime, epoch: number, reason: NetworkEventReason): void {
		if (runtime.epoch !== epoch || this.#closed) return;
		this.#logActivityEnded(runtime, reason, "warn");
		runtime.epoch += 1;
		this.#cancelRetry(runtime);
		runtime.abort = null;
		runtime.mode = null;
		runtime.state = "disconnected";
		runtime.message = MESSAGE.connectionLost;
		this.#markRosterStale(runtime, reason);
		if (this.#serving(runtime.id) === runtime) this.#options.connectionLost(runtime.id);
		this.#release(runtime);
		this.#options.changed();
		this.#scheduleRetry(runtime.id);
	}

	/** Deliberately end whatever this runtime is doing, keeping its last observation as stale. */
	#endActivity(runtime: DestinationRuntime, reason: "user" | "shutdown"): void {
		this.#logActivityEnded(runtime, reason);
		runtime.epoch += 1;
		this.#cancelRetry(runtime);
		const abort = runtime.abort;
		runtime.abort = null;
		abort?.abort();
		runtime.mode = null;
		runtime.state = "disconnected";
		runtime.message = null;
		this.#markRosterStale(runtime, reason);
	}

	/**
	 * Release one runtime's local network resources as tracked work: the viewer is
	 * stopped and the channel closed CONCURRENTLY (never waiting for a remote
	 * unsubscribe acknowledgement first), and any unconfirmed settlement is retained
	 * so shutdown rejects instead of fabricating success.
	 */
	#release(runtime: DestinationRuntime): void {
		const { viewer, channel, client } = runtime;
		runtime.viewer = null;
		runtime.channel = null;
		runtime.client = null;
		runtime.recoveryTimer?.cancel();
		runtime.recoveryTimer = null;
		if (viewer === null && channel === null && client === null) return;
		this.#options.trackRetirement((async () => {
			try {
				const results = await Promise.allSettled([
					...(viewer === null ? [] : [viewer.stop()]),
					...(channel === null ? [] : [channel.close()]),
				]);
				if (results.some((result) => result.status === "rejected")) this.#retirementUnconfirmed = true;
			} catch {
				this.#retirementUnconfirmed = true;
			} finally {
				try {
					client?.dispose();
				} catch {
					this.#retirementUnconfirmed = true;
				}
			}
		})());
	}

	// ----------------------------------------------------------- routed views

	/** Back off one route after a stream that never completed a snapshot. */
	#deferRoute(route: PeerRoute): void {
		const retry = this.#routeRetries.get(route) ?? { attempts: 0, timer: null };
		this.#routeRetries.set(route, retry);
		retry.timer?.cancel();
		const delay = this.#retryDelay(retry.attempts);
		retry.attempts += 1;
		const owner = route.key.keyId;
		logApplicationEvent({
			event: "network.recovery", level: retry.attempts === 1 ? "info" : "debug", outcome: "deferred", reason: "retry",
			ownerId: owner, peerId: (route.via ?? route.key).keyId, relayId: route.via?.keyId,
			correlationId: this.#interruptions.get(owner)?.id, attempt: retry.attempts, retryAfterMs: delay,
		});
		retry.timer = this.#schedule(() => {
			retry.timer = null;
			if (this.#routeRetries.get(route) === retry) this.#options.changed();
		}, delay);
	}

	#forgetRouteRetry(route: PeerRoute): void {
		this.#routeRetries.get(route)?.timer?.cancel();
		this.#routeRetries.delete(route);
	}

	/**
	 * Match the open routed views to the routes offered now. A host whose own
	 * connection shows a current roster is never shown over a route as well. Called
	 * immediately before each snapshot is built.
	 */
	reconcileRoutes(): void {
		const identity = this.#options.identity();
		const destinations = this.#options.saved();
		const offered = this.#options.routes();
		for (const route of [...this.#routeRetries.keys()]) {
			if (!offered.includes(route)) this.#forgetRouteRetry(route);
		}
		const deferred = (route: PeerRoute): boolean => (this.#routeRetries.get(route)?.timer ?? null) !== null;
		const candidates = identity === null || destinations === null
			? new Map<string, PeerRoute>()
			: this.#preferredRoutes(offered, identity.key);
		const saved = new Map<string, string>();
		for (const destination of destinations ?? []) {
			const key = this.#pin(destination.id)?.keyId;
			if (!key) continue;
			if (!saved.has(key)) saved.set(key, destination.id);
			const direct = this.#direct.get(destination.id);
			// A direct resync can briefly expose a stale/never projection. Keep that
			// projection instead of switching to a relay route and changing the host identity.
			if (direct?.state === "connected"
				&& (direct.roster.state === "current" || direct.nativeRefresh !== null)) candidates.delete(key);
		}
		// A saved destination already owns its slot, even when reached via
		// another peer. Keep existing unsaved routes only while they fit.
		let free = MAX_PEER_DESTINATIONS - (destinations?.length ?? 0);
		for (const [id, { runtime, route }] of this.#routed) {
			const key = route.key.keyId;
			if (identity && candidates.get(key) === route && (saved.get(key) ?? id) === id
				&& (saved.has(key) || (free > 0 && !this.#saved(id)))) {
				candidates.delete(key);
				// While a retry waits, keep the last rows as stale. A runtime that
				// never had any gives way to the saved destination's own view.
				const opened = runtime.channel !== null
					|| (deferred(route) ? runtime.roster.rows !== null : this.#openRoute(route, runtime, identity.key));
				if (!opened) {
					this.#routed.delete(id);
					continue;
				}
				if (!saved.has(key)) free--;
				continue;
			}
			this.#noteRosterLost(runtime, "route-change");
			this.#routed.delete(id);
			this.#endRoutedView(runtime);
		}
		if (!identity) return;
		for (const [key, route] of candidates) {
			if (deferred(route) || (!saved.has(key) && free <= 0)) continue;
			const id = saved.get(key) ?? routedPeerHostId(peerHandleFor(key));
			if (this.#routed.has(id) || (!saved.has(key) && this.#saved(id))) continue;
			if (!this.#openRoute(route, newRuntime(id), identity.key)) continue;
			if (!saved.has(key)) free--;
		}
	}

	/** The one route to use for each offered owner other than this host. */
	#preferredRoutes(offered: readonly PeerRoute[], ownKey: PeerKey): Map<string, PeerRoute> {
		const preferred = new Map<string, PeerRoute>();
		for (const route of offered) {
			const key = route.key.keyId;
			if (key === ownKey.keyId) continue;
			const other = preferred.get(key);
			// A route still recovering never displaces a working one.
			const failing = this.#routeRetries.has(route);
			const otherFailing = other !== undefined && this.#routeRetries.has(other);
			if (!other || (otherFailing && !failing)
				|| (otherFailing === failing && other.via && !route.via)) preferred.set(key, route);
		}
		return preferred;
	}

	#openRoute(route: PeerRoute, runtime: DestinationRuntime, localKey: PeerKey): boolean {
		const id = runtime.id;
		let channel: PeerByteChannel;
		try {
			channel = route.open("app");
			this.#unopenableRoutes.delete(route);
		} catch (error) {
			if (!this.#unopenableRoutes.has(route)) {
				this.#unopenableRoutes.add(route);
				logApplicationEvent({
					event: "network.route", level: "warn", outcome: "failed", reason: transportFailureReason(error),
					current: "unavailable", ownerId: route.key.keyId, peerId: (route.via ?? route.key).keyId,
					relayId: route.via?.keyId, parentId: id,
				});
			}
			return false;
		}
		runtime.state = "connected";
		runtime.message = null;
		runtime.recoveryAttempts = 0;
		runtime.channel = channel;
		runtime.client = {
			key: localKey,
			dispose: () => undefined,
			openContent: () => {
				if (this.#ownerKey(runtime) !== route.key) throw peerError("APP_REFUSED");
				return route.open("content");
			},
		};
		this.#routed.set(id, { route, runtime });
		const lost = (info?: PeerChannelClose): void => {
			if (runtime.channel !== channel || this.#routeOf(runtime) === null) return;
			// A stalled refresh can mark the roster stale before closing.
			// Only this viewer's own completed snapshot qualifies for an
			// immediate replacement; anything else waits for its backoff.
			const projection = runtime.viewer?.projection;
			const unobserved = !projection || projection.revision === null;
			this.#markRosterStale(runtime, channelCloseReason(info));
			if (unobserved) this.#deferRoute(route);
			this.#endRoutedView(runtime);
			this.#options.changed();
		};
		void channel.closed.then(lost, () => lost());
		this.#options.trackWork(this.#startViewer(runtime, runtime.epoch, channel));
		return true;
	}

	#endRoutedView(runtime: DestinationRuntime): void {
		runtime.epoch += 1;
		runtime.state = "disconnected";
		this.#options.connectionLost(runtime.id);
		this.#release(runtime);
	}

	// ---------------------------------------------------------- roster viewer

	async #startViewer(runtime: DestinationRuntime, epoch: number, channel: PeerByteChannel): Promise<void> {
		let viewer: RosterBridgeViewer;
		// The exact viewer a policy description may come from; assigned right after
		// attach, before any frame can be handled.
		let boundViewer: RosterBridgeViewer | null = null;
		// The owner's described Saved or Review-settings policy changed on ONE exact
		// viewer. Only that viewer, while it is still the current one of the same runtime
		// and epoch, may publish: a callback from a retired viewer can never describe a
		// replacement connection (A -> B -> A included). Snapshots read the description
		// live, so this only republishes; it never refreshes the roster, resubscribes,
		// reconnects, or replays a request. That is how an owner's opt-out reaches an
		// already-connected viewer without a reconnection.
		const policyChanged = (): void => {
			if (boundViewer === null || this.#closed) return;
			if (runtime.epoch !== epoch || runtime.viewer !== boundViewer) return;
			if (this.#serving(runtime.id) !== runtime) return;
			this.#options.changed();
		};
		try {
			viewer = this.#options.attachViewer({
				channel,
				// This side knows the rowless create exchange and says so explicitly. It is
				// not part of the viewer's default offers, so nothing about the existing lane
				// changes for a caller that never asks, and the owner still acknowledges it
				// only when it really holds a create provider. Saved is offered after it
				// ONLY with the explicit requester opt-in; without it the offer is
				// byte-for-byte the previous one. The roster-slot offer (#477) is
				// read-only presentation metadata: it lets an owner state the durable
				// roster slot it already holds for a row, so a viewer can match a
				// remote row's placement across owners. It grants nothing, routes
				// nothing, and changes no row identity; an owner that does not
				// acknowledge the offer sends the unchanged pre-#477 rows.
				// Rename is offered independently on this same lane because this
				// implementation knows the exchange and holds the controller; that
				// owner still acknowledges it only when it really holds a rename
				// provider, so an owner without one keeps its exact previous
				// capability set. Each optional lane is offered once.
				capabilities: [
					ROSTER_BRIDGE_ROSTER_SLOT_CAPABILITY,
					ROSTER_BRIDGE_RENAME_CAPABILITY,
					// The native lane is offered on this same lane because this
					// implementation knows the catalog, the typed row identity, and the
					// native create exchange and holds the controller. That is a statement
					// about THIS side only: an owner acknowledges it solely when it really
					// holds both a native create provider and an explicit target catalog, so
					// an owner without one keeps its exact previous capability set and this
					// viewer sees the unchanged legacy snapshot shape.
					ROSTER_BRIDGE_NATIVE_CAPABILITY,
					// Native AVAILABILITY is a description of that catalog, offered because
					// this side can tell a freshly probed catalog from a configuration-only
					// one. An owner acknowledges it only beside the native lane and only when
					// it explicitly declared fresh probing; it grants nothing either way.
					ROSTER_BRIDGE_NATIVE_AVAILABILITY_CAPABILITY,
					// Exact Codex rename is a separate optional exchange. Never offer the
					// retired caption-write lane, even to an older owner.
					ROSTER_BRIDGE_NATIVE_NAME_CAPABILITY,
					// The native STATUS APPLICABILITY lane is offered on its own for the same
					// reason: this implementation decodes the optional row field and renders it
					// through the same shared card classification. It is a statement about THIS side
					// only — an owner acknowledges it solely when it can answer honestly, and an
					// owner that never declares anything keeps sending the exact rows it sent before.
					ROSTER_BRIDGE_NATIVE_STATUS_CAPABILITY,
					// #822: this side decodes the optional per-row callback-delivery state and
					// draws it on the card; an owner that never acknowledges it keeps sending
					// the exact rows it sent before.
					ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY,
					// #1060: this side also draws that state's `paused`. An owner that never
					// acknowledges it keeps sending a pause as `degraded`.
					ROSTER_BRIDGE_CALLBACK_PAUSE_CAPABILITY,
					// Destination workspace creation is offered because this side knows the
					// optional request field. An owner acknowledges it only with its explicit
					// declaration and beside a creation lane; otherwise this side never sends
					// a creation request and every create keeps its legacy bytes.
					ROSTER_BRIDGE_CREATE_WORKSPACE_CAPABILITY,
					ROSTER_BRIDGE_CREATE_WORKSPACE_RESULT_CAPABILITY,
					// The Git clone destination rides the same creation field; an owner
					// acknowledges it only with its own clone declaration and beside
					// workspace creation. This is the last identifier that fits the legacy
					// 16-capability hello bound together with the required one and Close, so
					// the viewer offers recovery (#922) and the callback pause (#1060) in the
					// hello's minor instead.
					ROSTER_BRIDGE_CLONE_WORKSPACE_CAPABILITY,
					ROSTER_BRIDGE_RECOVER_CAPABILITY,
					// Owner machine observations are read-only descriptions, independent
					// of the native lane. The owner acknowledges this only when Main
					// supplied its own reader; no viewer-derived value is substituted.
					ROSTER_BRIDGE_HOST_OBSERVATION_CAPABILITY,
					// The Review-settings lane is offered on its own for the same reason Rename
					// is: this implementation knows that exchange and its coordinator holds the two
					// methods. It is a statement about THIS side only — an owner acknowledges it
					// solely when it really holds a load/save provider AND a live remote opt-in, so
					// an owner without one keeps its exact previous capability set and is asked
					// nothing it cannot answer.
					ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY,
					...(this.#options.savedViewer
						? [ROSTER_BRIDGE_CREATE_CAPABILITY, ROSTER_BRIDGE_SAVED_CAPABILITY, ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY]
						: [ROSTER_BRIDGE_CREATE_CAPABILITY, ROSTER_BRIDGE_SESSION_SPAWN_CAPABILITY]),
				],
				onProjection: (projection) => this.#onProjection(runtime, epoch, projection, boundViewer),
				...(this.#options.savedViewer ? { onSavedPolicy: policyChanged } : {}),
				onReviewSettingsPolicy: policyChanged,
			});
			boundViewer = viewer;
		} catch (error) {
			if (runtime.epoch === epoch) {
				this.#logViewerRefused(runtime, transportFailureReason(error));
				runtime.message = MESSAGE.metadataUnavailable;
				this.#options.changed();
			}
			return;
		}
		if (runtime.epoch !== epoch || this.#closed) {
			void viewer.stop().catch(() => undefined);
			return;
		}
		runtime.viewer = viewer;
		let accepted = false;
		try {
			await viewer.hello;
			accepted = true;
			if (runtime.epoch !== epoch || this.#closed) return;
			const projection = await viewer.subscribe();
			if (runtime.epoch !== epoch || this.#closed) return;
			this.#onProjection(runtime, epoch, projection, viewer);
		} catch (error) {
			if (runtime.epoch !== epoch || this.#closed) return;
			// The authenticated connection still exists; only its metadata view is
			// not current, and it is never replaced by a fabricated empty roster.
			runtime.message = MESSAGE.metadataUnavailable;
			this.#options.changed();
			if (accepted) {
				this.#scheduleRosterRecovery(runtime, epoch, viewer);
				return;
			}
			this.#logViewerRefused(runtime, isRosterBridgeViewerError(error) ? viewerFailureReason(error.code) : "error");
			if (this.#routeOf(runtime) !== null && isRosterBridgeViewerError(error)
				&& (error.code === "timeout" || error.code === "send-failed")) {
				// An unanswered hello cannot be repeated on the same stream. End only
				// this virtual one; its loss puts the route on its backoff. A direct
				// roster shares its connection with everything else and is left alone.
				void channel.close().catch(() => undefined);
			}
		}
	}

	/**
	 * A roster can stop being current while its channel stays open: the owner
	 * ended the subscription, or a transfer timed out. No close event follows, so
	 * ask that same viewer for a fresh subscription on the reconnect backoff.
	 * Read-only: it opens no connection and replays no owner request.
	 */
	#scheduleRosterRecovery(runtime: DestinationRuntime, epoch: number, viewer: RosterBridgeViewer): void {
		if (this.#closed || runtime.epoch !== epoch || runtime.viewer !== viewer) return;
		if (runtime.recoveryTimer !== null) return;
		const { state, reason } = viewer.projection;
		// A refused grant is final here, and a closing channel has its own recovery.
		if (state === "current" || reason === "authorization-refused" || reason === "channel-closed") return;
		runtime.recoveryTimer = this.#schedule(() => {
			runtime.recoveryTimer = null;
			void this.#recoverRoster(runtime, epoch, viewer);
		}, this.#retryDelay(runtime.recoveryAttempts));
	}

	async #recoverRoster(runtime: DestinationRuntime, epoch: number, viewer: RosterBridgeViewer): Promise<void> {
		if (this.#closed || runtime.epoch !== epoch || runtime.viewer !== viewer) return;
		// A live subscription is already current or reports its own failure.
		if (viewer.subscriptionId !== null) return;
		// The owner may answer an outstanding request only on its own subscription.
		// Waiting for one is not an attempt and does not lengthen the delay.
		if (viewer.ownerRequestInFlight !== true && runtime.nativeRefresh === null) {
			runtime.recoveryAttempts += 1;
			logApplicationEvent({
				event: "network.recovery", level: runtime.recoveryAttempts === 1 ? "info" : "debug", outcome: "started",
				reason: "refresh", ...this.#rosterIds(runtime), correlationId: this.#interruptionId(runtime),
				attempt: runtime.recoveryAttempts,
			});
			try {
				await viewer.resync();
				return;
			} catch {
				// Still not current: wait for the next delay.
			}
		}
		this.#scheduleRosterRecovery(runtime, epoch, viewer);
	}

	#onProjection(
		runtime: DestinationRuntime,
		epoch: number,
		projection: RosterBridgeProjection,
		viewer: RosterBridgeViewer | null,
	): void {
		if (runtime.epoch !== epoch || this.#closed) return;
		// A stale projection without a completed observation (a refused or timed
		// out handshake, a failed transfer before any snapshot) carries rows=[] and
		// no revision. That is "never observed", never a last-observed empty
		// roster; an empty [] only becomes a real observation after a validated
		// complete snapshot.
		const observed = projection.revision !== null && projection.hostRunId !== null;
		if (!observed) {
			// The replacement viewer starts empty. Keep the last observation
			// stale until this same route supplies a complete new snapshot.
			if (runtime.roster.state === "stale" && this.#routeOf(runtime) !== null) return;
			runtime.roster = NEVER_OBSERVED;
		} else {
			if (projection.state !== "current") this.#noteRosterLost(runtime, stalenessReason(projection.reason));
			runtime.roster = Object.freeze({
				state: projection.state === "current" ? "current" : "stale",
				rows: copyRoster(projection.rows),
				// The owner run identity is a load-bearing fact, not decoration: the one
				// selected content stream is fenced against this exact value, so a new
				// owner run can never be mistaken for the run the operator selected.
				hostRunId: projection.hostRunId,
				// The owner's advertised native catalog commits with this same complete
				// observation. A stale projection keeps it only as a last-observed fact,
				// and it is never usable: only a `current` observation is offered or
				// addressed. Nothing is invented, cached across runs, or defaulted.
				nativeCliTargets: copyNativeTargets(projection.nativeCliTargets),
				// Owner-supplied machine facts commit with this same complete snapshot;
				// no viewer-derived or cached value is substituted for them.
				hostObservation: copyHostObservation(projection.hostObservation),
				// Negotiated once per channel, so it commits with the rows this exact
				// viewer observed and stays true of them after they go stale.
				backendReported: viewer?.supportsNative === true,
			});
			if (projection.state === "current") {
				this.#noteRosterCurrent(runtime, projection.revision);
				runtime.recoveryTimer?.cancel();
				runtime.recoveryTimer = null;
				runtime.recoveryAttempts = 0;
				const route = this.#routeOf(runtime);
				if (route !== null) this.#forgetRouteRetry(route);
				if (runtime.message === MESSAGE.metadataUnavailable) runtime.message = null;
			} else if (viewer !== null && projection.reason !== "stopped") {
				// "stopped" is this side's own resync or teardown in progress.
				this.#scheduleRosterRecovery(runtime, epoch, viewer);
			}
		}
		this.#options.changed();
		if (this.#serving(runtime.id) === runtime) this.#options.observationChanged(runtime.id);
	}

	/** Last-observed rows and owner run are kept as stale, never as current. */
	#markRosterStale(runtime: DestinationRuntime, reason: NetworkEventReason): void {
		this.#noteRosterLost(runtime, reason);
		const { rows, hostRunId, backendReported } = runtime.roster;
		// A stale observation never keeps a usable native catalog: its targets belong
		// to the run that published them, so they drop here rather than surviving a
		// disconnect, resync, or run replacement as selectable choices.
		runtime.roster = rows === null
			? NEVER_OBSERVED
			: Object.freeze({ state: "stale", rows, hostRunId, nativeCliTargets: null, backendReported });
	}

	// ------------------------------------------------------------------ events

	/** `ownerId` is the host whose sessions are viewed; `peerId` is the other end of the link used. */
	#rosterIds(runtime: DestinationRuntime): Omit<ApplicationEvent, "event"> {
		const route = this.#routeOf(runtime);
		const ownerId = (route?.key ?? runtime.channel?.peerKey ?? this.#pin(runtime.id))?.keyId;
		return {
			ownerId, peerId: route?.via?.keyId ?? ownerId, relayId: route?.via?.keyId,
			parentId: runtime.id,
			// A last-observed run may already be replaced, so it never labels later work.
			hostRunId: runtime.roster.state === "current" ? runtime.roster.hostRunId ?? undefined : undefined,
		};
	}

	#interruptionId(runtime: DestinationRuntime): string | undefined {
		return this.#interruptions.get(this.#rosterIds(runtime).ownerId ?? "")?.id;
	}

	/** Every record of one attempt and the connection it opened shares one id. */
	#logConnection(runtime: DestinationRuntime, event: Omit<ApplicationEvent, "event">): void {
		logApplicationEvent({
			event: "network.connection", ...this.#rosterIds(runtime), attempt: runtime.autoAttempts,
			correlationId: `${this.#lifecycleId}:${runtime.id}:${runtime.epoch}`, ...event,
		});
	}

	/** Call before the epoch advances: it reports what that epoch was still doing. */
	#logActivityEnded(runtime: DestinationRuntime, reason: NetworkEventReason, level: ApplicationLevel = "info"): void {
		if (runtime.state === "connected") {
			this.#logConnection(runtime, {
				level, outcome: "disconnected", previous: "connected", current: "disconnected", reason,
				durationMs: performance.now() - runtime.activeSince,
			});
		} else if (runtime.mode !== null) {
			this.#logConnection(runtime, {
				level, outcome: "cancelled", current: "disconnected", reason, durationMs: performance.now() - runtime.activeSince,
			});
		} else if (runtime.retryTimer !== null) {
			logApplicationEvent({
				event: "network.recovery", level, outcome: "cancelled", reason, ...this.#rosterIds(runtime),
				correlationId: this.#interruptionId(runtime), attempt: runtime.autoAttempts,
			});
		}
	}

	#logViewerRefused(runtime: DestinationRuntime, reason: NetworkEventReason): void {
		const route = this.#routeOf(runtime);
		const retrying = route !== null && this.#routeRetries.has(route);
		logApplicationEvent({
			event: "network.roster", level: retrying ? "debug" : "warn", outcome: "failed", reason, ...this.#rosterIds(runtime),
		});
	}

	/** Call before the roster or its route changes. Another current route keeps the owner current. */
	#noteRosterLost(runtime: DestinationRuntime, reason: NetworkEventReason): void {
		const ids = this.#rosterIds(runtime);
		const ownerId = ids.ownerId;
		if (ownerId === undefined) return;
		const earlier = this.#interruptions.get(ownerId);
		if (earlier) {
			// Only a refresh that failed turns into a different, reportable interruption.
			if (earlier.reason !== "refresh" || reason === "refresh") return;
		} else if (runtime.roster.state !== "current") return;
		const others = [...this.#direct.values(), ...[...this.#routed.values()].map((entry) => entry.runtime)];
		const replacement = others.find((other) => other !== runtime && other.roster.state === "current"
			&& this.#rosterIds(other).ownerId === ownerId);
		if (replacement) {
			const next = this.#rosterIds(replacement);
			logApplicationEvent({
				event: "network.route", outcome: "changed", reason: "route-change", ...next,
				previous: ids.relayId ? "relay" : "direct", current: next.relayId ? "relay" : "direct",
			});
			return;
		}
		const interruption = { id: earlier?.id ?? randomUUID(), since: earlier?.since ?? performance.now(), reason };
		if (!earlier && this.#interruptions.size >= MAX_PEER_DESTINATIONS) {
			this.#interruptions.delete(this.#interruptions.keys().next().value as string);
		}
		this.#interruptions.set(ownerId, interruption);
		logApplicationEvent({
			event: "network.stale", ...ids, correlationId: interruption.id, previous: "fresh", current: "stale", reason,
			level: reason === "refresh" ? "debug" : reason === "user" || reason === "shutdown" ? "info" : "warn",
			entries: runtime.roster.rows?.length,
		});
	}

	#noteRosterCurrent(runtime: DestinationRuntime, revision: number | null): void {
		const ids = this.#rosterIds(runtime);
		const interruption = this.#interruptions.get(ids.ownerId ?? "");
		if (ids.ownerId === undefined || !interruption) return;
		this.#interruptions.delete(ids.ownerId);
		logApplicationEvent({
			event: "network.recovery", ...ids, correlationId: interruption.id, outcome: "recovered",
			level: interruption.reason === "refresh" ? "debug" : "info", previous: "stale", current: "fresh",
			reason: interruption.reason, durationMs: performance.now() - interruption.since,
			revision: revision ?? undefined, entries: runtime.roster.rows?.length,
		});
	}
}
