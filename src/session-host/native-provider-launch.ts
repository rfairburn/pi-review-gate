import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
	NativeClaudeHostedRoute,
	NativeCliInitialPrompt,
	NativeCliLaunch,
	NativeCliLaunchDescriptor,
	NativeCliLaunchRequest,
	NativeOwnedCodexBackendObservationSource,
	OwnedCodexBackendFactory,
} from "./instances";
import type { InstanceProcessSettlement } from "./instance-process";
import type { NativeLaunchDescriptor } from "./launch";
import {
	NATIVE_CODEX_OWNED_PROFILE_UNSUPPORTED_CODE,
	NativeClaudeDaemonRestoreError,
	fenceUnsupportedWindowsMarkedDescriptor,
	type NativeCodexOwnedLaunchPlan,
	type NativeCodexOwnedTuiConnection,
} from "./native-cli-launch";
import type { OwnedCodexBackendReady } from "./native-codex-backend";
import type { NativeCodexRootToolEvidenceSink } from "./native-codex-root-item-evidence";
import { isNativeConversationId } from "./native-conversation";
import {
	NativeLaunchArtifacts,
	type NativeLaunchFileObservation,
	type NativeLeaseCleanups,
} from "./native-launch-artifacts";
import {
	OwnedCodexBackend,
	readNativeCodexOwnedPlan,
	type OwnedCodexBackendBinding,
	type OwnedNativeCodexBackendResource,
} from "./native-launch-codex-backend";
import {
	prepareNativeReviewCheckpoint,
	removeNativeReviewDirectory,
	type PreparedNativeReviewCheckpoint,
} from "./native-review-checkpoint";
import { resolveWorkspaceDirectory } from "./profiles";
import { sessionHostStateDir } from "./roster-store";
import { MAX_NATIVE_CLI_ARGS, type NativeCliBackend } from "./session-backend";
import type { OwnedConptyReaderSettlement } from "./windows-conpty-reader";

/**
 * The launch transaction of ONE native CLI row incarnation, from the posted row until
 * everything it acquired beside its PTY has settled.
 *
 * A row gets one launch before its preparation begins, and the launch runs at most once: a
 * restart is a new row with a new launch. It owns the order of the steps, the startup
 * prompt and the provider's staged files, the race against a Stop and a shutdown, the
 * Claude restore wait, the accepted daemon route, and the owned Codex backend. Every late
 * answer therefore reaches the launch it was asked by, and no other.
 *
 * `InstanceProcess` owns the PTY, its exit, and its stop ladder. `InstanceManager` keeps
 * the row: its admission, lifecycle, and published state, the status observer and its
 * lanes, and the spawn itself. The launch asks it through the small interfaces below and
 * never signals a process.
 */

/** What this row was admitted with. Immutable for the launch. */
export interface NativeLaunchAdmission {
	readonly rowId: string;
	readonly backend: NativeCliBackend;
	/** The exact conversation this row restores, when it restores one. */
	readonly resumeConversationId?: string;
	/** The saved Claude daemon route this row may reattach to. */
	readonly attachLaunchId?: string;
	/** #953: present only for the one automatic restoration whose owner opted in to waiting. */
	readonly restoreWait?: { readonly onWaiting: () => void; readonly onConfigBackoff?: () => void };
}

/** What one host gives every native launch. */
export interface NativeLaunchServices {
	readonly provider: NativeCliLaunch | undefined;
	readonly backendFactory: OwnedCodexBackendFactory | undefined;
	readonly claudeAttachSlot: ((rowId: string) => string | undefined) | undefined;
	readonly env: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	readonly leaseCleanups: NativeLeaseCleanups;
}

/** What the caller asked this launch to start. */
export interface NativeLaunchOrder {
	readonly workspace: string;
	readonly createWorkspace?: boolean;
	readonly targetId?: string;
	readonly initialRequest?: { readonly title: string; readonly prompt: string };
	/**
	 * Present only for a freshly cloned workspace: throws once the clone's caller lost its
	 * authority. Such a child also gets its exact workspace as `PWD` and cwd.
	 */
	readonly cloneFence?: () => void;
}

