import type {
	NativeCliNativeReviewLaunchOption,
	NativeHookSourceRegistrar,
	NativeMcpLaneActivityContribution,
	NativeMcpLaneRunScope,
	NativeReviewBackgroundReading,
	NativeReviewBackgroundRequest,
	NativeReviewCoordinatorHandle,
	NativeReviewLaneOwner,
	NativeStatusObserver,
} from "./instances";
import type { NativeReviewRegistration } from "./broker";
import type { OwnedCodexBackendReady } from "./native-codex-backend";
import type { NativeCodexRootToolEvidenceSink } from "./native-codex-root-item-evidence";
import type { NativeCodexTuiRootCallbackFactsReader } from "./native-codex-tui-root-facts";
import { isNativeConversationId } from "./native-conversation";
import type { NativeHookEvent } from "./native-hook-protocol";
import { attachParentReview } from "./native-parent-review";
import { readNativeReviewLaunchOutcome } from "./native-launch-artifacts";
import {
	ownedCodexBackendKnownEnded,
	type OwnedCodexBackendBinding,
	type OwnedNativeCodexBackendResource,
} from "./native-launch-codex-backend";
import {
	removeNativeReviewDirectory,
	type OwnedNativeReviewDirectory,
	type PreparedNativeReviewCheckpoint,
} from "./native-review-checkpoint";
import { ManagedReviewContinuations } from "./native-review-continuations";
import type { NativeReviewCaptureScope } from "./native-review-coordinator";
import {
	parseNativeReviewBootstrap,
	restrictClaudeReviewManagedEvidence,
	type NativeReviewBootstrap,
	type NativeReviewRequest,
	type NativeReviewToolObservation,
	type NativeReviewVerdict,
} from "./native-review-hook-protocol";
import type { NativeCliBackend, SessionBackend } from "./session-backend";

/**
 * The OPTIONAL automatic review lane of hosted Claude and Codex runs (#736): its
 * arming, the evidence and activity it accepts, what it can prove about a turn or a
 * conversation, and its disposal.
 *
 * {@link NativeReviewEvidenceOwner} is one host's owner. It holds the coordinator
 * factory, the broker's review registrar, the versions of managed work its censuses
 * report, and every disposal still outstanding. {@link NativeReviewRun} is one launched
 * run's lane, and no part of its state is readable from outside.
 *
 * `InstanceManager` keeps the row, the status run, the MCP lane, the process, and the
 * launch. It answers this module's questions through {@link NativeReviewRunScope} and
 * reports lifecycle edges by calling the run. The staged hook files belong to the
 * launch owner. Nothing here adds a listener, queue, retry, review policy, or provider
 * control, and no failure here can retire a run's status source or fail its launch.
 */

/** What the manager can say about a run while it is still its row's current run. */
export interface NativeReviewRunFacts {
	/** The row's backend now; a lane acts only while it matches its own. */
	readonly backend: SessionBackend | undefined;
	readonly workspace: string;
	readonly observer?: Pick<NativeStatusObserver, "readReviewBackground" | "confirmQueuedReviewPrompt">;
	readonly hostDisposed: boolean;
	/** No stop of this row or of the host has begun. */
	readonly admissionOpen: boolean;
	/** Admission is open and the row's own live child would accept input now. */
	readonly inputAdmissible: boolean;
	/** The run's one status capture still names the row's process and observer generation. */
	readonly captureCurrent: boolean;
	/** The conversation this row proved and still holds live. */
	readonly provedConversationId?: string;
	readonly codexBackendGeneration?: number;
}

/** The conversation the run's MCP lane is bound to. */
export interface NativeReviewManagedConversation {
	readonly conversationId: string;
	/** Claude's current provider id, when it differs from the owner's. */
	readonly providerId?: string;
	/** Created once per lane scope at its first proved call, so it also identifies the scope. */
	readonly runScope?: NativeMcpLaneRunScope;
}

/** Everything one run's lane may ask about that exact run. Each answer is read at call time. */
export interface NativeReviewRunScope {
	/** Undefined once the run is retired, replaced, or its row is gone. */
	current(): NativeReviewRunFacts | undefined;
	/** Not fenced on the run: an ended scope says so through its own signal. */
	managedConversation(): NativeReviewManagedConversation | undefined;
	/** The backend the row retains now. Not fenced on the run. */
	codexBackend(): OwnedNativeCodexBackendResource | undefined;
	/** Whether the run's observer matched the row's workspace for exactly this relay selection. */
	codexWorkspaceProved(
		resource: OwnedNativeCodexBackendResource, threadId: string, connectionId: string, selection: number,
	): boolean;
}

