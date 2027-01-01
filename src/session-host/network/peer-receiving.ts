/**
 * The receiving side of one peer coordinator: who may enter, what is bound here,
 * and when a release is proven.
 *
 * This module owns the optional listener and the intent that fences it, every
 * admitted inbound binding, this side's receiving authority (including
 * lifecycle-local denials), and the sticky evidence of a retirement that could not
 * be confirmed. The coordinator supplies the currently open trust store and the
 * channel receivers, and keeps saved preferences, consent handles, routes,
 * outgoing destinations, notices, and snapshot emission.
 *
 * - Every listener retirement (Disable, re-Enable, a superseded or failed start,
 *   shutdown) is registered synchronously as a pending barrier, so no bind starts
 *   while one is undecided. A detached retirement starts its own bounded
 *   settlement without waiting for a later command.
 * - Deadline expiry or an unconfirmed close is sticky for the lifecycle: the state
 *   never claims a settled "off" and no later start may bind a second listener
 *   over the unknown port.
 * - A binding is released only by its own confirmed settlement. Reverse bindings on
 *   a connection this side dialed outlive listener restarts, but not Revoke or
 *   shutdown.
 * - Nothing here creates an identity, pairs, or reads the opposite direction.
 */

import { createHash } from "node:crypto";

import { logApplicationEvent } from "../application-events";
import type { PeerByteChannel } from "./channel";
import { peerKeysEqual, type OwnedPeerIdentity, type PeerKey } from "./identity";
import type { NetworkEventReason } from "./network-events";
import { settledWithinDeadline, withDeadline } from "./owned-deadline";
import type { PeerHost, PeerHostOptions, PeerPairingRequest } from "./peer-host";
import type { PeerPreferences } from "./peer-preferences-store";
import type { PeerStateStore } from "./peer-state-store";
import { GRANT_CAPABILITY, GRANT_DIRECTION, peerError } from "./protocol";
import type { AcceptedPeerRecord, DirectionalGrantRecord } from "./trust";

/** Bound on awaiting one explicit listener bind before reporting it. */
const LISTENER_START_TIMEOUT_MS = 10_000;

/** Why a listener could not start. The coordinator owns the displayed text. */
export type ListenerStartFailure =
	| "bind-failed"
	| "identity-missing"
	| "identity-unavailable"
	| "trust-unavailable";

export type ListenerFailure = ListenerStartFailure | "close-unconfirmed";

export interface ListenerState {
	readonly state: "off" | "starting" | "listening" | "error";
	readonly host: string | null;
	readonly port: number | null;
	readonly failure: ListenerFailure | null;
}

/** Opaque ownership of the listener's next state; only the newest claim is current. */
export type ListenerIntent = symbol;

/**
 * One admitted inbound channel's local endpoint. Both the roster metadata bridge
 * and the native viewport content endpoint retire the same way: a bounded local
 * `stop()`, and a `closed` that settles only once that retirement is positively
 * confirmed (a content binding rejects it with the endpoint's fixed close error
 * when it is not).
 */
export interface InboundBinding {
	/** Exact verified peer identity of the channel this binding serves. */
	readonly peerKey: PeerKey;
	/**
	 * Bounded LOCAL retirement. It resolves only once the endpoint's own resources
	 * are confirmed released and rejects with the endpoint's fixed close error when
	 * they are not; it never means the peer saw anything.
	 */
	stop(): Promise<void>;
	readonly closed: Promise<void>;
}

/** The trust facts receiving decisions read and write; never the remembered pins. */
export type ReceivingTrust = Pick<PeerStateStore, "identity" | "acceptedPeers" | "grants" | "readTrustSnapshot">;

/** The listener transport operations this owner drives. */
export type ListenerTransport = Pick<PeerHost, "listening" | "listen" | "close">;

export interface PeerReceivingOptions {
	readonly createTransport: (options: PeerHostOptions) => ListenerTransport;
	readonly bounds: PeerHostOptions["bounds"];
	/** The open trust store, or null while trust is unavailable. */
	readonly trust: () => ReceivingTrust | null;
	/** Read once per start: a missing content receiver keeps content upgrades refused. */
	readonly receivers: () => Pick<PeerHostOptions, "onPairingRequest" | "onAppChannel" | "onContentChannel">;
	/** A receiving-side trust write was refused. Called before the error propagates. */
	readonly storageRefused: (error: unknown) => void;
	/**
	 * Receiving authority changed for this lifecycle. `persisted` is false only for a
	 * Revoke that could not be saved and holds here as a denial alone.
	 */
	readonly authorityChanged: (persisted: boolean) => void;
	/** Own one revoked peer's binding retirement until it settles. */
	readonly trackRetirement: (retirement: Promise<void>) => void;
	/** The listener state or cleanup evidence changed and should be published. */
	readonly changed: () => void;
}