/** The exact child to spawn. */
export type NativeLaunchTarget = Pick<NativeLaunchDescriptor, "file" | "args" | "commandLine" | "env" | "cwd">;

/**
 * What became of one spawn:
 *
 * - `wired`: the child is live and observed;
 * - `detached`: it exited, and its row was closed, while it was being wired;
 * - `unwired`: the child exists but could not be wired, so it is still owned;
 * - `none`: no child exists.
 */
export type NativeChildSpawn = "wired" | "detached" | "unwired" | "none";

/** Why a launch ended in an error row. */
export type NativeLaunchFailure =
	| {
		readonly stage: "preparation";
		readonly namedStartup: boolean;
		readonly refusedOwnedProfile: boolean;
		readonly restoreProblem?: NativeClaudeDaemonRestoreError["reason"];
	}
	/** The synchronous spawn stretch failed before any child existed. */
	| { readonly stage: "spawn"; readonly namedStartup: boolean }
	/** The child exists but is not wired: the row must stop it. */
	| { readonly stage: "wiring" };

/** What the armed observation asks of the provider, and what it can do with the answer. */
export interface NativeLaunchOffer extends Pick<NativeCliLaunchRequest, "nativeHook" | "nativeMcp" | "nativeReview"> {
	/** Present when an inbox slot was armed beside a usable hook bootstrap. */
	readonly claudeInbox?: { readonly requiresMcpLane: boolean };
	readonly codexCallback: boolean;
	readonly codexReconnectRecovery: boolean;
	/** Present only for a lane that can carry a reattached daemon conversation. */
	readonly rememberRouteOwner?: (conversationId: string, ownerConversationId: string) => void;
}

/** The status observation armed for this launch. The manager owns it and all of its lanes. */
export interface NativeLaunchObservation extends NativeLaunchFileObservation {
	/** Arm this run's lanes and state what the provider is asked to prepare. */
	offer(workspace: string): NativeLaunchOffer;
	/** What the provider made of that offer. `route` is the daemon route this launch accepted. */
	providerAnswered(
		descriptor: NativeCliLaunchDescriptor,
		route: NativeClaudeHostedRoute | undefined,
		reviewRequested: boolean,
	): void;
	rootToolEvidence(binding: OwnedCodexBackendBinding): NativeCodexRootToolEvidenceSink | undefined;
	/** This child gets no callback path, so its inbox slot ends before it exists. */
	withdrawInbox(): void;
	/** Bind the observation to the live child, in the same stretch as the spawn. */
	activate(route: NativeClaudeHostedRoute | undefined): void;
	/** End the observation's callbacks. The staged files are not its to release. */
	retire(): void;
}

/** What the row does about its backend's settlement, in the order the launch runs it. */
export interface NativeBackendSettlementSteps {
	/** The backend is settled: withdraw every proof it carried. */
	withdraw(backend: OwnedNativeCodexBackendResource): void;
	/** It is retired: end the lane it carried. */
	endLane(backend: OwnedNativeCodexBackendResource): void;
	/** The launch's files were released if nothing else reads them: finish the row and report it. */
	report(backend: OwnedNativeCodexBackendResource): void;
}