/** Validated reads of the MCP lane owner's managed work. */
export interface NativeReviewManagedWork {
	published(run: NativeMcpLaneRunScope): NativeMcpLaneActivityContribution;
	/** A fresh census read; never rejects. */
	readCurrent(run: NativeMcpLaneRunScope): Promise<NativeMcpLaneActivityContribution>;
	landingConflicts(run: NativeMcpLaneRunScope): readonly string[];
}

export interface NativeReviewCodexRoot {
	readonly threadId: string;
	readonly selection: number;
	readonly connectionId?: string;
}

export interface NativeReviewEvidenceOwnerOptions {
	readonly lanes: NativeReviewLaneOwner;
	readonly registrar: NativeHookSourceRegistrar;
	/** This host's own MCP server; only its managed payloads are kept as evidence. */
	readonly managedServerName?: string;
	/** Absent when the host's MCP lane owner publishes no activity. */
	readonly managedWork?: NativeReviewManagedWork;
	readonly codexRoot: (resource: OwnedNativeCodexBackendResource) => NativeReviewCodexRoot | undefined;
	readonly codexBackendLive: (resource: OwnedNativeCodexBackendResource) => boolean;
}

type ConflictsWithLiveTurn = (protectedTurn?: string, pending?: boolean) => boolean;

/** How one authenticated request relates to the turn its run is capturing. */
interface ReviewCapture {
	readonly scope?: NativeReviewCaptureScope;
	readonly conflictsWithLiveTurn?: ConflictsWithLiveTurn;
}

/** One ready backend's private readers of the review turn. */
interface CodexTurnReaders {
	turnSignal?: NonNullable<NativeCodexTuiRootCallbackFactsReader["reviewTurnSignal"]>;
	callbackFacts?: NativeCodexTuiRootCallbackFactsReader["callbackFacts"];
}

/** One armed lane. Its object identity, held in the run's slot, decides whether it may act. */
interface ReviewLane {
	readonly handle: NativeReviewCoordinatorHandle;
	readonly checkpoint: OwnedNativeReviewDirectory;
	/**
	 * Owned Codex only: the host's stable review-hook directory. Every Codex row shares
	 * it, and it outlives every lane because the trusted hook definition names its path.
	 */
	readonly codexHookDirectory?: string;
	registration?: NativeReviewRegistration;
	/**
	 * This module's own parsed copy, set only after it named this exact row and backend.
	 * The registration is a foreign object, so its bootstrap is never read again.
	 */
	bootstrap?: NativeReviewBootstrap;
	/** The launch staged this backend's own evidence hooks. */
	evidencePrepared: boolean;
	/** Presentation only; not authority to review. */
	requestObserved: boolean;
	/** Codex only: revoked as soon as the run loses its status capture. */
	captureLifetime?: AbortController;
	/** Codex only: a selected root was seen once, so losing it later is a conflict. */
	codexRootObserved: boolean;
	/** Keyed by the exact backend that became ready, so no other one can answer. */
	readonly codexReaders: WeakMap<OwnedNativeCodexBackendResource, CodexTurnReaders>;
}

/** The launch route whose receipt proves that a backend's evidence hooks were staged. */
const EVIDENCE_ROUTES: Readonly<Record<NativeCliBackend, string>> = {
	claude: "claude-plugin-dir",
	codex: "codex-owned-backend-config",
};

const UNPROVED_BACKGROUND: NativeReviewBackgroundReading = Object.freeze({ tasks: null, shells: null });

/** What one run needs from its host's owner. */
interface NativeReviewRunHost extends NativeReviewEvidenceOwnerOptions {
	managedWorkVersion(run: NativeMcpLaneRunScope): string;
	dispose(handle: NativeReviewCoordinatorHandle, checkpoint: OwnedNativeReviewDirectory): void;
}

export interface NativeReviewRunInput {
	readonly rowId: string;
	readonly backend: NativeCliBackend;
	/** The row's workspace at arming; recovery proof holds only while the row keeps it. */
	readonly workspace: string;
	readonly scope: NativeReviewRunScope;
}

/** One host's review lanes: what they share, and every disposal they started. */
export class NativeReviewEvidenceOwner {
	readonly #host: NativeReviewRunHost;
	/**
	 * How often each lane run's published managed work rose or stopped being known,
	 * beside its last published count (`null` for unknown). Compared, never counted.
	 */
	readonly #managedStarts = new WeakMap<NativeMcpLaneRunScope, { readonly sequence: number; count: number; active: number | null }>();
	#managedStartsSequence = 0;
	readonly #disposals = new Set<Promise<void>>();

