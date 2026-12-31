/**
 * Consent handles owned by one peer coordinator.
 *
 * The coordinator supplies admission and live-request policy, trust/grant
 * writes, pairing, and the single emission/arrival callbacks. This module owns
 * only the pending-handle map, its display projection, and the local windows
 * for reverse and server-key requests. Incoming pairing requests keep their
 * transport-owned deadline and settlement path.
 */

import { randomUUID } from "node:crypto";
import type { PeerUiConsent } from "../peer-ui-protocol";
import type { PeerServerKeyDecision, PeerServerKeyPrompt } from "./gated-agent";
import type { PeerKey } from "./identity";
import type { PeerPairingRequest } from "./peer-host";
import { isValidPeerLabel } from "./protocol";

/** Display label for a receiving fact that has no accepted identity record. */
export const UNKNOWN_PEER_LABEL = "Unknown peer";

type PeerConsentDecision = "approve" | "deny";

interface PeerConsentsOptions {
	readonly consentWindowMs: number;
	readonly ownedTimer: (operation: () => void, ms: number) => NodeJS.Timeout;
	/** The coordinator remains the sole owner of snapshot emission. */
	readonly emit: () => void;
	readonly onIncomingConsentArrival: (consentId: string) => void;
}

interface PendingConsent {
	readonly id: string;
	readonly kind: "incoming" | "server-key";
	readonly label: string;
	readonly fingerprint: string;
	readonly endpoint: string | null;
	readonly requestedAt: number;
	readonly expiresAt: number;
	/** Destination/attempt binding for a first-use key decision; null for incoming. */
	readonly destinationId: string | null;
	readonly attemptEpoch: number | null;
	/** True only while this handle can still affect its live request/attempt. */
	live(): boolean;
	/** Apply one decision; true only when it reached a live handle. */
	apply(decision: PeerConsentDecision): boolean;
	/** Abandon the handle without a decision; idempotent. */
	release(): void;
}

interface IncomingConsentPolicy {
	readonly live: () => boolean;
	readonly apply: (decision: PeerConsentDecision) => boolean;
}

interface ReverseConsentPolicy {
	/** The coordinator policy before the map's own presence check. */
	readonly live: (expiresAt: number) => boolean;
	readonly apply: (decision: PeerConsentDecision) => boolean;
}

interface ServerKeyConsentPolicy {
	readonly destinationLabel: (destinationId: string) => string | undefined;
	/** Coordinator epoch/mode policy; the handle's settled state is local. */
	readonly live: () => boolean;
}