/** The row as its launch sees it. Every answer is read at call time. */
export interface NativeLaunchRow {
	readonly process: InstanceProcessSettlement;
	/** The host began shutting down or was disposed. It never reopens. */
	closing(): boolean;
	/** Resolved as soon as `closing` becomes true. */
	shutdownNotice(): Promise<void>;
	/** This exact row is still the host's. */
	current(): boolean;
	/** A Stop closed this row's admission. */
	stopRequested(): boolean;
	/** Publish the canonical workspace; answers the host's own agent directory. */
	workspaceSelected(workspace: string): string;
	/** Whether this launch would arm a review lane, which needs a checkpoint beforehand. */
	armsReview(): boolean;
	observe(review: PreparedNativeReviewCheckpoint | undefined): NativeLaunchObservation | undefined;
	/** Spawn and wire the child in one synchronous stretch. Never throws. */
	spawn(target: NativeLaunchTarget): NativeChildSpawn;
	launched(): void;
	failed(failure: NativeLaunchFailure): void;
	/** Runs in the same stretch that accepted the backend's readiness. */
	backendReady(backend: OwnedNativeCodexBackendResource, ready: OwnedCodexBackendReady): void;
	readonly backendSettlement: NativeBackendSettlementSteps;
}

/** What one provider race produced; only `provided` carries anything of the provider's. */
type ProviderOutcome =
	| { readonly kind: "provided"; readonly descriptor: NativeCliLaunchDescriptor }
	| { readonly kind: "unsupportedMarked" }
	| {
		readonly kind: "failed";
		readonly refusedOwnedProfile: boolean;
		readonly restoreProblem?: NativeClaudeDaemonRestoreError["reason"];
	}
	| { readonly kind: "aborted" }
	| { readonly kind: "cancelled" };

const SHUTTING_DOWN = "shutting down; native CLI launch aborted before any child existed";
const ROW_STOPPED = "session-host: the row was stopped before its native CLI child existed";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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
 * The descriptor of one provider race, or this launch's fixed redacted refusal. No lane can
 * tell a caller what the operator configured.
 */
function requireProvidedDescriptor(outcome: ProviderOutcome): NativeCliLaunchDescriptor {
	switch (outcome.kind) {
		case "provided":
			return outcome.descriptor;
		case "cancelled":
			throw new Error(ROW_STOPPED);
		case "unsupportedMarked":
			// A fixed, redacted pre-spawn refusal: never an unmarked fallback.
			throw new Error("session-host: the native CLI launch provider returned an unsupported marked Windows descriptor");
		case "aborted":
			throw new Error(SHUTTING_DOWN);
		case "failed":
			throw new Error(outcome.refusedOwnedProfile
				? "session-host: the native CLI launch provider refused an owned Codex backend launch"
				: "session-host: the native CLI launch provider did not produce a descriptor");
	}
}