	constructor(options: NativeReviewEvidenceOwnerOptions) {
		this.#host = {
			...options,
			managedWorkVersion: (run) => this.#managedWorkVersion(run),
			dispose: (handle, checkpoint) => this.#dispose(handle, checkpoint),
		};
	}

	/**
	 * Whether a launch of this backend can arm a lane at all. The launch path prepares a
	 * checkpoint directory, which costs it an await, only when this is true.
	 */
	canArm(backend: NativeCliBackend): boolean {
		return typeof this.#host.registrar.registerNativeReviewSource === "function"
			&& (backend === "claude" || backend === "codex");
	}

	/** One run's lane, not armed yet. The caller keeps it before arming, so callbacks can find it. */
	openRun(input: NativeReviewRunInput): NativeReviewRun {
		return new NativeReviewRun(this.#host, input);
	}

	/** Advance one MCP lane run's version when its published work rose, or stopped being known. */
	managedWorkChanged(run: NativeMcpLaneRunScope): void {
		const { managedWork } = this.#host;
		if (managedWork === undefined) return;
		let starts = this.#managedStarts.get(run);
		if (starts === undefined) {
			starts = { sequence: ++this.#managedStartsSequence, count: 0, active: 0 };
			this.#managedStarts.set(run, starts);
		}
		const contribution = managedWork.published(run);
		const active = contribution.status === "unknown" ? null : contribution.status === "known" ? contribution.count : 0;
		if (active === null ? starts.active !== null : active > (starts.active ?? 0)) starts.count += 1;
		starts.active = active;
	}

	/**
	 * Wait for every disposal started so far, including the directory removal each one
	 * schedules. A coordinator that disposes by retiring another row's lane can add to the
	 * set while this waits, so it loops until the set is empty.
	 */
	async waitForDisposals(): Promise<void> {
		while (this.#disposals.size > 0) {
			const outstanding = [...this.#disposals];
			await Promise.allSettled(outstanding);
			for (const settled of outstanding) this.#disposals.delete(settled);
		}
	}

	/** No managed work so far is always `"0"`, so binding an MCP lane is not a change. */
	#managedWorkVersion(run: NativeMcpLaneRunScope): string {
		const starts = this.#managedStarts.get(run);
		const version = starts === undefined || starts.count === 0 ? "0" : `${starts.sequence}:${starts.count}`;
		const outcomes = ManagedReviewContinuations.forRun(run)?.revision;
		return outcomes ? `${version}:${outcomes}` : version;
	}

	/**
	 * Dispose one coordinator without suspending the caller, which may be a stop, exit, or
	 * removal path. The lane's private directory goes only after the coordinator said it is
	 * done, and only if it is still the directory this host made.
	 */
	#dispose(handle: NativeReviewCoordinatorHandle, checkpoint: OwnedNativeReviewDirectory): void {
		let disposal: Promise<unknown>;
		try {
			disposal = Promise.resolve(handle.dispose());
		} catch {
			disposal = Promise.resolve();
		}
		const tracked: Promise<void> = disposal.then(
			() => undefined,
			() => undefined,
		).then(() => {
			this.#disposals.delete(tracked);
			removeNativeReviewDirectory(checkpoint);
		});
		this.#disposals.add(tracked);
	}
}

/**
 * One launched run's review lane, from before its provider child exists until the run
 * retires. Before arming, and after the lane ended for any reason, every operation is
 * inert. A lane never comes back: a restart is a new run.
 */
export class NativeReviewRun {
	readonly #host: NativeReviewRunHost;
	readonly #rowId: string;
	readonly #backend: NativeCliBackend;
	readonly #workspace: string;
	readonly #scope: NativeReviewRunScope;
	#lane: ReviewLane | undefined;
	/**
	 * #1217: the Claude conversation whose own root `SessionEnd` arrived. The row keeps
	 * that id as its restart identity, so recovery needs this to tell the two apart.
	 */
	#endedClaudeConversationId: string | undefined;

	constructor(host: NativeReviewRunHost, input: NativeReviewRunInput) {
		this.#host = host;
		this.#rowId = input.rowId;
		this.#backend = input.backend;
		this.#workspace = input.workspace;
		this.#scope = input.scope;
	}

	/* ---------------------------------------------------------------- arming */

