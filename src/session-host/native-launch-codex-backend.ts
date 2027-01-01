import { randomUUID } from "node:crypto";
import type { NativeOwnedCodexBackendObservationSource, OwnedCodexBackendFactory } from "./instances";
import type { NativeCodexOwnedLaunchPlan, NativeCodexOwnedTuiConnection } from "./native-cli-launch";
import type {
	OwnedCodexBackendLaunchIdentity,
	OwnedCodexBackendLease,
	OwnedCodexBackendReady,
	OwnedCodexBackendStatus,
} from "./native-codex-backend";
import type { RelayedOwnedCodexBackendLaunchRequest } from "./native-codex-owned-composite";
import type { NativeCodexRootToolEvidenceSink } from "./native-codex-root-item-evidence";
import { isNativeConversationId } from "./native-conversation";

/**
 * The one owned Codex backend process of a native launch (issue #277), from the factory's
 * synchronous answer to that lease's own positive settlement.
 *
 * It alone decides when its lease is usable, ready, retired, and settled. It never signals
 * a process: it can only ask its own lease to stop. The launch that started it decides
 * what those transitions mean for the launch's files and its TUI.
 */

/** What everyone but the launch may read of its backend. Nothing here changes it. */
export interface OwnedNativeCodexBackendResource {
	readonly identity: OwnedCodexBackendLaunchIdentity;
	readonly lease: OwnedCodexBackendLease;
	/** Aborted once at retirement. */
	readonly signal: AbortSignal;
	/** Minted once from the fulfilled readiness. Never published anywhere else. */
	readonly observationSource?: NativeOwnedCodexBackendObservationSource;
	/** True only after this lease's readiness was accepted. */
	readonly ready: boolean;
	/** True only after this lease's own positive settlement. */
	readonly settled: boolean;
	/** True once retirement was requested: no TUI of this launch may start any more. */
	readonly retired: boolean;
}

/** One backend launch's identity, and its resource once the launch retains it. */
export interface OwnedCodexBackendBinding {
	readonly identity: OwnedCodexBackendLaunchIdentity;
	readonly generation: number;
	resource?: OwnedNativeCodexBackendResource;
}

export interface OwnedCodexBackendStart {
	readonly factory: OwnedCodexBackendFactory;
	readonly generation: number;
	readonly plan: NativeCodexOwnedLaunchPlan;
	readonly workspace: string;
	readonly reconnectRecovery: boolean;
	readonly namedStartupTitle?: string;
	readonly resumeConversationId?: string;
	/** This launch's review-only evidence sink, or `undefined` when no lane may use it. */
	readonly rootToolEvidence: (binding: OwnedCodexBackendBinding) => NativeCodexRootToolEvidenceSink | undefined;
}

