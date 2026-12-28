import { randomUUID } from "node:crypto";
import type {
	NativeCliInitialPrompt,
	NativeCliLaunchDescriptor,
	NativeOwnedCodexBackendObservationSource,
	OwnedCodexBackendFactory,
} from "./instances";
import {
	NATIVE_CODEX_OWNED_PROFILE_UNSUPPORTED_CODE,
	NativeClaudeDaemonRestoreError,
	fenceUnsupportedWindowsMarkedDescriptor,
	type NativeCodexOwnedLaunchPlan,
	type NativeCodexOwnedTuiConnection,
} from "./native-cli-launch";
import type {
	OwnedCodexBackendLaunchIdentity,
	OwnedCodexBackendLease,
	OwnedCodexBackendReady,
	OwnedCodexBackendStatus,
} from "./native-codex-backend";
import type { RelayedOwnedCodexBackendLaunchRequest } from "./native-codex-owned-composite";
import type { NativeCodexRootToolEvidenceSink } from "./native-codex-root-item-evidence";
import type { NativeCodexTuiRootCallbackFactsReader } from "./native-codex-tui-root-facts";
import { isNativeConversationId } from "./native-conversation";
import type { NativeHookArtifactLease, NativeHookLaunchOutcome } from "./native-hook-launch-prep";
import { prepareNativeInitialPrompt, type NativeInitialPromptLease } from "./native-initial-prompt";
import type { NativeMcpArtifactLease, NativeMcpLaunchOutcome } from "./native-mcp-launch-prep";
import type {
	NativeReviewHookArtifactLease,
	NativeReviewHookLaunchOutcome,
} from "./native-review-hook-launch-prep";
import type { OwnedConptyReaderSettlement } from "./windows-conpty-reader";

/**
 * Native provider launch preparation, ownership transfer, and cleanup.
 *
 * This owner covers what one native CLI launch acquires before (and beside) its PTY:
 * the staged startup prompt, the provider's answer and the hook/MCP/review leases it
 * hands over, and the owned Codex backend's startup handoff. It decides when each of
 * them is adopted, and when it is safe to release.
 *
 * `InstanceManager` keeps everything else: row admission, the PTY and its exit, every
 * stop ladder, and the observation lifetime of a run. This module never signals a
 * process; it can only ask a backend's own lease to stop. It stores its facts on the
 * manager's row and run records, so there is one source of truth for both.
 */

/** The launch-artifact facts of one observed run; the manager owns the run itself. */
export interface NativeProviderLaunchRun {
	readonly mcpLane?: {
		readonly revoked: boolean;
		readonly codexContinuity?: true;
		readonly claudeContinuity?: {
			readonly monitoringDaemon?: true;
			readonly forks: ReadonlyMap<string, unknown>;
		};
		withdrawStartupCatalog?: () => void;
	};
	readonly reviewRequested: boolean;
	readonly readerSettlement?: OwnedConptyReaderSettlement;
	/** True once the manager retired the run's observation path. */
	readonly retired: boolean;
	lease?: NativeHookArtifactLease;
	mcpLease?: NativeMcpArtifactLease;
	reviewLease?: NativeReviewHookArtifactLease;
	abandoned: boolean;
	artifactsReleased: boolean;
}

/** The launch facts of one row; the manager owns the row, its PTY, and its admission. */
export interface NativeProviderLaunchRow {
	readonly id: string;
	readonly workspace: string;
	readonly pty?: unknown;
	readonly ptyExited: boolean;
	readonly nativeResumeConversationId?: string;
	readonly claudeAttachRouting?: unknown;
	readonly nativeRestoreWait?: { readonly controller: AbortController };
	nativeInitialPrompt?: OwnedNativeInitialPrompt;
	nativeNamedStartupMayHaveCreatedThread?: true;
	nativeCodexBackend?: OwnedNativeCodexBackendResource;
	nativeCodexBackendGeneration?: number;
	launchCancel?: Promise<void>;
	resolveLaunchCancel?: () => void;
}

/** One backend launch's identity, and its resource once the manager's row retains it. */
export interface OwnedCodexBackendBinding {
	readonly identity: OwnedCodexBackendLaunchIdentity;
	readonly generation: number;
	resource?: OwnedNativeCodexBackendResource;
}