	/**
	 * Arm the lane synchronously, before the provider child exists. Returns whether this
	 * took responsibility for the prepared checkpoint; {@link launchOption} says whether a
	 * lane is there. Every failure is contained and means only "no automatic review".
	 *
	 * The factory is asked first, because `undefined` is the host's own per-backend opt-in
	 * being off. The broker registration comes last, so no review source ever exists for a
	 * row without a coordinator, and no coordinator without a directory to work in.
	 */
	arm(prepared: PreparedNativeReviewCheckpoint): boolean {
		const { registrar } = this.#host;
		const register = registrar.registerNativeReviewSource;
		if (this.#lane !== undefined || typeof register !== "function") return false;
		const { checkpoint } = prepared;
		const handle = this.#createCoordinator(checkpoint);
		if (handle === undefined) {
			removeNativeReviewDirectory(checkpoint);
			return true;
		}
		const codexHookDirectory = this.#backend === "codex" ? prepared.codexHookDirectory?.path : undefined;
		// A Codex lane without the stable directory has nowhere to keep the shim its
		// trusted hook names.
		if ((this.#backend === "codex" && codexHookDirectory === undefined) || !isUsableCoordinator(handle)) {
			this.#host.dispose(handle, checkpoint);
			return true;
		}
		const lane: ReviewLane = {
			handle,
			checkpoint,
			...(codexHookDirectory === undefined ? {} : { codexHookDirectory }),
			evidencePrepared: false,
			requestObserved: false,
			codexRootObserved: false,
			codexReaders: new WeakMap(),
		};
		// Current before it is registered, so a registrar may already deliver to it.
		this.#lane = lane;
		let registration: NativeReviewRegistration;
		try {
			registration = register.call(registrar, this.#rowId, this.#backend, {
				onReviewRequest: (request, signal) => this.#onReviewRequest(lane, request, signal),
				...(this.#backend === "claude" ? {
					onToolObservation: (observation: NativeReviewToolObservation) => this.#onClaudeToolObservation(lane, observation),
				} : {}),
			});
		} catch {
			this.retire();
			return true;
		}
		const bootstrap = this.#trustedBootstrap(registration);
		if (bootstrap === undefined) {
			// A half-built, foreign, or malformed registration is released, never trusted.
			try {
				(registration as { release?: () => void } | null | undefined)?.release?.();
			} catch {
				// The broker owns its own refusal to release.
			}
			this.retire();
			return true;
		}
		lane.registration = registration;
		lane.bootstrap = bootstrap;
		return true;
	}