function displayEndpoint(host: string, port: number): string {
	return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

/** The one pending-consent collection for one OwnedPeerCoordinator. */
export class PeerConsents {
	readonly #options: PeerConsentsOptions;
	readonly #entries = new Map<string, PendingConsent>();

	constructor(options: PeerConsentsOptions) {
		this.#options = options;
	}

	get size(): number {
		return this.#entries.size;
	}

	/**
	 * Decide one handle after the coordinator has admitted the call. In
	 * particular, a stale server-key handle is removed without finishing its
	 * promise; its existing local timer remains the settlement path.
	 */
	decide(id: string, decision: PeerConsentDecision): boolean {
		const entry = this.#entries.get(id);
		if (entry === undefined) return false;
		if (!entry.live()) {
			this.#entries.delete(id);
			this.#options.emit();
			return false;
		}
		const applied = entry.apply(decision);
		if (this.#entries.get(id) === entry) {
			this.#entries.delete(id);
			this.#options.emit();
		}
		return applied;
	}

	/** Release every handle, then clear the map. This is reusable after repair resets. */
	releaseAll(): void {
		for (const entry of [...this.#entries.values()]) entry.release();
		this.#entries.clear();
	}

	/** Release only handles bound to one exact outgoing attempt. */
	releaseAttempt(destinationId: string, epoch: number): void {
		for (const entry of [...this.#entries.values()]) {
			if (entry.destinationId === destinationId && entry.attemptEpoch === epoch) entry.release();
		}
	}

	/** Sorted, frozen display projection; no handle or policy escapes. */
	snapshot(): readonly PeerUiConsent[] {
		const entries = [...this.#entries.values()].sort((left, right) => (
			left.requestedAt === right.requestedAt
				? left.id.localeCompare(right.id)
				: left.requestedAt - right.requestedAt
		));
		return Object.freeze(entries.map((entry) => this.#consentSnapshot(entry)));
	}

	/** Add an incoming transport pairing request without adding a local deadline. */
	addIncoming(request: PeerPairingRequest, policy: IncomingConsentPolicy): void {
		const consentId = randomUUID();
		const entry: PendingConsent = {
			id: consentId,
			kind: "incoming",
			label: request.label,
			fingerprint: request.peerKey.fingerprint,
			endpoint: null,
			requestedAt: request.requestedAt,
			expiresAt: request.expiresAt,
			destinationId: null,
			attemptEpoch: null,
			live: policy.live,
			apply: (decision) => {
				if (!entry.live()) return false;
				return policy.apply(decision);
			},
			release: () => this.#remove(entry),
		};
		this.#entries.set(consentId, entry);
		this.#options.emit();
		// Exactly once per NEW incoming handle: never on redraw or snapshot replay.
		// Unlike reverse requests, this arrival signal is unconditional after emit.
		try {
			this.#options.onIncomingConsentArrival(consentId);
		} catch {
			// The arrival signal is advisory; the snapshot already carries the alert.
		}
		// The transport's own decision path ends this alert, including expiry.
		void request.settled.then(
			() => this.#remove(entry),
			() => this.#remove(entry),
		);
	}

	/** Add a reverse request with its local window timer and abort listener. */
	addReverse(
		request: { readonly key: PeerKey; readonly label: string; readonly signal: AbortSignal },
		policy: ReverseConsentPolicy,
	): void {
		const id = randomUUID();
		const requestedAt = Date.now();
		const expiresAt = requestedAt + this.#options.consentWindowMs;
		const release = (): void => {
			clearTimeout(timer);
			request.signal.removeEventListener("abort", release);
			this.#remove(entry);
		};
		const entry: PendingConsent = {
			id,
			kind: "incoming",
			label: `Reverse access: ${request.label}`,
			fingerprint: request.key.fingerprint,
			endpoint: null,
			requestedAt,
			expiresAt,
			destinationId: null,
			attemptEpoch: null,
			live: () => policy.live(expiresAt) && this.#entries.has(id),
			apply: (decision) => {
				if (!entry.live()) return false;
				try {
					return policy.apply(decision);
				} finally {
					release();
				}
			},
			release,
		};
		const timer = this.#options.ownedTimer(release, this.#options.consentWindowMs);
		request.signal.addEventListener("abort", release, { once: true });
		this.#entries.set(id, entry);
		this.#options.emit();
		try {
			if (entry.live()) this.#options.onIncomingConsentArrival(id);
		} catch { /* Advisory only. */ }
	}

	/** Add a local first-use server-key request and return its decision promise. */
	requestServerKey(
		destinationId: string,
		epoch: number,
		prompt: PeerServerKeyPrompt,
		policy: ServerKeyConsentPolicy,
	): Promise<PeerServerKeyDecision> {
		const consentId = randomUUID();
		const requestedAt = Date.now();
		// The saved destination's alias is what the operator recognizes; the
		// certificate's common name is only a fallback display hint.
		const savedLabel = policy.destinationLabel(destinationId);
		const label = savedLabel !== undefined && isValidPeerLabel(savedLabel)
			? savedLabel
			: prompt.label !== null && isValidPeerLabel(prompt.label)
				? prompt.label
				: UNKNOWN_PEER_LABEL;
		return new Promise<PeerServerKeyDecision>((resolve) => {
			let settled = false;
			const finish = (decision: PeerServerKeyDecision): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.#entries.delete(consentId);
				resolve(decision);
				// A late finish still publishes, even when another path removed the handle.
				this.#options.emit();
			};
			const timer = this.#options.ownedTimer(() => finish("cancel"), this.#options.consentWindowMs);
			const entry: PendingConsent = {
				id: consentId,
				kind: "server-key",
				label,
				fingerprint: prompt.key.fingerprint,
				endpoint: displayEndpoint(prompt.host, prompt.port),
				requestedAt,
				expiresAt: requestedAt + this.#options.consentWindowMs,
				destinationId,
				attemptEpoch: epoch,
				live: () => !settled && policy.live(),
				apply: (decision) => {
					if (!entry.live()) return false;
					finish(decision === "approve" ? "accept" : "reject");
					return true;
				},
				release: () => finish("cancel"),
			};
			this.#entries.set(consentId, entry);
			this.#options.emit();
		});
	}

	#remove(entry: PendingConsent): void {
		if (!this.#entries.delete(entry.id)) return;
		this.#options.emit();
	}

	#consentSnapshot(entry: PendingConsent): PeerUiConsent {
		return Object.freeze({
			id: entry.id,
			kind: entry.kind,
			label: entry.label,
			fingerprint: entry.fingerprint,
			endpoint: entry.endpoint,
			requestedAt: entry.requestedAt,
			expiresAt: entry.expiresAt,
		});
	}
}