/** Manager facts and decisions this owner needs but never makes itself. */
export interface NativeProviderLaunchHooks<Row, Run> {
	readonly isStopping: () => boolean;
	readonly isDisposed: () => boolean;
	readonly isCurrentRow: (record: Row) => boolean;
	/** Resolved as soon as the manager begins shutting down or being disposed. */
	readonly shutdownNotice: () => Promise<void>;
	/** Whether an answer whose Windows marker cannot be read safely is refused here. */
	readonly refusesOpaqueDescriptor: () => boolean;
	/** End the run's observation path. It never releases the run's staged files. */
	readonly retireRun: (run: Run) => void;
	/** This launch's review-only evidence sink, or `undefined` when no lane may use it. */
	readonly rootToolEvidence: (
		record: Row,
		run: Run | undefined,
		binding: OwnedCodexBackendBinding,
	) => NativeCodexRootToolEvidenceSink | undefined;
	/** Capture the manager's own private readers, in the stretch that accepted readiness. */
	readonly onBackendReady: (
		record: Row,
		resource: OwnedNativeCodexBackendResource,
		ready: OwnedCodexBackendReady,
	) => void;
	/** Called once, right after `settled` became true on that lease's own settlement. */
	readonly onBackendSettled: (record: Row, resource: OwnedNativeCodexBackendResource) => void;
}