	#createCoordinator(checkpoint: OwnedNativeReviewDirectory): NativeReviewCoordinatorHandle | undefined {
		// The chain starts at the canonical agent directory.
		const agentDir = checkpoint.chain[0]?.path;
		try {
			const handle = this.#host.lanes.create({
				rowId: this.#rowId,
				backend: this.#backend,
				workspace: this.#workspace,
				checkpointAgentDir: checkpoint.path,
				backgroundCensus: (request) => this.#backgroundCensus(request),
				managedTaskCensus: (sessionId) => this.#managedTaskCensus(sessionId),
				managedTaskRevision: (sessionId) => this.#managedTaskRevision(sessionId),
				pendingTaskResults: (sessionId) => this.#continuations(sessionId)?.tasks ?? [],
				landingConflicts: (sessionId) => this.#landingConflicts(sessionId),
				confirmQueuedReviewPrompt: (sessionId, previousId, nextId, prompt) =>
					this.#confirmQueuedPrompt(sessionId, previousId, nextId, prompt),
				...(agentDir === undefined ? {} : { recovery: {
					agentDir,
					verified: (sessionId: string) => this.#conversationVerified(sessionId),
				} }),
			});
			return handle !== null && typeof handle === "object" ? handle : undefined;
		} catch {
			return undefined;
		}
	}

	/** Every read of the foreign registration is contained here; a throw is no trust. */
	#trustedBootstrap(registration: unknown): NativeReviewBootstrap | undefined {
		try {
			const release = (registration as { release?: unknown } | null | undefined)?.release;
			const candidate = parseNativeReviewBootstrap(
				(registration as { bootstrap?: unknown } | null | undefined)?.bootstrap,
			);
			return typeof release === "function" && candidate !== undefined
				&& candidate.backend === this.#backend && candidate.instanceId === this.#rowId ? candidate : undefined;
		} catch {
			return undefined;
		}
	}

	/* ------------------------------------------------------ launch lifecycle */

	/** What the launch request carries for this lane, or `undefined` for an unchanged launch. */
	launchOption(): NativeCliNativeReviewLaunchOption | undefined {
		const lane = this.#lane;
		if (lane?.bootstrap === undefined || this.#scope.current() === undefined) return undefined;
		const { bootstrap, codexHookDirectory } = lane;
		return codexHookDirectory === undefined ? { bootstrap } : { bootstrap, codexHookDirectory };
	}

	/**
	 * Record what the provider made of the option. Anything but `prepared`, silence
	 * included, ends this lane and nothing else of the run: losing an added capability is
	 * no reason to stop observing the row. `requested` is whether the launch carried it.
	 */
	launchOutcome(descriptor: unknown, requested: boolean): void {
		const lane = this.#lane;
		const facts = this.#scope.current();
		if (lane === undefined || facts === undefined) return;
		const outcome = readNativeReviewLaunchOutcome(descriptor);
		if (outcome === undefined || outcome.review !== "prepared") {
			this.retire();
			return;
		}
		try {
			if (requested && facts.backend === this.#backend && outcome.backend === this.#backend
				&& outcome.route === EVIDENCE_ROUTES[this.#backend]) {
				lane.evidencePrepared = true;
			}
		} catch {
			// An unreadable receipt proves no evidence hooks and changes nothing else.
		}
	}

	/** An attached Claude job still runs the evidence hooks its original launch staged. */
	claudeAttachPrepared(requested: boolean): void {
		if (this.#lane !== undefined && this.#backend === "claude" && requested) this.#lane.evidencePrepared = true;
	}

	/** The run's one status capture was just minted for its live child. */
	captureActivated(): void {
		const lane = this.#lane;
		if (lane !== undefined && this.#backend === "codex" && lane.evidencePrepared) {
			lane.captureLifetime ??= new AbortController();
		}
	}

	/** The observer generation behind that capture is gone. The lane stays, without turn proof. */
	captureLost(): void {
		this.#lane?.captureLifetime?.abort();
	}

	/** Bind this lane to the private turn readers of the backend that just became ready. */
	codexBackendReady(resource: OwnedNativeCodexBackendResource, ready: OwnedCodexBackendReady): void {
		const lane = this.#lane;
		if (lane === undefined || this.#backend !== "codex" || !lane.evidencePrepared) return;
		const readers: CodexTurnReaders = {};
		lane.codexReaders.set(resource, readers);
		try {
			const reader = ready.tuiRootCallbackFacts;
			const turnSignal = reader?.reviewTurnSignal;
			if (typeof turnSignal === "function") readers.turnSignal = turnSignal.bind(reader);
			const callbackFacts = reader?.callbackFacts;
			if (typeof callbackFacts === "function") readers.callbackFacts = callbackFacts.bind(reader);
		} catch {
			// Without the owned proof, only the historical workspace path is available.
		}
	}

	/** Whether the evidence hooks are staged, and whether a request ever arrived through them. */
	presentation(): { readonly prepared: boolean; readonly observed: boolean } {
		const prepared = this.#lane?.evidencePrepared === true;
		return { prepared, observed: prepared && this.#lane?.requestObserved === true };
	}

	/**
	 * End the lane, once and synchronously: turn proof first, then the registration so no
	 * later request can arrive, then the coordinator. Never throws.
	 */
	retire(): void {
		const lane = this.#lane;
		if (lane === undefined) return;
		this.#lane = undefined;
		lane.captureLifetime?.abort();
		try {
			lane.registration?.release();
		} catch {
			// The broker owns its own refusal to release; the token is gone either way.
		}
		this.#host.dispose(lane.handle, lane.checkpoint);
	}

	/* -------------------------------------------------- activity and evidence */

	/**
	 * One authenticated Claude hook event. Only a completed ROOT tool call is activity
	 * (#754), whatever the tool: its name is never a read-only exemption or a write finding.
	 */
	noteClaudeHook(event: NativeHookEvent): void {
		const lane = this.#lane;
		if (lane === undefined || event.backend !== "claude" || event.agent_id !== undefined) return;
		if (event.hook_event_name !== "PostToolUse" && event.hook_event_name !== "PostToolUseFailure") return;
		const toolName = event.tool_name;
		const sessionId = event.session_id;
		if (!isNonEmptyString(toolName) || !isNonEmptyString(sessionId)) return;
		try {
			lane.handle.noteToolActivity(sessionId, {
				toolName, completion: event.hook_event_name === "PostToolUse" ? "succeeded" : "failed",
			});
		} catch {
			// Advisory: a coordinator that throws never disturbs the delivery or the row.
		}
	}

	/**
	 * Remember a root Claude `SessionEnd` of the conversation the row holds. The observer
	 * itself decides a `clear` or `resume` end, which may be a stale one.
	 */
	noteClaudeSessionEnd(event: NativeHookEvent, heldConversationId: string | undefined): void {
		if (event.backend === "claude" && event.hook_event_name === "SessionEnd" && event.agent_id === undefined
			&& event.reason !== "clear" && event.reason !== "resume" && event.session_id === heldConversationId) {
			this.#endedClaudeConversationId = event.session_id;
		}
	}

	/** The row accepted a live conversation identity, so no earlier end applies any more. */
	conversationAccepted(): void {
		this.#endedClaudeConversationId = undefined;
	}

	/**
	 * One newly started root item of an owned Codex thread. Every category is activity
	 * (#754), and a start has no outcome, so none is claimed (#1414).
	 */
	noteCodexRootTool(threadId: string, category: string): void {
		const lane = this.#lane;
		if (lane === undefined || this.#scope.current()?.backend !== "codex") return;
		if (!isNonEmptyString(threadId) || !isNonEmptyString(category)) return;
		try {
			lane.handle.noteToolActivity(threadId, { toolName: category });
		} catch {
			// Advisory, like the Claude half above.
		}
	}

	notePeerMessage(sessionId: string, text: string, current: () => boolean): void {
		this.#lane?.handle.notePeerMessage?.(sessionId, text, current);
	}

	/**
	 * Join this lane to the managed work of one MCP lane scope: its terminal results are
	 * awaited here, and this run's review is their parent. Nothing is joined without a lane.
	 */
	joinManagedRun(run: NativeMcpLaneRunScope, serves: (sessionId: string) => boolean): void {
		const lane = this.#lane;
		if (lane === undefined) return;
		ManagedReviewContinuations.attach(run);
		attachParentReview(run, lane.handle.parentReview?.(serves));
	}

	/**
	 * The review-only evidence sink of one owned backend launch, present only for a
	 * prepared lane. Every note re-proves the exact lane, run, and retained backend.
	 */
	codexToolEvidence(binding: OwnedCodexBackendBinding): NativeCodexRootToolEvidenceSink | undefined {
		const { identity, generation } = binding;
		const lane = this.#lane;
		if (lane === undefined || !this.#acceptsCodexEvidence(lane)) return undefined;
		const ownsLiveResource = (resource: OwnedNativeCodexBackendResource): boolean => {
			const facts = this.#scope.current();
			return facts !== undefined && this.#acceptsCodexEvidence(lane)
				&& this.#scope.codexBackend() === resource
				&& resource.identity === identity && facts.codexBackendGeneration === generation + 1
				&& resource.ready && !resource.retired && !resource.settled
				&& facts.captureCurrent && facts.inputAdmissible;
		};
		/** The lease is asked last, so a backend this run no longer owns is never consulted. */
		const ownsBackend = (): OwnedNativeCodexBackendResource | undefined => {
			const { resource } = binding;
			return resource !== undefined && ownsLiveResource(resource) && !ownedCodexBackendKnownEnded(resource)
				? resource : undefined;
		};
		const forwardGap = (sessionId: string, turnId?: string): void => {
			try {
				const resource = ownsBackend();
				if (resource === undefined) return;
				const note = lane.handle.noteToolObservationGap;
				// Reading a foreign method can itself retire the lane.
				if (ownsLiveResource(resource)) note?.call(lane.handle, sessionId, turnId);
			} catch {
				// Private review context is advisory; it cannot affect the backend or row.
			}
		};
		return {
			managedServerName: this.#host.managedServerName,
			noteAcceptedUserSteer: (sessionId, turnId) => {
				if (ownsBackend() !== undefined) lane.handle.noteAcceptedUserSteer?.(sessionId, turnId);
			},
			noteToolObservation: (observation) => {
				try {
					const resource = ownsBackend();
					if (resource === undefined) return;
					const { sessionId, turnId } = observation;
					try {
						const note = lane.handle.noteToolObservation;
						if (ownsLiveResource(resource)) note?.call(lane.handle, observation);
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
		};
	}

	#acceptsCodexEvidence(lane: ReviewLane): boolean {
		const facts = this.#scope.current();
		return this.#lane === lane && lane.evidencePrepared && this.#backend === "codex"
			&& facts !== undefined && facts.backend === "codex" && facts.admissionOpen;
	}

	#onClaudeToolObservation(lane: ReviewLane, observation: NativeReviewToolObservation): void {
		if (this.#lane !== lane || this.#scope.current()?.backend !== this.#backend) return;
		try {
			// Recorded synchronously, before the broker acknowledges receipt.
			// #961: a managed MCP payload survives only for this host's own exact server
			// name; anything else is identity and outcome only.
			lane.handle.noteToolObservation?.(
				restrictClaudeReviewManagedEvidence(observation, this.#host.managedServerName),
			);
		} catch {
			// Best-effort evidence cannot affect activity, the row, or a verdict.
		}
	}

	/* -------------------------------------------------------- review requests */

	/**
	 * The broker's authenticated callback, forwarded directly: no promise, queue, or retry
	 * stands between one held provider turn and this run's own coordinator.
	 */
	#onReviewRequest(lane: ReviewLane, request: NativeReviewRequest, signal: AbortSignal): Promise<NativeReviewVerdict> {
		if (this.#lane !== lane || this.#scope.current() === undefined) {
			return Promise.reject(new Error("session-host: this run's native review lane is retired"));
		}
		lane.requestObserved = true;
		const capture = this.#captureFor(lane, request);
		if (capture === "foreign-conversation") return Promise.resolve({ action: "allow" });
		if (!signal.aborted) this.#continuations(request.sessionId)?.observe(request);
		return lane.handle.onReviewRequest(request, signal, capture.scope, capture.conflictsWithLiveTurn);
	}

	#captureFor(lane: ReviewLane, request: NativeReviewRequest): ReviewCapture | "foreign-conversation" {
		if (!lane.evidencePrepared) return {};
		if (this.#backend === "codex") return this.#codexCaptureFor(lane, request);
		return { scope: this.#scope.current()?.captureCurrent === true ? true : "unproved" };
	}

	/**
	 * Decide what a Codex request may capture. Authentication owns the row, not its current
	 * conversation, so the relay's own selection routes the request first. Only the strict
	 * turn signal grants exact scope.
	 */
	#codexCaptureFor(lane: ReviewLane, request: NativeReviewRequest): ReviewCapture | "foreign-conversation" {
		const resource = this.#scope.codexBackend();
		const readSelection = (): NativeReviewCodexRoot | undefined => {
			const selection = resource !== undefined && this.#scope.codexBackend() === resource
				? this.#host.codexRoot(resource) : undefined;
			if (selection !== undefined) lane.codexRootObserved = true;
			return selection;
		};
		const received = readSelection();
		const conflictsWithSelection = (current: NativeReviewCodexRoot | undefined): boolean => current === undefined
			? lane.codexRootObserved
			: current.threadId !== request.sessionId
				|| (received !== undefined && current.selection !== received.selection);
		if (conflictsWithSelection(received)) return "foreign-conversation";

		let scope: NativeReviewCaptureScope = "unproved";
		let conflictsWithTurn: ConflictsWithLiveTurn | undefined;
		if (resource !== undefined) {
			try {
				if (this.#ownsLiveCodexBackend(lane, resource)) {
					conflictsWithTurn = (protectedTurn, pending) =>
						this.#conflictsWithCodexTurn(lane, resource, request, protectedTurn, pending);
					scope = this.#codexCaptureScope(lane, resource, request);
				}
			} catch {
				// Can't prove capture scope; never fall through to context-only.
			}
		}
		// Selection is checked again at the coordinator's queue and settlement fences. Losing
		// it after observing it is a conflict; a source that never names one is unproved.
		const turnConflict = conflictsWithTurn;
		return received === undefined && turnConflict === undefined ? { scope } : {
			scope,
			conflictsWithLiveTurn: (protectedTurn, pending) => conflictsWithSelection(readSelection())
				|| turnConflict?.(protectedTurn, pending) === true,
		};
	}

	#codexCaptureScope(
		lane: ReviewLane, resource: OwnedNativeCodexBackendResource, request: NativeReviewRequest,
	): NativeReviewCaptureScope {
		const turn = request.turnId === undefined ? undefined
			: lane.codexReaders.get(resource)?.turnSignal?.(request.sessionId, request.turnId);
		const captureLifetime = lane.captureLifetime?.signal;
		if (turn && !turn.aborted && captureLifetime && !captureLifetime.aborted) {
			const fence = AbortSignal.any([turn, captureLifetime, resource.signal]);
			return { signal: fence, isLive: () => !fence.aborted && this.#ownsLiveCodexBackend(lane, resource) };
		}
		if (request.event === "UserPromptSubmit") {
			// The prompt can be held before turn/start's reply. The thread permits
			// arming, but grants no turn proof or latch.
			const root = resource.observationSource?.tuiRootFacts?.current();
			if ((root?.phase === "candidate" && root.candidateThreadId === request.sessionId)
				|| (root?.phase === "bound" && root.rootThreadId === request.sessionId
					&& root.rootTurnId !== request.turnId)) return "provisional";
		}
		return "unproved";
	}

	/** Whether another turn than the request's is live. An unreadable answer protects a named turn. */
	#conflictsWithCodexTurn(
		lane: ReviewLane,
		resource: OwnedNativeCodexBackendResource,
		request: NativeReviewRequest,
		protectedTurn: string | undefined,
		pending: boolean | undefined,
	): boolean {
		try {
			if (!this.#ownsLiveCodexBackend(lane, resource)) return protectedTurn !== undefined;
			const readers = lane.codexReaders.get(resource);
			const root = resource.observationSource?.tuiRootFacts?.current();
			const other = root?.rootTurnId;
			if (root?.phase === "bound" && root.rootThreadId === request.sessionId
				&& other !== undefined && other !== request.turnId
				&& readers?.turnSignal?.(request.sessionId, other)?.aborted === false) return true;
			const facts = readers?.callbackFacts?.();
			const activity = facts?.threadId === request.sessionId ? facts.activity : undefined;
			// A root turn/started can precede correlation. Busy activity vetoes another
			// turn, or lets the matching prompt arm provisionally.
			if (activity?.state === "busy") return activity.turnId !== request.turnId;
			if (protectedTurn !== undefined) return pending === true || activity?.state !== "idle"
				|| activity.lastTurnId !== protectedTurn;
			// A delayed first prompt can have no local replay record at all.
			return request.event === "UserPromptSubmit" && activity?.state === "idle"
				&& activity.lastTurnId === request.turnId;
		} catch {
			return protectedTurn !== undefined;
		}
	}

	#ownsLiveCodexBackend(lane: ReviewLane, resource: OwnedNativeCodexBackendResource): boolean {
		const facts = this.#scope.current();
		return this.#lane === lane && facts !== undefined && facts.backend === "codex"
			&& this.#scope.codexBackend() === resource && facts.captureCurrent && facts.inputAdmissible
			&& this.#host.codexBackendLive(resource);
	}

	/* ------------------------------------------------- censuses and recovery */

	/** The observer's background work for one request; unproved once the run or observer moved on. */
	async #backgroundCensus(request: NativeReviewBackgroundRequest): Promise<NativeReviewBackgroundReading | undefined> {
		const observer = this.#scope.current()?.observer;
		const owned = (): boolean => {
			const facts = this.#scope.current();
			return facts !== undefined && facts.observer === observer;
		};
		if (!owned()) return UNPROVED_BACKGROUND;
		try {
			const reading = await observer?.readReviewBackground?.(request);
			return owned() ? reading : UNPROVED_BACKGROUND;
		} catch {
			return UNPROVED_BACKGROUND;
		}
	}

	/** Check one queued Claude prompt, with the conversation proved before and after the read. */
	async #confirmQueuedPrompt(sessionId: string, previousId: string, nextId: string, prompt: string): Promise<boolean> {
		const observer = this.#scope.current()?.observer;
		const current = (): boolean => this.#backend === "claude" && this.#scope.current()?.observer === observer
			&& this.#conversationVerified(sessionId);
		return current() && await observer?.confirmQueuedReviewPrompt?.(sessionId, previousId, nextId, prompt) === true && current();
	}

	/** The run's MCP lane scope, when it serves `sessionId` by the owner's or the provider's id. */
	#managedRun(sessionId: string): NativeMcpLaneRunScope | undefined {
		const held = this.#scope.managedConversation();
		return held !== undefined && (held.conversationId === sessionId || held.providerId === sessionId)
			? held.runScope : undefined;
	}

	/**
	 * #824: a fresh count of the managed work held for `sessionId`. `0` is positive: no MCP
	 * lane, another conversation's lane, or no proved call means no work of this one. Any
	 * ownership change during the read is unknown. Never rejects.
	 */
	async #managedTaskCensus(sessionId: unknown): Promise<number | null> {
		try {
			const owned = (): boolean => this.#scope.current()?.hostDisposed === false;
			if (!isNonEmptyString(sessionId) || !owned()) return null;
			const run = this.#managedRun(sessionId);
			if (run === undefined) return 0;
			const { managedWork } = this.#host;
			if (managedWork === undefined) return null;
			const contribution = await managedWork.readCurrent(run);
			if (!owned() || this.#managedRun(sessionId) !== run) return null;
			if (contribution.status === "none") return 0;
			return contribution.status === "known" ? contribution.count : null;
		} catch {
			return null;
		}
	}

	#managedTaskRevision(sessionId: string): string {
		const run = this.#managedRun(sessionId);
		return run === undefined ? "0" : this.#host.managedWorkVersion(run);
	}

	#landingConflicts(sessionId: string): readonly string[] {
		const run = this.#managedRun(sessionId);
		return run !== undefined && this.#continuations(sessionId) !== undefined
			? this.#host.managedWork?.landingConflicts(run) ?? [] : [];
	}

	#continuations(sessionId: string): ManagedReviewContinuations | undefined {
		const run = this.#managedRun(sessionId);
		return run === undefined || run.signal.aborted ? undefined : ManagedReviewContinuations.forRun(run);
	}

	/**
	 * #1217: whether this run holds live provider proof of `sessionId` in the workspace its
	 * lane was armed for. Codex keeps its accepted id across a dropped connection, so its
	 * relay's current root and its observer's workspace proof must both still name it.
	 */
	#conversationVerified(sessionId: string): boolean {
		try {
			const facts = this.#scope.current();
			if (this.#lane === undefined || facts === undefined || facts.backend !== this.#backend
				|| !facts.captureCurrent || !facts.inputAdmissible || facts.workspace !== this.#workspace) return false;
			if (!isNativeConversationId(sessionId) || facts.provedConversationId !== sessionId) return false;
			if (this.#backend === "claude") return this.#endedClaudeConversationId !== sessionId;
			const resource = this.#scope.codexBackend();
			if (resource === undefined || !this.#host.codexBackendLive(resource)) return false;
			const root = this.#host.codexRoot(resource);
			return root?.connectionId !== undefined && root.threadId === sessionId
				&& this.#scope.codexWorkspaceProved(resource, sessionId, root.connectionId, root.selection);
		} catch {
			return false;
		}
	}
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/** The handle is foreign: a class instance or proxy may throw from a method getter. */
function isUsableCoordinator(handle: NativeReviewCoordinatorHandle): boolean {
	try {
		return typeof handle.onReviewRequest === "function"
			&& typeof handle.noteToolActivity === "function"
			&& typeof handle.dispose === "function";
	} catch {
		return false;
	}
}