/**
 * Validate one native CLI launch descriptor the provider composed, against this
 * row's own selected canonical workspace, and return a private copy. The
 * descriptor is the full interactive launch: one executable plus its argv and
 * environment, applied verbatim at spawn. Requiring the cwd to be exactly the
 * selected workspace is what keeps one row = one workspace true for a child this
 * host did not compose; anything else about the provider's argv or environment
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

export class NativeProviderLaunch {
	readonly #admission: NativeLaunchAdmission;
	readonly #services: NativeLaunchServices;
	readonly #row: NativeLaunchRow;
	readonly #artifacts: NativeLaunchArtifacts;
	readonly #restoreWait?: { readonly onWaiting: () => void; readonly onConfigBackoff?: () => void; readonly controller: AbortController };
	readonly #cancelled: Promise<void>;
	#resolveCancelled: () => void = () => undefined;
	/** True until this launch ended: until then a Stop may have nothing else to act on. */
	#pending = true;
	#started = false;
	#observation?: NativeLaunchObservation;
	#attachLaunchId?: string;
	#route?: NativeClaudeHostedRoute;
	#backend?: OwnedCodexBackend;
	#backendGenerations = 0;

	constructor(admission: NativeLaunchAdmission, services: NativeLaunchServices, row: NativeLaunchRow) {
		this.#admission = admission;
		this.#services = services;
		this.#row = row;
		this.#attachLaunchId = admission.attachLaunchId;
		if (admission.restoreWait !== undefined) {
			const { onWaiting, onConfigBackoff } = admission.restoreWait;
			this.#restoreWait = { onWaiting, onConfigBackoff, controller: new AbortController() };
		}
		this.#cancelled = new Promise<void>((fulfill) => { this.#resolveCancelled = fulfill; });
		this.#artifacts = new NativeLaunchArtifacts({
			process: row.process,
			backendUnsettled: () => this.ownsUnsettledBackend(),
			daemonRouted: () => this.#route !== undefined,
		}, services.leaseCleanups);
	}

	/** The one owned Codex backend of this launch, kept after it settled. */
	get backend(): OwnedNativeCodexBackendResource | undefined { return this.#backend; }
	/** How many backend identities this launch minted, so evidence can name its exact one. */
	get backendGenerations(): number { return this.#backendGenerations; }
	/** The daemon route this launch's provider established and this launch accepted. */
	get route(): NativeClaudeHostedRoute | undefined { return this.#route; }
	/** The saved daemon route a restart of this row may reattach to. */
	get attachLaunchId(): string | undefined { return this.#attachLaunchId; }
	/** A fresh named startup may have created a provider thread, even after settlement. */
	get mayHaveCreatedNamedThread(): boolean { return this.#backend?.mayHaveCreatedNamedThread === true; }

	/**
	 * Whether this launch still owns a backend whose settlement is not proven. It is never
	 * inferred from the row's PTY: neither process's end says anything about the other.
	 */
	ownsUnsettledBackend(): boolean {
		return this.#backend !== undefined && !this.#backend.settled;
	}

	/**
	 * Whether a Stop may cancel this launch while it owns no process at all. Only an
	 * owned-capable Codex launch answers yes, from this host's own facts; no provider is
	 * asked what it intends to return.
	 */
	cancellableBeforeChild(): boolean {
		return this.#pending && this.#services.backendFactory !== undefined && this.#admission.backend === "codex";
	}

	/**
	 * End the wait for the provider. A launch that reaches its race later still sees it, and
	 * the restore wait ends with it, so no further inventory probe runs for a stopped row.
	 */
	cancel(): void {
		this.endRestoreWait();
		this.#resolveCancelled();
	}

	/** #953: end the startup-restore wait only, as a host shutdown does for every row. */
	endRestoreWait(): void {
		try {
			this.#restoreWait?.controller.abort();
		} catch {
			// The launch rechecks its admission before it would create anything.
		}
	}

	/** The row failed before its launch could begin: it will never run. */
	forgo(): void {
		this.#pending = false;
	}

	/**
	 * Prepare and start this row's interactive provider child. Every failure is reported to
	 * the row; this never rejects for one.
	 *
	 * What this path deliberately never does is the point of it: no setup admission
	 * and no Pi agent-directory initialization, no Pi launch composition, no status
	 * registration (so no bootstrap token exists for this child anywhere), no
	 * startup payload, no preload/NODE_OPTIONS or title-columns environment, and no
	 * Pi status source. The injected provider owns the executable, argv, and
	 * provider-side environment sanitization.
	 */
	async run(order: NativeLaunchOrder): Promise<void> {
		if (this.#started || !this.#pending) {
			throw new Error("session-host: a native CLI launch runs at most once");
		}
		this.#started = true;
		const namedStartupTitle = this.#admission.backend === "codex" ? order.initialRequest?.title : undefined;
		const namedStartup = namedStartupTitle !== undefined;
		let refusedOwnedProfile = false;
		let restoreProblem: NativeClaudeDaemonRestoreError["reason"] | undefined;
		try {
			// 1. The selected workspace is the only setup fact this row needs: an existing
			// absolute directory, resolved by the host's one shared resolver, so a native row
			// accepts exactly the spellings a Pi row accepts. An opted-in row first ensures the
			// directory exists through that same resolver.
			order.cloneFence?.();
			const workspace = resolveWorkspaceDirectory(order.workspace, "the native CLI workspace", {
				createWorkspace: order.createWorkspace === true,
			});
			const agentDir = this.#row.workspaceSelected(workspace);
			// 1b. The startup prompt is staged BEFORE the provider runs, so the files are never
			// hidden inside a pending provider promise.
			const initialPrompt = order.initialRequest === undefined
				? undefined : this.#artifacts.stagePrompt(order.initialRequest);

			// One macrotask yield so concurrent create/shutdown interleavings are real.
			await new Promise<void>((resolve) => setImmediate(resolve));
			if (this.#row.closing()) throw new Error(SHUTTING_DOWN);

			// 2. Resolve the provider's full interactive descriptor before the spawn stretch.
			const provider = this.#services.provider;
			if (provider === undefined) {
				// create() refused this combination already; it still never becomes a Pi launch.
				throw new Error("session-host: this host has no native CLI launch provider");
			}
			// #1055: a launch that would arm a review lane prepares that lane's checkpoint
			// directory first, asynchronously, which keeps the fixed Windows creator off the
			// event loop. Every other launch arms in this same stretch.
			const armsReview = this.#row.armsReview();
			const review = armsReview
				? await prepareNativeReviewCheckpoint({ id: this.#admission.rowId, agentDir }, this.#admission.backend)
				: undefined;
			const offer = this.#armObservation(workspace, armsReview, review, order.cloneFence);
			const attachSlot = this.#admission.backend === "claude"
				&& offer?.nativeMcp !== undefined && offer.nativeHook !== undefined
				? this.#services.claudeAttachSlot?.(this.#admission.rowId) : undefined;
			const request = this.#composeRequest(order, workspace, agentDir, offer, attachSlot, initialPrompt);
			const outcome = await this.#raceProvider(() => {
				order.cloneFence?.();
				return provider(this.#admission.backend, request);
			});
			// The provider ran across an await: a shutdown that began meanwhile takes this launch.
			if (this.#row.closing()) throw new Error(SHUTTING_DOWN);
			if (outcome.kind === "failed") {
				({ refusedOwnedProfile, restoreProblem } = outcome);
			}
			const provided = requireProvidedDescriptor(outcome);
			const descriptor = validatedNativeCliDescriptor(provided, workspace);
			if (attachSlot !== undefined) this.#acceptRoute(provided.claudeAttachRouting, offer);
			this.#observation?.providerAnswered(provided, this.#route, offer?.nativeReview !== undefined);

			// 2b. Only a provider constructed in owned mode attaches a plan, and only such a
			// launch starts a backend. Its TUI is rendered from that backend's own connection,
			// so a launch that never became ready never spawns a TUI at all.
			const reading = readNativeCodexOwnedPlan(provided);
			if (reading.state === "malformed") {
				throw new Error("session-host: the owned Codex backend plan is unusable");
			}
			const plan = reading.state === "plan" ? reading.plan : undefined;
			if (namedStartup && plan === undefined) {
				throw new Error("session-host: a named Codex startup requires an owned backend");
			}
			let tui: { readonly plan: NativeCodexOwnedLaunchPlan; readonly connection: NativeCodexOwnedTuiConnection } | undefined;
			if (plan !== undefined) {
				// The race already answers a Stop during preparation; one that wins by a microtask
				// must still not end up with a backend and a TUI behind it.
				if (this.#row.stopRequested()) throw new Error(ROW_STOPPED);
				order.cloneFence?.();
				const backend = this.#startBackend(plan, workspace, namedStartupTitle, offer?.codexReconnectRecovery === true);
				const ready = await backend.awaitReady({
					namedStartup,
					shutdownNotice: () => this.#row.shutdownNotice(),
					closing: () => this.#row.closing(),
					rowCurrent: () => this.#row.current(),
				}, (accepted) => this.#row.backendReady(backend, accepted));
				// THE final fence, re-proved on THIS continuation: returning from an await is itself
				// a gap in which a Stop, a shutdown, or the backend's own exit can land. Everything
				// below is synchronous, so no TUI, and no read of its private connection material,
				// follows a backend this launch may no longer use.
				if (this.#row.closing() || this.#row.stopRequested() || !this.#row.current() || !backend.usable()) {
					throw new Error("session-host: the owned Codex backend is no longer available for TUI startup");
				}
				tui = { plan, connection: backend.takeTuiConnection(ready, namedStartup) };
			}

			// 3. Synchronous spawn stretch: nothing yields until the child is wired, so ownership
			// is recorded before any child callback can fire.
			const spawned = this.#spawnChild(() => {
				const target = tui === undefined
					? descriptor : validatedNativeCliDescriptor(tui.plan.renderTui(tui.connection), workspace);
				this.#proveSpawnAdmission(namedStartup);
				order.cloneFence?.();
				return order.cloneFence === undefined
					? target : { ...target, env: { ...target.env, PWD: workspace }, cwd: workspace };
			});
			if (spawned === "detached") return;
			if (spawned === "unwired") {
				// A child exists, so its staged files stay until its real exit.
				this.#backend?.retire();
				this.#observation?.retire();
				this.#row.failed({ stage: "wiring" });
				return;
			}
			if (spawned === "none") {
				this.#abandon();
				this.#row.failed({ stage: "spawn", namedStartup });
				return;
			}
			this.#observation?.activate(this.#route);
			this.#row.launched();
		} catch {
			this.#abandon();
			this.#row.failed({
				stage: "preparation", namedStartup, refusedOwnedProfile,
				...(restoreProblem === undefined ? {} : { restoreProblem }),
			});
		} finally {
			this.#pending = false;
		}
	}

	/**
	 * Arm the OPTIONAL status observation before the provider runs, so the bootstraps it
	 * hands over are this launch's own and no child can exist whose source is not bound yet.
	 *
	 * Whatever ends the stretch before the arming consumed a prepared checkpoint, the
	 * directory goes back through its identity-checked removal; once consumed, the lane owns
	 * that removal.
	 */
	#armObservation(
		workspace: string,
		reviewAwaited: boolean,
		review: PreparedNativeReviewCheckpoint | undefined,
		cloneFence: (() => void) | undefined,
	): NativeLaunchOffer | undefined {
		try {
			if (reviewAwaited) {
				// The preparation was an await, whatever it answered: a stopped row's status
				// source is never armed, and its provider is never consulted.
				if (this.#row.closing()) throw new Error(SHUTTING_DOWN);
				if (this.#row.stopRequested() || !this.#row.current()) throw new Error(ROW_STOPPED);
			}
			cloneFence?.();
			this.#observation = this.#row.observe(review);
		} finally {
			if (review !== undefined && !review.consumed) removeNativeReviewDirectory(review.checkpoint);
		}
		const observation = this.#observation;
		if (observation === undefined) return undefined;
		const offer = observation.offer(workspace);
		this.#artifacts.expect(observation, {
			mcp: offer.nativeMcp !== undefined, review: offer.nativeReview !== undefined,
		});
		return offer;
	}

	/** One optional field per armed capability; a launch without it sends no field at all. */
	#composeRequest(
		order: NativeLaunchOrder,
		workspace: string,
		agentDir: string,
		offer: NativeLaunchOffer | undefined,
		attachSlot: string | undefined,
		initialPrompt: NativeCliInitialPrompt | undefined,
	): NativeCliLaunchRequest {
		const { backend, resumeConversationId } = this.#admission;
		const wait = this.#restoreWait;
		const inbox = offer?.claudeInbox !== undefined
			&& (!offer.claudeInbox.requiresMcpLane || offer.nativeMcp !== undefined)
			? offer.claudeInbox : undefined;
		return {
			workspace,
			env: { ...this.#services.env, ...(order.cloneFence === undefined ? {} : { PWD: workspace }) },
			...(order.targetId === undefined ? {} : { targetId: order.targetId }),
			...(offer?.nativeHook === undefined ? {} : { nativeHook: offer.nativeHook }),
			...(offer?.nativeMcp === undefined ? {} : { nativeMcp: offer.nativeMcp }),
			...(offer?.nativeReview === undefined ? {} : { nativeReview: offer.nativeReview }),
			...(resumeConversationId === undefined ? {} : { resumeConversationId }),
			...(attachSlot === undefined ? {} : { claudeAttachRouting: {
				stateRoot: sessionHostStateDir(agentDir), slotId: attachSlot,
				...(this.#attachLaunchId === undefined ? {} : { launchId: this.#attachLaunchId }),
			} }),
			...(wait === undefined ? {} : { claudeRestoreWait: {
				onWaiting: wait.onWaiting, onConfigBackoff: wait.onConfigBackoff, signal: wait.controller.signal,
			} }),
			...(initialPrompt === undefined ? {} : { initialPrompt }),
			...(inbox === undefined ? {} : { claudeInboxCompatibility: true }),
			...(inbox?.requiresMcpLane === true ? { claudeInboxRequiresNativeMcp: true } : {}),
			// #682 (Codex callback): only beside this run's own registered MCP lane.
			...(offer?.codexCallback === true && backend === "codex" && offer.nativeMcp !== undefined
				? { codexCallbackCompatibility: true } : {}),
		};
	}

	/**
	 * Run the provider and race its answer against the host's shutdown and this row's own
	 * cancellation, never against a timeout.
	 *
	 * Both outcome handlers are attached to the provider promise itself, so EVERY
	 * fulfillment is accounted for, including one that arrives after this launch was already
	 * abandoned: a late or discarded descriptor can never strand what it staged, and a late
	 * rejection never surfaces as unhandled. This returns the race itself, so the caller
	 * re-proves its own admission in the same turn the race settles.
	 */
	#raceProvider(
		launch: () => NativeCliLaunchDescriptor | Promise<NativeCliLaunchDescriptor>,
	): Promise<ProviderOutcome> {
		const pendingProvider = Promise.resolve().then(launch);
		return Promise.race([
			pendingProvider.then(
				(descriptor): ProviderOutcome => {
					// #911/#912 Windows: this host has no supported consumer for a marked Windows
					// descriptor, so every fulfillment is classified FIRST, without running any of
					// the answer's code and before any of its properties is read.
					const fence = fenceUnsupportedWindowsMarkedDescriptor(descriptor);
					if (fence.fence === "unauthenticated" || (fence.fence === "opaque" && this.#services.platform === "win32")) {
						return { kind: "unsupportedMarked" };
					}
					this.#artifacts.adopt(descriptor);
					return { kind: "provided", descriptor };
				},
				(error: unknown): ProviderOutcome => ({
					kind: "failed",
					refusedOwnedProfile: isOwnedCodexProfileRefusal(error),
					restoreProblem: error instanceof NativeClaudeDaemonRestoreError ? error.reason : undefined,
				}),
			),
			this.#row.shutdownNotice().then((): ProviderOutcome => ({ kind: "aborted" })),
			this.#cancelled.then((): ProviderOutcome => ({ kind: "cancelled" })),
		]);
	}

	/** Accept the daemon route only for the exact conversation and saved route admitted here. */
	#acceptRoute(route: NativeClaudeHostedRoute | undefined, offer: NativeLaunchOffer | undefined): void {
		if (route === undefined) return;
		const expected = this.#admission.resumeConversationId;
		if (!isNativeConversationId(route.conversationId) || !/^[0-9a-f]{32}$/u.test(route.launchId)
			|| (expected !== undefined && expected !== route.conversationId)
			|| (route.attached && (this.#attachLaunchId !== route.launchId || offer?.rememberRouteOwner === undefined))) {
			throw new Error("session-host: Claude daemon route does not match the admitted exact conversation");
		}
		this.#route = route;
		if (route.ownerConversationId !== undefined) {
			offer?.rememberRouteOwner?.(route.conversationId, route.ownerConversationId);
		}
	}

	/** The accepted route was saved, so a restart may use it. A replaced route answers false. */
	routeSaved(route: Pick<NativeClaudeHostedRoute, "conversationId">): boolean {
		if (this.#route === undefined || this.#route !== route) return false;
		this.#attachLaunchId = this.#route.launchId;
		return true;
	}

	/**
	 * Start this launch's one owned Codex backend and retain it SYNCHRONOUSLY, before
	 * anything is awaited: from then until its settlement, every stop, removal, disposal,
	 * and failure reaches it.
	 */
	#startBackend(
		plan: NativeCodexOwnedLaunchPlan,
		workspace: string,
		namedStartupTitle: string | undefined,
		reconnectRecovery: boolean,
	): OwnedCodexBackend {
		const factory = this.#services.backendFactory;
		if (factory === undefined) {
			// The provider prepared an owned launch this host cannot honor. Refusing is the only
			// honest answer: no backend, no TUI, and no Pi or standalone fallback.
			throw new Error("session-host: this host has no owned Codex backend factory");
		}
		const generation = this.#backendGenerations;
		this.#backendGenerations = generation + 1;
		const backend = OwnedCodexBackend.start({
			factory, generation, plan, workspace, reconnectRecovery, namedStartupTitle,
			resumeConversationId: this.#admission.resumeConversationId,
			rootToolEvidence: (binding) => this.#observation?.rootToolEvidence(binding),
		});
		this.#backend = backend;
		backend.onSettled(() => this.#backendSettled(backend));
		return backend;
	}

	/** The last admission check, in the stretch that spawns: a refusal here creates nothing. */
	#proveSpawnAdmission(namedStartup: boolean): void {
		// #911/#912: native Windows Claude has ONE callback path, the managed route this
		// launch's provider published. Every other Windows child gets no inbox transport.
		if (this.#services.platform === "win32" && this.#route?.windowsManaged !== true) {
			this.#observation?.withdrawInbox();
		}
		if (namedStartup && this.#backend?.usable() !== true) {
			throw new Error("session-host: the owned Codex backend closed before named TUI spawn");
		}
		if (this.#row.closing() || this.#row.stopRequested() || !this.#row.current()) {
			throw new Error("session-host: native CLI launch admission closed before spawn");
		}
	}

	#spawnChild(prepare: () => NativeLaunchTarget): NativeChildSpawn {
		let target: NativeLaunchTarget;
		try {
			target = prepare();
		} catch {
			return "none";
		}
		return this.#row.spawn(target);
	}

	/** Record the spawned child's required reader, before anything can report its exit. */
	attachReader(reader: OwnedConptyReaderSettlement | undefined): void {
		this.#artifacts.attachReader(reader);
	}

	/**
	 * No child of this launch will ever exist. Its files go now, or when a provider that
	 * answers later hands them over. A backend it started is asked to stop and keeps the
	 * files until it settles.
	 */
	#abandon(): void {
		this.#backend?.retire();
		this.#observation?.retire();
		this.#artifacts.abandon();
	}

	/** Offer this backend's private facts to an observer, once, while it is still usable. */
	takeBackendObservation(): NativeOwnedCodexBackendObservationSource | undefined {
		return this.#backend?.takeObservationSource();
	}

	/** Request the owned backend's termination. It stays owned until its own settlement. */
	retireBackend(): void {
		this.#backend?.retire();
	}

	/** Retire the backend and wait a bounded time. True only for positive settlement, or none owned. */
	stopBackend(budgetMs: number): Promise<boolean> {
		if (this.#backend === undefined) return Promise.resolve(true);
		this.#backend.retire();
		return this.#backend.settledWithin(budgetMs);
	}

	/** The row witnessed a settlement: release the files no process can still read. */
	releaseFiles(): void {
		this.#artifacts.release();
	}

	#backendSettled(backend: OwnedCodexBackend): void {
		const steps = this.#row.backendSettlement;
		steps.withdraw(backend);
		// A settled backend is no longer one a TUI may start on.
		backend.retire();
		steps.endLane(backend);
		this.#artifacts.release();
		steps.report(backend);
	}
}