/** What one provider race produced; only `provided` carries anything of the provider's. */
export type NativeProviderLaunchOutcome =
	| { readonly kind: "provided"; readonly descriptor: NativeCliLaunchDescriptor }
	| { readonly kind: "unsupportedMarked" }
	| {
		readonly kind: "failed";
		readonly refusedOwnedProfile: boolean;
		readonly daemonRestoreError?: NativeClaudeDaemonRestoreError["reason"];
	}
	| { readonly kind: "aborted" }
	| { readonly kind: "cancelled" };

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
export interface OwnedNativeCodexBackendResource {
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

/** One launch's owned startup prompt lease and the facts its release depends on. */
export interface OwnedNativeInitialPrompt {
	readonly lease: NativeInitialPromptLease;
	/** True once no child of this launch can ever exist. */
	abandoned: boolean;
	/** True once release was decided; the lease's own cleanup runs at most once. */
	released: boolean;
	/** The spawned handle's required owned reader, recorded in the spawn stretch. */
	readerSettlement?: OwnedConptyReaderSettlement;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the native hook preparation outcome a launch provider attached to its own
 * descriptor. Anything unrecognized is `undefined`, which the manager treats as
 * "this launch said nothing": the row keeps its unchanged interactive launch and
 * its truthfully-unknown provider status. A `prepared` outcome is only honored
 * when it carries a usable artifact lease, since that lease is the manager's only
 * route to the private files the child was told to read.
 */
export function readNativeHookLaunchOutcome(value: unknown): NativeHookLaunchOutcome | undefined {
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
export function readNativeMcpLaunchOutcome(value: unknown): NativeMcpLaunchOutcome | undefined {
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
export function readNativeReviewLaunchOutcome(value: unknown): NativeReviewHookLaunchOutcome | undefined {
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
 * Whether this row still owns an owned Codex backend whose settlement is not yet
 * proven. It is the one authority on that question, and it is deliberately not
 * inferred from the row's PTY: the TUI client exiting says nothing about the
 * backend process this manager started, and vice versa.
 */
export function ownsUnsettledCodexBackend(record: Pick<NativeProviderLaunchRow, "nativeCodexBackend">): boolean {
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
export type OwnedCodexPlanReading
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
 * Whether one owned backend's OWN lease reports that its process is already stopped,
 * exited, or settled.
 *
 * This is a read of the lease's own observation of its child — never an inference from
 * the row's PTY, which knows nothing about this second process, and never an inference
 * from a stop acknowledgement, a stream close, or a timeout. A lease that cannot answer
 * the question is treated as ended: this manager builds a TUI on, and hands out the
 * private capability of, a backend it can positively see is still there.
 */
export function ownedCodexBackendKnownEnded(resource: OwnedNativeCodexBackendResource): boolean {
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
 * Whether this exact resource is still the row's backend and may still gain a TUI. The
 * lease is asked last, so a resource this row no longer owns is never consulted.
 */
export function ownsUsableCodexBackend(
	record: Pick<NativeProviderLaunchRow, "nativeCodexBackend">,
	resource: OwnedNativeCodexBackendResource,
): boolean {
	return !resource.retired && !resource.settled && record.nativeCodexBackend === resource
		&& !ownedCodexBackendKnownEnded(resource);
}

/**
 * Read a ready backend's private TUI connection material: a fresh child-only environment
 * carrying the bearer. Call it once, synchronously, in the stretch that spawns from it;
 * nothing of it ever enters a view, a log, or the row's stored state.
 */
export function takeOwnedTuiConnection(
	resource: OwnedNativeCodexBackendResource,
	ready: OwnedCodexBackendReady,
	namedStartup: boolean,
): NativeCodexOwnedTuiConnection {
	const connection = ready.createTuiConnection();
	if (!namedStartup) return connection;
	const namedStartupConversationId = resource.observationSource?.namedStartupConversationId;
	if (namedStartupConversationId === undefined) {
		throw new Error("session-host: missing Codex named startup receipt");
	}
	return { ...connection, namedStartupConversationId };
}

/**
 * The descriptor of one provider race, or this launch's fixed redacted refusal.
 *
 * The typed owned-profile refusal maps to one fixed row error and nothing else: the
 * provider's exception object, its message, the configured profile spelling, its path,
 * and its arguments never reach the row, a view, or a log. Every other provider failure
 * keeps the same fixed text, so no lane can tell a caller what the operator configured.
 */
export function requireProvidedDescriptor(outcome: NativeProviderLaunchOutcome): NativeCliLaunchDescriptor {
	switch (outcome.kind) {
		case "provided":
			return outcome.descriptor;
		case "cancelled":
			// The operator stopped this row while its provider was still preparing. The Stop
			// already closed admission and retired this run's observation path; here the
			// launch simply ends, so a provider fulfillment that arrives afterwards creates
			// no backend and no TUI.
			throw new Error("session-host: the row was stopped before its native CLI child existed");
		case "unsupportedMarked":
			// A fixed, redacted pre-spawn refusal: never an unmarked fallback.
			throw new Error("session-host: the native CLI launch provider returned an unsupported marked Windows descriptor");
		case "aborted":
			throw new Error("shutting down; native CLI launch aborted before any child existed");
		case "failed":
			throw new Error(outcome.refusedOwnedProfile
				? "session-host: the native CLI launch provider refused an owned Codex backend launch"
				: "session-host: the native CLI launch provider did not produce a descriptor");
	}
}

/** Prepares, adopts, and releases what native provider launches own beside their PTY. */
export class NativeProviderLaunchOwner<Row extends NativeProviderLaunchRow, Run extends NativeProviderLaunchRun> {
	readonly #hooks: NativeProviderLaunchHooks<Row, Run>;
	readonly #backendFactory: OwnedCodexBackendFactory | undefined;
	/**
	 * #1055: every lease cleanup (hook, MCP, review) this owner started and has not seen
	 * settle. On Windows an MCP lease's cleanup continues across awaited helper runs, so
	 * manager disposal waits for these too before it reports done.
	 */
	readonly #leaseCleanups = new Set<Promise<void>>();

	constructor(hooks: NativeProviderLaunchHooks<Row, Run>, backendFactory: OwnedCodexBackendFactory | undefined) {
		this.#hooks = hooks;
		this.#backendFactory = backendFactory;
	}

	/**
	 * Stage a fresh SessionSpawn prompt (issue #493) in a private file the row owns from
	 * this instant. The provider only ever sees the short generated instruction and the
	 * exact title. A staging refusal is an ordinary preparation failure.
	 */
	stageInitialPrompt(record: Row, request: { readonly title: string; readonly prompt: string }): NativeCliInitialPrompt {
		const lease = prepareNativeInitialPrompt(request.prompt);
		record.nativeInitialPrompt = { lease, abandoned: false, released: false };
		return { instruction: lease.instruction, title: request.title };
	}

	/**
	 * Run the provider and race its answer against manager shutdown and this row's own
	 * cancellation, never against a timeout of its own.
	 *
	 * Both outcome handlers are attached to the provider promise itself, so EVERY
	 * fulfillment is accounted for, including one that arrives after this launch was
	 * already abandoned: whatever that preparation staged becomes owned at once, so a
	 * late or discarded descriptor can never strand it, and a late rejection never
	 * surfaces as unhandled. Nothing here waits for an unresolved provider.
	 *
	 * This returns the race itself, not an async wrapper: the caller re-proves its own
	 * admission in the same turn the race settles.
	 */
	raceProvider(
		record: Row,
		run: Run | undefined,
		launch: () => NativeCliLaunchDescriptor | Promise<NativeCliLaunchDescriptor>,
	): Promise<NativeProviderLaunchOutcome> {
		const pendingProvider = Promise.resolve().then(launch);
		return Promise.race([
			pendingProvider.then(
				(descriptor): NativeProviderLaunchOutcome => {
					// #911/#912 Windows: this manager has no supported consumer for a marked
					// Windows descriptor, so every fulfillment (a late one after a shutdown,
					// disposal, or cancellation included) is classified FIRST, without running
					// any of the answer's code and before any of its properties is read: no
					// lease adoption, validation, spawn, owned backend, or saved-route
					// association precedes it.
					const fence = fenceUnsupportedWindowsMarkedDescriptor(descriptor);
					if (fence.fence === "unauthenticated" || (fence.fence === "opaque" && this.#hooks.refusesOpaqueDescriptor())) {
						// A copied, forged, or (on Windows) marker-hiding answer: none of
						// its lane properties is read or adopted.
						return { kind: "unsupportedMarked" };
					}
					this.#adoptLeases(record, run, descriptor);
					return { kind: "provided", descriptor };
				},
				(error: unknown): NativeProviderLaunchOutcome => ({
					kind: "failed",
					refusedOwnedProfile: isOwnedCodexProfileRefusal(error),
					daemonRestoreError: error instanceof NativeClaudeDaemonRestoreError ? error.reason : undefined,
				}),
			),
			this.#hooks.shutdownNotice().then((): NativeProviderLaunchOutcome => ({ kind: "aborted" })),
			this.#cancellation(record).then((): NativeProviderLaunchOutcome => ({ kind: "cancelled" })),
		]);
	}

	/**
	 * This row's cancellation notification, created on first need. It is the row-level
	 * counterpart of {@linkcode NativeProviderLaunchHooks.shutdownNotice}: a native CLI launch
	 * races it against its provider, so a confirmed Stop of a row whose provider has not
	 * answered is answered immediately instead of whenever that provider happens to return,
	 * and a provider that answers later can create neither a backend nor a TUI.
	 */
	#cancellation(record: Row): Promise<void> {
		if (record.launchCancel === undefined) {
			let resolve: () => void = () => undefined;
			record.launchCancel = new Promise<void>((fulfill) => { resolve = fulfill; });
			record.resolveLaunchCancel = resolve;
		}
		return record.launchCancel;
	}

	/** Publish that notification once. Idempotent, and it never signals a process. */
	cancel(record: Row): void {
		// Created before it is resolved, so a launch that reaches the race afterwards still
		// sees an already-cancelled row rather than a fresh, unresolved notification.
		this.#cancellation(record);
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
	#adoptLeases(
		record: Row,
		run: Run | undefined,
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
			this.#releaseLaunchArtifacts(record, run);
		}
	}

	/** Declare that no child of this launch can ever exist, and release what it staged. */
	abandon(record: Row, run: Run | undefined): void {
		this.#abandonArtifacts(record, run);
		this.#abandonInitialPrompt(record);
	}

	/**
	 * Release this launch's staged files if every process that may read them has settled.
	 * The manager calls it on each settlement it witnesses; calls that come too early, or
	 * again, do nothing.
	 */
	releaseSettled(record: Row, run: Run | undefined): void {
		this.#releaseLaunchArtifacts(record, run);
		this.#releaseInitialPrompt(record);
	}

	/**
	 * Declare that NO child of this launch can ever exist, and release what its hook
	 * preparation staged. The manager reaches this for exactly two outcomes: a spawn that
	 * failed before any child, and a pre-spawn or stop-aborted launch.
	 *
	 * Marking the run abandoned is what makes the accounting complete for a provider
	 * that answers after the launch was given up on: its late fulfillment adopts its
	 * own staged files and releases them on the spot, while shutdown never waits for
	 * it. Retirement of an OBSERVATION SOURCE never implies abandonment — a retired
	 * run can still own a live child that is reading those files.
	 */
	#abandonArtifacts(
		record: Row,
		run: Run | undefined,
	): void {
		if (run === undefined) {
			return;
		}
		run.abandoned = true;
		this.#hooks.retireRun(run);
		this.#releaseLaunchArtifacts(record, run);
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
	#releaseLaunchArtifacts(
		record: Row,
		run: Run | undefined,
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
			if (lease !== undefined) this.#cleanupLease(lease);
			if (mcpLease !== undefined) this.#cleanupLease(mcpLease);
			// #736: this launch's review-only plugin directory is the third owned
			// artifact of the same child, so it follows the same settlement gate and is
			// never released earlier than the files that child was told to read.
			if (reviewLease !== undefined) this.#cleanupLease(reviewLease);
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
	 * Declare that no child of this launch can ever exist, and release its owned
	 * startup prompt file under the same settlement rule as every other release.
	 */
	#abandonInitialPrompt(record: Row): void {
		const owned = record.nativeInitialPrompt;
		if (owned === undefined) return;
		owned.abandoned = true;
		this.#releaseInitialPrompt(record);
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
	#releaseInitialPrompt(record: Row): void {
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
	#cleanupLease(lease: NativeHookArtifactLease | NativeMcpArtifactLease): void {
		let cleanup: Promise<unknown>;
		try {
			cleanup = Promise.resolve(lease.cleanup());
		} catch {
			// The lease reports its own refusals; a cleanup failure is never a row failure.
			return;
		}
		const tracked: Promise<void> = cleanup.then(() => undefined, () => undefined).then(() => {
			this.#leaseCleanups.delete(tracked);
		});
		this.#leaseCleanups.add(tracked);
	}

	/**
	 * #1055: wait for every lease cleanup this owner started. Idempotent
	 * like the review-lane disposal wait: a round drops what it already awaited, so a
	 * cleanup that never settles its own handler cannot make this spin.
	 */
	async awaitLeaseCleanups(): Promise<void> {
		while (this.#leaseCleanups.size > 0) {
			const outstanding = [...this.#leaseCleanups];
			await Promise.allSettled(outstanding);
			for (const settled of outstanding) this.#leaseCleanups.delete(settled);
		}
	}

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
	createBackend(
		record: Row,
		plan: NativeCodexOwnedLaunchPlan,
		run: Run | undefined,
		namedStartupTitle: string | undefined,
	): OwnedNativeCodexBackendResource {
		const factory = this.#backendFactory;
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
		const binding: OwnedCodexBackendBinding = { identity, generation };
		// The manager decides whether this launch may note root evidence, and re-proves it on
		// every note; it sees the retained resource only once the handoff below happened.
		const rootToolEvidence = this.#hooks.rootToolEvidence(record, run, binding);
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
						if (binding.resource !== undefined && record.nativeCodexBackend === binding.resource) {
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
		binding.resource = retained;
		// THE synchronous retention. From this statement until its settlement, this
		// backend is this row's resource, and every stop, removal, disposal, and failure
		// path below reaches it — including one whose readiness never arrives.
		record.nativeCodexBackend = retained;
		// Settlement is observed, never awaited: it is the only thing that may retire the
		// row's ownership claim, release this run's staged private files, and let the row
		// stop reporting a live process. A stop acknowledgement, a stream destroy, a
		// close, or a timeout can never take its place.
		void Promise.resolve(lease.settlement).then(
			() => this.#onBackendSettled(record, retained),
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
	async awaitBackendReady(
		record: Row,
		resource: OwnedNativeCodexBackendResource,
		namedStartup: boolean,
	): Promise<OwnedCodexBackendReady> {
		const outcome = await Promise.race([
			Promise.resolve(resource.lease.readiness).then(
				(ready) => ({ kind: "ready" as const, ready }),
				() => ({ kind: "failed" as const }),
			),
			this.#hooks.shutdownNotice().then(() => ({ kind: "aborted" as const })),
			resource.cancel.then(() => ({ kind: "stopped" as const })),
		]);
		if (outcome.kind === "aborted" || this.#hooks.isStopping() || this.#hooks.isDisposed()) {
			this.retireBackend(resource);
			throw new Error("shutting down; native CLI launch aborted before any child existed");
		}
		if (outcome.kind === "stopped") {
			// A confirmed Stop of this row retired the resource while its readiness was still
			// pending. The retirement already asked for the exact owned termination; this
			// launch is over, and its row keeps the backend as unsettled owned work.
			this.retireBackend(resource);
			throw new Error("session-host: the row was stopped before its native CLI child existed");
		}
		if (outcome.kind !== "ready") {
			this.retireBackend(resource);
			throw new Error("session-host: the owned Codex backend did not become ready");
		}
		if (resource.retired || record.nativeCodexBackend !== resource || !this.#hooks.isCurrentRow(record)) {
			// A stop, removal, or replacement landed while readiness was pending. The
			// retirement that caused it already asked for the exact owned termination; this
			// late answer adopts nothing and reveals nothing.
			this.retireBackend(resource);
			throw new Error("session-host: the owned Codex backend is no longer this row's run");
		}
		if (resource.settled || ownedCodexBackendKnownEnded(resource)) {
			// The backend ended between its banner and this continuation: its own status now
			// reports a stop request, a witnessed exit, or a positive settlement. A TUI that
			// attaches to an endpoint that is already gone is the substitution this path
			// refuses, and an unsettled one stays retained and owned either way.
			this.retireBackend(resource);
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
		this.#hooks.onBackendReady(record, resource, outcome.ready);
		return outcome.ready;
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
	retireBackend(resource: OwnedNativeCodexBackendResource | undefined): void {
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

	/** The only place `settled` is ever set: this lease's own positive settlement. */
	#onBackendSettled(record: Row, resource: OwnedNativeCodexBackendResource): void {
		if (resource.settled) {
			return;
		}
		resource.settled = true;
		this.#hooks.onBackendSettled(record, resource);
	}
}