/**
 * Opaque display/action handle for one receiving permission. It is derived from
 * the public key id only so the DTO never carries key material as an action
 * name, and it grants nothing by itself.
 */
export function peerHandleFor(keyId: string): string {
	return createHash("sha256").update(keyId, "utf8").digest("base64url").slice(0, 22);
}

const LISTENER_OFF: ListenerState = Object.freeze({ state: "off", host: null, port: null, failure: null });

/** The one receiving owner for one OwnedPeerCoordinator lifecycle. */
export class PeerReceiving {
	readonly #options: PeerReceivingOptions;
	readonly #bindings = new Map<string, InboundBinding[]>();
	// Reverse streams on a connection we dialed outlive unrelated listener
	// restarts. They remain in the key index for Revoke and shutdown.
	readonly #dialedBindings = new WeakSet<InboundBinding>();
	/**
	 * Lifecycle-local receiving denials. A Revoke whose persistence fails must
	 * still be restrictive for this host lifetime, so the exact denied key is
	 * refused at every admission/metadata authorization until an explicit new
	 * inbound approval re-establishes it. This changes no persisted trust and no
	 * opposite direction.
	 */
	readonly #denials = new Set<string>();
	/**
	 * Every listener retirement that has started but is not decided yet. It is an
	 * explicit barrier: no bind may start while one of these is still owned, and
	 * an undecided retirement must never be displayed as a settled stop.
	 */
	readonly #retirements = new Set<Promise<void>>();
	/**
	 * Sticky listener-retirement uncertainty. Set when an owned listener transport
	 * could not be confirmed stopped, so its port may still be bound by this
	 * process. It is never cleared inside this lifecycle.
	 */
	#retirementUnconfirmed = false;
	/**
	 * Sticky binding-cleanup uncertainty. Unlike the listener's own, a Revoke that
	 * sets it does not block a later bind: the next sweep retires the binding again.
	 */
	#bindingCleanupFailed = false;
	#transport: ListenerTransport | null = null;
	#listener: ListenerState = LISTENER_OFF;
	/** Fences one start against any later start or detach. */
	#listenerEpoch = 0;
	/** Fences one listener command's intent across every await it performs. */
	#intent: ListenerIntent = Symbol("listener intent");
	#closed = false;

	constructor(options: PeerReceivingOptions) {
		this.#options = options;
	}

	// ---------------------------------------------------------------- listener

	/** Take the listener's intent, invalidating any earlier start still in progress. */
	claimIntent(): ListenerIntent {
		this.#intent = Symbol("listener intent");
		return this.#intent;
	}

	/** True only while the newest listener command (or startup restore) owns intent. */
	isCurrent(intent: ListenerIntent): boolean {
		return !this.#closed && this.#intent === intent;
	}