/** What the readiness answer is checked against, read again after the wait. */
export interface OwnedCodexBackendReadinessFence {
	readonly namedStartup: boolean;
	readonly shutdownNotice: () => Promise<void>;
	readonly closing: () => boolean;
	readonly rowCurrent: () => boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The three answers a launch can have about a descriptor's owned Codex plan, and the
 * distinction is the whole point: **absence** is every ordinary launch (spawn exactly what
 * the provider composed, with no backend, endpoint, or bearer anywhere), while a **present
 * value the launch cannot consume** is a provider that claimed an owned launch and
 * attached something broken to it. Treating the second like the first would spawn the
 * standalone descriptor behind an owned request, so a malformed plan is refused instead,
 * before the backend factory is called.
 */
export type OwnedCodexPlanReading
	= { readonly state: "absent" }
	| { readonly state: "malformed" }
	| { readonly state: "plan"; readonly plan: NativeCodexOwnedLaunchPlan };

/**
 * Read the owned Codex backend plan a launch provider attached to its own descriptor.
 *
 * A field that is not there at all is `absent`; anything else that is present — `null`, a
 * non-object, a partial object, a non-function renderer, or a non-object base
 * environment — is `malformed`. The value is never read further, echoed, or carried
 * anywhere.
 */
export function readNativeCodexOwnedPlan(value: unknown): OwnedCodexPlanReading {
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
 * Whether one factory answer is a lease this launch can own: the four members used here,
 * and the identity minted for THIS launch. A lease for another id or generation is a
 * foreign object and is refused before any continuation is attached.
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

function isThenable(value: unknown): boolean {
	return (typeof value === "object" && value !== null || typeof value === "function")
		&& typeof (value as { readonly then?: unknown }).then === "function";
}

/**
 * Whether one owned backend's OWN lease reports that its process is already stopped,
 * exited, or settled.
 *
 * This is a read of the lease's own observation of its child — never an inference from
 * the row's PTY, which knows nothing about this second process, and never an inference
 * from a stop acknowledgement, a stream close, or a timeout. A lease that cannot answer
 * the question is treated as ended: a TUI is built only on a backend that is positively
 * still there.
 */
export function ownedCodexBackendKnownEnded(resource: Pick<OwnedNativeCodexBackendResource, "lease">): boolean {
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

export class OwnedCodexBackend implements OwnedNativeCodexBackendResource {
	readonly identity: OwnedCodexBackendLaunchIdentity;
	readonly lease: OwnedCodexBackendLease;
	/** Aborted at retirement, so a factory that honors it cancels startup too. */
	readonly #controller: AbortController;
	/** Fulfilled at retirement, so a launch waiting for a banner that never comes stops waiting. */
	readonly #cancelled: Promise<void>;
	#resolveCancelled: () => void = () => undefined;
	#source?: NativeOwnedCodexBackendObservationSource;
	#sourceTaken = false;
	#ready = false;
	#settled = false;
	#retired = false;
	#mayHaveCreatedNamedThread = false;

	private constructor(identity: OwnedCodexBackendLaunchIdentity, lease: OwnedCodexBackendLease, controller: AbortController) {
		this.identity = identity;
		this.lease = lease;
		this.#controller = controller;
		this.#cancelled = new Promise<void>((fulfill) => { this.#resolveCancelled = fulfill; });
	}

	/**
	 * Start the backend and answer its owner SYNCHRONOUSLY. The child exists the moment the
	 * factory returns, so the caller must retain this answer before it awaits anything.
	 *
	 * A throw means the factory handed over nothing this launch can own. It never falls back
	 * to the standalone descriptor, and it carries none of the factory's own message.
	 */
	static start(input: OwnedCodexBackendStart): OwnedCodexBackend {
		const { factory, generation, namedStartupTitle, resumeConversationId } = input;
		const identity: OwnedCodexBackendLaunchIdentity = Object.freeze({ leaseId: randomUUID(), generation });
		const controller = new AbortController();
		const binding: OwnedCodexBackendBinding = { identity, generation };
		let started: OwnedCodexBackend | undefined;
		// The lane owner decides whether this launch may note root evidence, and re-proves it
		// on every note; it sees the resource only once the handoff below happened.
		const rootToolEvidence = input.rootToolEvidence(binding);
		let created: unknown;
		try {
			const request: RelayedOwnedCodexBackendLaunchRequest = {
				identity,
				plan: input.plan,
				...(input.reconnectRecovery ? { reconnectRecovery: true as const } : {}),
				...(rootToolEvidence === undefined ? {} : { rootToolEvidence }),
				signal: controller.signal,
				workspace: input.workspace,
				...(namedStartupTitle === undefined ? {} : {
					namedStartupTitle,
					noteNamedStartupMayHaveCreatedThread: (possible: boolean) => {
						if (started !== undefined) started.#mayHaveCreatedNamedThread = Boolean(possible);
					},
				}),
				...(resumeConversationId === undefined ? {} : { resumeConversationId }),
			};
			created = factory(request);
		} catch {
			throw new Error("session-host: the owned Codex backend factory produced no lease");
		}
		if (!isUsableOwnedCodexBackendLease(created, identity)) {
			throw new Error("session-host: the owned Codex backend factory produced an unusable lease");
		}
		started = new OwnedCodexBackend(identity, created, controller);
		binding.resource = started;
		return started;
	}

	get signal(): AbortSignal { return this.#controller.signal; }
	get observationSource(): NativeOwnedCodexBackendObservationSource | undefined { return this.#source; }
	get ready(): boolean { return this.#ready; }
	get settled(): boolean { return this.#settled; }
	get retired(): boolean { return this.#retired; }
	/** The fresh named startup may have created a provider thread. Settlement never undoes it. */
	get mayHaveCreatedNamedThread(): boolean { return this.#mayHaveCreatedNamedThread; }

	/** Whether a TUI may still start on this backend. The lease is asked last. */
	usable(): boolean {
		return !this.#retired && !this.#settled && !ownedCodexBackendKnownEnded(this);
	}

	/**
	 * Observe this lease's own positive settlement, the only thing that ever sets `settled`.
	 * A stop acknowledgement, a stream destroy, a close, or a timeout never does.
	 */
	onSettled(report: () => void): void {
		void Promise.resolve(this.lease.settlement).then(
			() => {
				if (this.#settled) return;
				this.#settled = true;
				report();
			},
			() => undefined,
		);
	}

	/**
	 * Await readiness, bounded by the host's shutdown notice and by this backend's own
	 * retirement, never by a timeout. `accepted` runs in the same stretch that accepted it.
	 *
	 * A rejected readiness is NOT settlement: the child may outlive it, and this backend
	 * stays owned until its lease settles.
	 */
	async awaitReady(
		fence: OwnedCodexBackendReadinessFence,
		accepted: (ready: OwnedCodexBackendReady) => void,
	): Promise<OwnedCodexBackendReady> {
		const outcome = await Promise.race([
			Promise.resolve(this.lease.readiness).then(
				(ready) => ({ kind: "ready" as const, ready }),
				() => ({ kind: "failed" as const }),
			),
			fence.shutdownNotice().then(() => ({ kind: "aborted" as const })),
			this.#cancelled.then(() => ({ kind: "stopped" as const })),
		]);
		if (outcome.kind === "aborted" || fence.closing()) {
			throw this.#refuse("shutting down; native CLI launch aborted before any child existed");
		}
		if (outcome.kind === "stopped") {
			throw this.#refuse("session-host: the row was stopped before its native CLI child existed");
		}
		if (outcome.kind !== "ready") {
			throw this.#refuse("session-host: the owned Codex backend did not become ready");
		}
		if (this.#retired || !fence.rowCurrent()) {
			// A stop or removal landed while readiness was pending: this late answer adopts
			// nothing and reveals nothing.
			throw this.#refuse("session-host: the owned Codex backend is no longer this row's run");
		}
		if (this.#settled || ownedCodexBackendKnownEnded(this)) {
			// It ended between its banner and this continuation. A TUI attached to an endpoint
			// that is already gone is the substitution this path refuses.
			throw this.#refuse("session-host: the owned Codex backend ended before its TUI could start");
		}
		const { ready } = outcome;
		const tuiRootFacts = ready.tuiRootFacts;
		let namedStartupConversationId: string | undefined;
		if (fence.namedStartup) {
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
		this.#ready = true;
		// The one observation source of this backend, minted once from this fulfilled
		// lease: its endpoint comes from this lease's own banner, and the bearer stays
		// reachable only through the accessor. Nothing here is stored on a view or a log.
		const source: NativeOwnedCodexBackendObservationSource = {
			leaseId: this.identity.leaseId,
			generation: this.identity.generation,
			endpoint: ready.endpoint,
			readObserverBearer: (): string => ready.readObserverBearer(),
			// Forwarded as the exact value this readiness carried; a bare lease has none.
			...(tuiRootFacts === undefined ? {} : { tuiRootFacts }),
		};
		if (namedStartupConversationId !== undefined) {
			Object.defineProperty(source, "namedStartupConversationId", { value: namedStartupConversationId });
		}
		this.#source = Object.freeze(source);
		accepted(ready);
		return ready;
	}

	#refuse(message: string): Error {
		this.retire();
		return new Error(message);
	}

	/**
	 * Read the private TUI connection material: a fresh child-only environment carrying the
	 * bearer. Call it once, in the stretch that spawns from it.
	 */
	takeTuiConnection(ready: OwnedCodexBackendReady, namedStartup: boolean): NativeCodexOwnedTuiConnection {
		const connection = ready.createTuiConnection();
		if (!namedStartup) return connection;
		const namedStartupConversationId = this.#source?.namedStartupConversationId;
		if (namedStartupConversationId === undefined) {
			throw new Error("session-host: missing Codex named startup receipt");
		}
		return { ...connection, namedStartupConversationId };
	}

	/**
	 * Hand out the observation source, at most once. A backend that is not ready, was
	 * retired, or has ended offers nothing, and an attempt that found nothing is not spent.
	 */
	takeObservationSource(): NativeOwnedCodexBackendObservationSource | undefined {
		if (this.#sourceTaken || this.#source === undefined || !this.#ready || !this.usable()) return undefined;
		this.#sourceTaken = true;
		return this.#source;
	}

	/**
	 * Request this backend's exact owned termination, once. It is a stop INTENT, never a
	 * settlement: `settled` stays false until the lease says otherwise, however long that is.
	 */
	retire(): void {
		if (this.#retired) return;
		this.#retired = true;
		this.#resolveCancelled();
		try {
			this.#controller.abort();
		} catch {
			// The request below is the authoritative stop either way.
		}
		try {
			this.lease.requestStop();
		} catch {
			// A failed stop request is not a gone process: ownership stays held.
		}
	}

	/**
	 * Wait a bounded time for this backend's own settlement, as part of a stop. The answer
	 * is the truth at the end of the window; a timeout never becomes a settlement.
	 */
	async settledWithin(budgetMs: number): Promise<boolean> {
		if (this.#settled) return true;
		let timer: NodeJS.Timeout | undefined;
		const window = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), budgetMs);
		});
		await Promise.race([
			Promise.resolve(this.lease.settlement).then(() => undefined, () => undefined),
			window,
		]);
		if (timer) clearTimeout(timer);
		return this.#settled;
	}
}