	/** Report a listener failure only for the command/restore that still owns intent. */
	fail(intent: ListenerIntent, failure: ListenerStartFailure): void {
		if (!this.isCurrent(intent)) return;
		this.#listener = Object.freeze({ state: "error", host: null, port: null, failure });
		this.#log("failed", failure === "bind-failed" ? "unavailable"
			: failure === "identity-missing" ? "missing" : "storage");
		this.#options.changed();
	}

	async restore(hosting: PeerPreferences["hosting"]): Promise<void> {
		// Startup restore takes the current intent; any later listener command
		// invalidates it so a Disable that lands during startup still wins.
		const intent = this.#intent;
		if (hosting.bindHost === null || hosting.bindPort === null) {
			this.fail(intent, "bind-failed");
			return;
		}
		// Startup never generates an identity; only explicit Enable/Connect does.
		if (this.#readStartTrust(intent) === null) return;
		await this.start(hosting.bindHost, hosting.bindPort, intent);
	}

	async start(host: string, port: number, intent: ListenerIntent): Promise<void> {
		// An earlier listener whose retirement is still owned — or was never
		// confirmed — may still hold its port. Settling it first (bounded) keeps a
		// new bind from racing cleanup, and the sticky check is repeated after every
		// await so an outcome that lands meanwhile still blocks this bind.
		if (this.#retirementUnconfirmed) {
			if (this.isCurrent(intent)) this.#options.changed();
			return;
		}
		if (!await this.stop()) {
			// The barrier already published the sticky failure; nothing may be
			// created or bound over the unknown port.
			if (this.isCurrent(intent)) this.#options.changed();
			return;
		}
		if (this.#retirementUnconfirmed || this.#retirements.size > 0) {
			if (this.isCurrent(intent)) this.#options.changed();
			return;
		}
		// A Disable (or any newer listener command) that landed during teardown
		// invalidates this Enable before it can create or bind anything.
		if (!this.isCurrent(intent)) return;
		const ready = this.#readStartTrust(intent);
		if (ready === null || !this.isCurrent(intent)) return;

		const epoch = ++this.#listenerEpoch;
		this.#listener = Object.freeze({ state: "starting", host: null, port: null, failure: null });
		this.#options.changed();

		let transport: ListenerTransport;
		const receivers = this.#options.receivers();
		try {
			transport = this.#options.createTransport({
				routes: true,
				messaging: true,
				identity: ready.identity,
				...this.#reportingStores(ready.trust),
				...receivers,
				bounds: this.#options.bounds,
			});
		} catch {
			this.fail(intent, "bind-failed");
			return;
		}
		this.#transport = transport;

		let bound: { host: string; port: number };
		try {
			bound = await withDeadline(transport.listen({ host, port }), LISTENER_START_TIMEOUT_MS);
		} catch {
			if (this.#listenerEpoch === epoch) this.fail(intent, "bind-failed");
			if (this.#transport === transport) this.#transport = null;
			this.#retireDetached(transport);
			return;
		}
		if (this.#listenerEpoch !== epoch || !this.isCurrent(intent)) {
			if (this.#transport === transport) this.#transport = null;
			this.#retireDetached(transport);
			return;
		}
		this.#listener = Object.freeze({ state: "listening", host: bound.host, port: bound.port, failure: null });
		this.#log("succeeded");
		this.#options.changed();
	}

	/**
	 * Stop the listener and retire its bindings; false means unconfirmed. Every
	 * owned listener retirement (this one and any detached earlier one) is settled
	 * under the existing deadline before a stop may be published or a bind allowed.
	 * The sweep repeats because a superseded start can still acquire its transport
	 * while the barrier is awaited; each detach re-fences that start's epoch, so the
	 * loop terminates once nothing owned remains.
	 */
	async stop(): Promise<boolean> {
		do {
			this.#detach();
			if (!await this.#settleRetirements()) return false;
			if (this.#retirementUnconfirmed) return false;
		} while (
			this.#transport !== null
			|| [...this.#bindings.values()].some((list) => list.some((binding) => this.#endsWithListener(binding)))
			|| this.#retirements.size > 0
		);
		// Every owned retirement is positively settled, so this stop is real.
		if (this.#listener.state === "listening") this.#log("succeeded", this.#closed ? "shutdown" : "closed");
		this.#listener = LISTENER_OFF;
		return true;
	}

	/**
	 * Latch shutdown synchronously: no intent is current, nothing new is admitted,
	 * and the next `stop()` retires reverse bindings too.
	 */
	latchClosed(): void {
		this.#closed = true;
	}

	read(): { readonly listener: ListenerState; readonly quiescent: boolean; readonly settled: boolean } {
		const { state } = this.#listener;
		const released = this.#transport === null && state !== "listening"
			&& !this.#retirementUnconfirmed && !this.#bindingCleanupFailed;
		return {
			listener: this.#listener,
			/** Nothing here owns state that a storage protection change could race. */
			quiescent: released && state !== "starting" && this.#retirements.size === 0 && this.#bindings.size === 0,
			/** After shutdown's final `stop()`: every local release was confirmed. */
			settled: released,
		};
	}

	// --------------------------------------------------------------- authority

	/**
	 * The current directional receiving grant for one exact key. It deliberately
	 * ignores shutdown, because an already attached binding re-checks it per frame
	 * until its own retirement.
	 */
	isGranted(peerKey: PeerKey): boolean {
		if (this.#denials.has(peerKey.keyId)) return false;
		const trust = this.#options.trust();
		if (trust === null) return false;
		try {
			const identity = trust.identity;
			if (identity === null) return false;
			const accepted = trust.acceptedPeers.get(peerKey.keyId);
			const grant = trust.grants.get(peerKey.keyId);
			return (
				accepted !== undefined
				&& accepted.receiverKeyId === identity.key.keyId
				&& peerKeysEqual(accepted.key, peerKey)
				&& grant !== undefined
				&& grant.receiverKeyId === identity.key.keyId
				&& grant.peerKeyId === peerKey.keyId
			);
		} catch {
			return false;
		}
	}

	/**
	 * The SAME grant, plus the lifecycle the grant read alone does not observe: a
	 * closing owner authorizes nothing new. It never reads the opposite direction,
	 * never consults a selected outgoing target, and creates no grant.
	 */
	mayEnter(peerKey: PeerKey): boolean {
		return !this.#closed && this.isGranted(peerKey);
	}

	/**
	 * Admit one channel to its endpoint, or close only that channel. The transport
	 * gate already checked its current store facts; the exact key is re-checked here
	 * so a lifecycle-local denial (for example an unsaved Revoke) refuses it even
	 * when persistence failed. A null `attach` means its endpoint is gone. `dialed`
	 * marks a reverse stream on a connection this side opened.
	 */
	admit(channel: PeerByteChannel, dialed: boolean, attach: (() => InboundBinding) | null): void {
		if (attach === null || !this.mayEnter(channel.peerKey)) {
			void channel.close().catch(() => undefined);
			return;
		}
		try {
			const binding = attach();
			if (dialed) this.#dialedBindings.add(binding);
			this.#own(channel.peerKey.keyId, binding);
		} catch {
			// The endpoint refused the channel, so nothing is installed.
			void channel.close().catch(() => undefined);
		}
	}

	/**
	 * Commit one live pairing request. An explicit fresh approval re-establishes this
	 * exact key, so a denial from an earlier failed Revoke no longer applies to it.
	 */
	approve(request: Pick<PeerPairingRequest, "peerKey" | "approve">): boolean {
		const applied = request.approve();
		if (applied) this.#lifted(request.peerKey.keyId);
		return applied;
	}

	/** Save a reverse-access approval; a refused write propagates and lifts nothing. */
	grantReverse(key: PeerKey, label: string, receiverKeyId: string): void {
		const trust = this.#options.trust();
		if (trust === null) throw peerError("TRUST_STORE_FAILED");
		trust.acceptedPeers.set({ key, label, receiverKeyId, acceptedAt: Date.now() });
		trust.grants.set({
			receiverKeyId, peerKeyId: key.keyId, direction: GRANT_DIRECTION,
			capability: GRANT_CAPABILITY, grantedAt: Date.now(),
		});
		this.#lifted(key.keyId);
	}

	/**
	 * Remove this side's receiving permission only: no opposite-direction change, no
	 * session stop, no manager shutdown. The lifecycle-local denial is recorded
	 * BEFORE persistence so a failed save is still restrictive now; a fresh explicit
	 * inbound approval is what lifts it again.
	 */
	revoke(handle: string): "applied" | "unknown" | "unavailable" {
		const trust = this.#options.trust();
		if (trust === null) return "unavailable";
		let snapshot: ReturnType<ReceivingTrust["readTrustSnapshot"]>;
		try {
			snapshot = trust.readTrustSnapshot();
		} catch {
			return "unavailable";
		}
		if (snapshot === null) return "unknown";
		const keyId = [
			...snapshot.acceptedPeers.map((record) => record.key.keyId),
			...snapshot.grants.map((record) => record.peerKeyId),
		].find((candidate) => peerHandleFor(candidate) === handle);
		if (keyId === undefined) return "unknown";

		this.#denials.add(keyId);
		let persisted = true;
		try {
			trust.grants.delete(keyId);
			// Reached only once the grant is gone, so a refused save keeps the record.
			trust.acceptedPeers.delete(keyId);
		} catch (error) {
			persisted = false;
			this.#options.storageRefused(error);
		}
		this.#options.authorityChanged(persisted);
		this.#stopBindings(keyId);
		return "applied";
	}

	#lifted(keyId: string): void {
		this.#denials.delete(keyId);
		this.#options.authorityChanged(true);
	}

	/** The store and identity a start needs, or null after reporting why not. */
	#readStartTrust(intent: ListenerIntent): { trust: ReceivingTrust; identity: OwnedPeerIdentity } | null {
		const trust = this.#options.trust();
		if (trust === null) {
			this.fail(intent, "trust-unavailable");
			return null;
		}
		let identity: OwnedPeerIdentity | null;
		try {
			identity = trust.identity;
		} catch {
			this.fail(intent, "trust-unavailable");
			return null;
		}
		if (identity === null) {
			this.fail(intent, "identity-missing");
			return null;
		}
		return { trust, identity };
	}

	/**
	 * The transport answers a receiving-side write failure with its own fixed pairing
	 * failure, so the ORIGINAL refusal is reported at the write itself and the same
	 * error is rethrown.
	 */
	#reportingStores(trust: ReceivingTrust): Pick<PeerHostOptions, "acceptedPeers" | "grants"> {
		const reported = (write: () => void): void => {
			try {
				write();
			} catch (error) {
				this.#options.storageRefused(error);
				throw error;
			}
		};
		return {
			acceptedPeers: {
				get: (keyId: string) => trust.acceptedPeers.get(keyId),
				set: (record: AcceptedPeerRecord) => reported(() => trust.acceptedPeers.set(record)),
				delete: (keyId: string) => trust.acceptedPeers.delete(keyId),
			},
			grants: {
				get: (peerKeyId: string) => trust.grants.get(peerKeyId),
				set: (record: DirectionalGrantRecord) => reported(() => trust.grants.set(record)),
				delete: (peerKeyId: string) => trust.grants.delete(peerKeyId),
			},
		};
	}

	// ---------------------------------------------------------------- bindings

	/**
	 * Register one admitted inbound binding under its exact verified key id. Its
	 * `closed` promise settles only after that endpoint's own bounded retirement, so a
	 * fulfillment is the only thing that releases local ownership here; a rejection is
	 * recorded as sticky unconfirmed cleanup — the binding stays registered, a later
	 * sweep still owns it, shutdown rejects, and no further listener bind is allowed
	 * over resources this process cannot prove it released.
	 */
	#own(keyId: string, binding: InboundBinding): void {
		const list = this.#bindings.get(keyId) ?? [];
		list.push(binding);
		this.#bindings.set(keyId, list);
		void binding.closed.then(
			() => this.#release(keyId, binding),
			() => {
				this.#bindingCleanupFailed = true;
				this.#noteRetirementUnconfirmed();
				this.#retain([binding]);
				this.#options.changed();
			},
		);
	}

	#release(keyId: string, binding: InboundBinding): void {
		const current = this.#bindings.get(keyId);
		if (current === undefined) return;
		const index = current.indexOf(binding);
		if (index >= 0) current.splice(index, 1);
		if (current.length === 0) this.#bindings.delete(keyId);
	}

	/**
	 * Re-register bindings whose bounded retirement could not be confirmed, so the
	 * next listener sweep or shutdown still owns them. Ownership is released only by a
	 * positively confirmed settlement, never by an error being noticed and dropped.
	 */
	#retain(bindings: readonly InboundBinding[]): void {
		for (const binding of bindings) {
			const keyId = binding.peerKey.keyId;
			const list = this.#bindings.get(keyId) ?? [];
			if (!list.includes(binding)) list.push(binding);
			this.#bindings.set(keyId, list);
		}
	}

	#endsWithListener(binding: InboundBinding): boolean {
		return this.#closed || !this.#dialedBindings.has(binding);
	}

	/**
	 * Take every binding that ends with the listener — metadata and content lane
	 * alike. The caller retires them as part of the same owned, settled teardown,
	 * and re-registers any whose retirement was not confirmed.
	 */
	#takeListenerBindings(): InboundBinding[] {
		const taken: InboundBinding[] = [];
		for (const [keyId, list] of this.#bindings) {
			const kept: InboundBinding[] = [];
			for (const binding of list) (this.#endsWithListener(binding) ? taken : kept).push(binding);
			if (kept.length > 0) this.#bindings.set(keyId, kept);
			else this.#bindings.delete(keyId);
		}
		return taken;
	}

	/** Keep owning every binding whose stop was refused; true when none was. */
	#confirmStopped(bindings: readonly InboundBinding[], results: readonly PromiseSettledResult<void>[]): boolean {
		const refused = bindings.filter((_binding, index) => results[index]?.status === "rejected");
		this.#retain(refused);
		return refused.length === 0;
	}

	/**
	 * Retire a revoked peer's bindings. One whose bounded local stop could not be
	 * confirmed stays registered, marks this lifecycle's cleanup unconfirmed so
	 * shutdown rejects rather than claiming a settled revoke, and is retired again by
	 * the next listener sweep.
	 */
	#stopBindings(keyId: string): void {
		const bindings = this.#bindings.get(keyId);
		if (bindings === undefined) return;
		this.#bindings.delete(keyId);
		this.#options.trackRetirement((async (): Promise<void> => {
			const results = await Promise.allSettled(bindings.map((binding) => binding.stop()));
			if (this.#confirmStopped(bindings, results)) return;
			this.#bindingCleanupFailed = true;
			this.#options.changed();
		})());
	}

	// -------------------------------------------------------------- retirement

	/**
	 * Detach the current listener transport and start its owned retirement. The
	 * display keeps its last confirmed state until a settled barrier decides the
	 * outcome, so no concurrent redraw can publish a stop that is still owned.
	 */
	#detach(): void {
		this.#listenerEpoch += 1;
		const transport = this.#transport;
		this.#transport = null;
		const bindings = this.#takeListenerBindings();
		if (transport === null && bindings.length === 0) return;
		this.#beginRetirement(transport, bindings);
	}

	/**
	 * Retire a listener transport that never became (or no longer owns) the
	 * current listener, as tracked owned work. Its bounded settlement starts here
	 * too: a held close must reach the sticky deadline even when no later listener
	 * command or shutdown ever runs, so the snapshot can never keep reporting a
	 * settled "off" over a transport that is still bound.
	 */
	#retireDetached(transport: ListenerTransport): void {
		this.#beginRetirement(transport, []);
		void this.#settleRetirements().then(() => this.#options.changed());
	}

	/**
	 * Start one listener retirement synchronously, so the pending state is visible
	 * to every barrier before any caller awaits it.
	 */
	#beginRetirement(transport: ListenerTransport | null, bindings: readonly InboundBinding[]): void {
		const pending = this.#retire(transport, bindings).then(() => undefined, () => undefined);
		this.#retirements.add(pending);
		void pending.then(() => this.#retirements.delete(pending));
	}

	/**
	 * Retire one listener transport and its bindings as owned work. Anything but a
	 * positively stopped transport is recorded as the sticky lifecycle uncertainty
	 * rather than discarded. A stop is never published here: only a settled barrier
	 * may do that.
	 */
	async #retire(transport: ListenerTransport | null, bindings: readonly InboundBinding[]): Promise<void> {
		let confirmed = true;
		if (transport !== null) {
			try {
				await transport.close();
			} catch {
				confirmed = false;
			}
			// `close()` caches its own outcome; a still-listening server is not a
			// confirmed teardown.
			if (transport.listening) confirmed = false;
		}
		const results = await Promise.allSettled(bindings.map((binding) => binding.stop()));
		if (!this.#confirmStopped(bindings, results)) confirmed = false;
		if (!confirmed) this.#noteRetirementUnconfirmed();
	}

	/**
	 * Bounded barrier over every listener retirement that is still undecided. A
	 * new bind must settle these first, so a Disable whose close is still pending
	 * can never be bypassed by a concurrent Enable. Deadline expiry decides the
	 * outcome as sticky unconfirmed cleanup and stops waiting for it; the
	 * transport stays owned until the process ends and is never reported settled.
	 */
	async #settleRetirements(): Promise<boolean> {
		const pending = [...this.#retirements];
		if (pending.length === 0) return true;
		if (await settledWithinDeadline(Promise.all(pending))) return true;
		this.#noteRetirementUnconfirmed();
		this.#retirements.clear();
		return false;
	}

	/**
	 * Record — never soften — a listener retirement the transport did not confirm.
	 * The last positively observed binding is kept (a null one stays null) because
	 * that address/port may still be owned by this process; the state is an error,
	 * never a settled "off".
	 */
	#noteRetirementUnconfirmed(): void {
		if (!this.#retirementUnconfirmed) this.#log("unknown", "incomplete");
		this.#retirementUnconfirmed = true;
		const { host, port } = this.#listener;
		this.#listener = Object.freeze({ state: "error", host, port, failure: "close-unconfirmed" });
	}

	#log(outcome: "succeeded" | "failed" | "unknown", reason?: NetworkEventReason): void {
		let ownerId: string | undefined;
		try {
			ownerId = this.#options.trust()?.identity?.key.keyId;
		} catch {
			// An unreadable identity only leaves the event without an owner.
		}
		const failed = outcome !== "succeeded";
		logApplicationEvent({
			event: "network.connection", kind: "lifecycle", level: failed ? "warn" : "info", outcome, reason,
			current: failed ? "error" : reason === undefined ? "open" : "closed", ownerId,
		});
	}
}
