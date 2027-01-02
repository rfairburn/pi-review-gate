/**
 * Which provider conversation currently speaks for one Claude lane's logical owner,
 * and whether a successor of it is still undecided.
 *
 * Claude's UUID can change while the work it was started for does not: an Agents-view
 * continuation moves the live conversation under a new id. {@link NativeClaudeContinuity}
 * holds that one question for one lane. It owns the current provider id, the logical
 * owners it has seen, the accepted end, the bound transcript with its pre-fork witness,
 * every undecided fork with what was held for it, and the attach inbox last published.
 * None of that state is readable or writable from outside; the lane's users ask the
 * questions below and report what happened.
 *
 * The lane (./native-mcp-lane) keeps its scope objects, revocation, and call admission;
 * `InstanceManager` keeps the row, the run, inbox bindings, and status. The lane answers
 * for both through {@link ClaudeContinuityLane}, always at call time. Ending a scope and replaying a held
 * hook both call back into the host synchronously, so the order of those calls against
 * this module's own state changes is part of its contract.
 *
 * There is no disposal: the scope's signal and the lane's own fences end every follow.
 */
import { realpathSync, type BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { NativeClaudeHostedRoute } from "./instances";
import type { NativeClaudeAttachWindowsDaemonInbox } from "./native-claude-attach-routing-store";
import {
	proveClaudeTranscriptWindowsIdentity,
	readClaudeConversationContinuation,
	type WindowsClaudeTranscriptIdentity,
} from "./native-claude-continuation";
import type { ClaudeInboxAnnouncementCandidate, readClaudeInboxAnnouncement } from "./native-claude-inbox-announcement";
import { CLAUDE_MCP_MAX_HOOK_AGE_MS, NATIVE_MCP_CLEAR_MAX_PENDING_CORRELATIONS } from "./native-claude-tool-calls";
import { isNativeConversationId } from "./native-conversation";
import type { NativeHookEvent } from "./native-hook-protocol";
import type { WindowsClaudeDaemonInboxAnnouncementCandidate } from "./native-windows-claude-daemon-inbox-announcement";

/** How long a provider handoff may stay undecided. */
export const CLAUDE_MCP_HANDOFF_MS = 5_000;
const MAX_PENDING_FORKS = 4;
const MAX_HELD_HOOKS = 2 * NATIVE_MCP_CLEAR_MAX_PENDING_CORRELATIONS;
/** #911: the bound of the Windows set of successor UUIDs refused while nothing was bound. */
const MAX_UNPINNED_SEEN_FORKS = 64;
/** #911: the bounded number of Windows witness proof attempts per capture. */
const WINDOWS_CAPTURE_ATTEMPTS = 4;

/** #911: the Windows pre-fork witness prover and continuation reader. */
export interface ClaudeWindowsWitnessIo {
	readonly prove: typeof proveClaudeTranscriptWindowsIdentity;
	readonly read: typeof readClaudeConversationContinuation;
}

/** The POSIX transcript identity and continuation reads. */
export interface ClaudePosixTranscriptIo {
	readonly stat: (path: string) => Promise<Pick<BigIntStats, "dev" | "ino" | "isFile">>;
	readonly read: typeof readClaudeConversationContinuation;
}

/** #911: a Windows witness capture began, or pinned. Carries no path or row data. */
export type ClaudeWitnessEvent = "capture-started" | "pinned";

/** The lane's own scope object. Its identity is the scope's lifecycle token. */
export interface ClaudeContinuityScope {
	readonly conversationId: string;
	readonly ended: boolean;
	readonly controller: { readonly signal: AbortSignal };
}

/** What this module uses of a hosted attach route. */
export type ClaudeContinuityRoute = Pick<NativeClaudeHostedRoute, "conversationId" | "windowsManaged" | "publish">;

/** An inbox announcement of an undecided successor: a candidate, never a binding. */
export type ClaudeHeldInbox =
	| { readonly kind: "inbox"; readonly candidate: ClaudeInboxAnnouncementCandidate }
	| { readonly kind: "windows-inbox"; readonly candidate: WindowsClaudeDaemonInboxAnnouncementCandidate };

/** One step of a proved continuation, in the order this module decides. */
export type ClaudePromotionStep =
	/** The successor's own start, then each hook held for it, back through the ordinary route. */
	| { readonly kind: "hook"; readonly event: NativeHookEvent }
	| ClaudeHeldInbox
	/** Everything held was replayed: the successor's daemon status may be observed. */
	| { readonly kind: "settled" };

/** What the lane and its row answer and do. Every answer is read at call time. */
export interface ClaudeContinuityLane {
	revoked(): boolean;
	/** Every fence of the lane's exact run holds. */
	current(): boolean;
	/** The run is not retired and is still its row's run. */
	runOwned(): boolean;
	/** The row's accepted conversation, and whether it is observed live. */
	identity(): { readonly conversationId?: string; readonly live: boolean };
	route(): ClaudeContinuityRoute | undefined;
	scope(): ClaudeContinuityScope | undefined;
	/** Spend the current scope's unconsumed tool-call correlations. */
	retireCalls(): void;
	/** End the current scope. A cleared provider id also loses its peer address, unless the scope already ended. */
	endScope(clearedProviderId?: string): void;
	openScope(logicalId: string): void;
	promote(step: ClaudePromotionStep): void;
	/** The route was stored for the provider that is still current. */
	routeSaved(route: ClaudeContinuityRoute): void;
}

export interface NativeClaudeContinuityOptions {
	/** The row's canonical workspace. */
	readonly workspace: string;
	readonly lane: ClaudeContinuityLane;
	/** Fixed when the lane is armed; `win32` keeps the pre-fork witness. */
	readonly platform: NodeJS.Platform;
	/** The monotonic clock the lane's relays stamp with. */
	readonly now: () => number;
	/** Looked up at every Windows proof and read; undefined means the native ones. */
	readonly witnessIo?: () => ClaudeWindowsWitnessIo | undefined;
	readonly onWitness?: (event: ClaudeWitnessEvent) => void;
	readonly posixIo?: ClaudePosixTranscriptIo;
}

/** One hook's pass through the observer, from {@link NativeClaudeContinuity.beginDispatch}. */
export interface ClaudeContinuityDispatch {
	readonly root: boolean;
	readonly sessionId: unknown;
	/** The dispatch this one interrupted, restored when it ends. */
	readonly outer?: ClaudeContinuityDispatch;
}

/**
 * The transcript bound to the current provider id. Its object identity fences every
 * pending read: it is replaced, never changed.
 */
interface BoundTranscript {
	readonly path: string;
	readonly since: number;
	readonly identity?: { readonly dev: bigint; readonly ino: bigint };
	/** #911 Windows only: the pinned pre-fork witness, the transcript's proved handle identity. */
	readonly windowsIdentity?: WindowsClaudeTranscriptIdentity;
}

interface PendingFork {
	readonly event: NativeHookEvent;
	readonly held: NativeHookEvent[];
	checked?: Promise<void>;
	inbox?: Extract<ClaudeHeldInbox, { kind: "inbox" }>;
	windowsInbox?: Extract<ClaudeHeldInbox, { kind: "windows-inbox" }>;
}

/**
 * #911 Windows only: the bookkeeping of the optional pinned pre-fork transcript
 * witness. The witness, its captures, and pending forks are invalidated by every
 * identity or transcript change the lane sees. A POSIX lane never has one.
 */
interface WindowsWitness {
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
	/** The hook being dispatched to the observer now. */
	dispatch?: ClaudeContinuityDispatch;
	/** Root dispatches during which the observer accepted that hook's own conversation. */
	readonly accepted: WeakSet<ClaudeContinuityDispatch>;
	/**
	 * Successor UUIDs refused as forks before this lane had a bound predecessor and
	 * its transcript (or after that witness was genuinely invalidated). Never evicted:
	 * a replay of one after a fresh pin is still refused, and once it holds its bound
	 * every later fork is refused.
	 */
	readonly unpinnedSeen: Set<string>;
}

const NATIVE_WINDOWS_IO: ClaudeWindowsWitnessIo = {
	prove: proveClaudeTranscriptWindowsIdentity,
	read: readClaudeConversationContinuation,
};

const NATIVE_POSIX_IO: ClaudePosixTranscriptIo = {
	stat: (path) => lstat(path, { bigint: true }),
	read: readClaudeConversationContinuation,
};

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

export class NativeClaudeContinuity {
	readonly #workspace: string;
	readonly #lane: ClaudeContinuityLane;
	readonly #now: () => number;
	readonly #witnessIo: () => ClaudeWindowsWitnessIo;
	readonly #onWitness: (event: ClaudeWitnessEvent) => void;
	readonly #posixIo: ClaudePosixTranscriptIo;
	readonly #armedAt = Date.now();
	/** Provider id to the logical owner it continues. */
	readonly #logicalIds = new Map<string, string>();
	readonly #forks = new Map<string, PendingFork>();
	readonly #windows?: WindowsWitness;
	#providerId?: string;
	#startRelayAt?: number;
	#transcript?: BoundTranscript;
	/** The proved fork whose start and held work are being replayed now. */
	#promoting?: PendingFork;
	/** A real conversation end stops admission; transport stays available for a new start. */
	#end?: { readonly reason?: string; readonly relayAt?: number; readonly promptId?: string };
	/** Holds a hook token: it goes only to the route's own publication. */
	#lastAttachInbox?: { readonly sessionId: string; readonly socketPath: string; readonly hookToken: string };

	constructor(options: NativeClaudeContinuityOptions) {
		this.#workspace = options.workspace;
		this.#lane = options.lane;
		this.#now = options.now;
		this.#witnessIo = () => options.witnessIo?.() ?? NATIVE_WINDOWS_IO;
		this.#onWitness = options.onWitness ?? (() => undefined);
		this.#posixIo = options.posixIo ?? NATIVE_POSIX_IO;
		if (options.platform === "win32") {
			this.#windows = { identityEpoch: 0, forkEpoch: 0, accepted: new WeakSet(), unpinnedSeen: new Set() };
		}
	}

	/** The Claude UUID that speaks for the lane now; the logical owner does not change with it. */
	get providerId(): string | undefined { return this.#providerId; }

	/** The newest validated relay start of the current provider's own non-compact root start. */
	get startRelayAt(): number | undefined { return this.#startRelayAt; }

	/** A fork may still turn out to be the current conversation's successor. */
	get undecided(): boolean { return this.#forks.size > 0; }

	/** The current conversation ended and no admitted start has reopened it. */
	get ended(): boolean { return this.#end !== undefined; }

	/** Whether a message for this provider session would still reach the current owner. */
	addresses(sessionId: string): boolean {
		const scope = this.#lane.scope();
		return scope !== undefined && !scope.ended && this.#providerId === sessionId && this.#end === undefined;
	}

	/** A persisted route already knows which logical owner this provider id continues. */
	rememberOwner(providerId: string, logicalId: string): void {
		this.#logicalIds.set(providerId, logicalId);
	}

	/**
	 * Claude's Agents view can start an unrelated helper and a real continuation side by
	 * side. Only the current UUID, an ordinary replacement, or the exact provider-recorded
	 * continuation may affect this owned run. `drop` is a hook that precedes the attached
	 * route's own conversation; unlike a refusal, the observer is not told about it.
	 */
	screen(event: NativeHookEvent): "admit" | "refuse" | "drop" {
		if (this.#providerId === undefined) {
			const route = this.#lane.route();
			if (route !== undefined && event.session_id !== route.conversationId) return "drop";
		}
		return this.#admits(event) ? "admit" : "refuse";
	}

	#admits(event: NativeHookEvent): boolean {
		if (this.#lane.revoked() || event.backend !== "claude" || event.agent_id !== undefined) return true;
		if (event.hook_event_name === "SessionStart") return this.#admitsStart(event);
		if (this.#providerId === undefined) return true;
		const sessionId = event.session_id;
		if (sessionId !== this.#providerId) {
			const fork = typeof sessionId === "string" ? this.#forks.get(sessionId) : undefined;
			if (fork !== undefined && fork.held.length < MAX_HELD_HOOKS) {
				// Claude waits for the hook ACK, not for its transcript append. Keep
				// this small set until the exact candidate is accepted or discarded.
				fork.held.push(Object.freeze({ ...event }));
			}
			return false;
		}
		if (event.hook_event_name === "SessionEnd") return this.#admitsEnd(event, sessionId);
		// An ambiguous end can race a provider restart. Keep the owner, but do not
		// let a delayed turn or tool hook reopen it in place of a fresh root start.
		return this.#end === undefined;
	}

	#admitsStart(event: NativeHookEvent): boolean {
		const sessionId = event.session_id;
		if (!isNativeConversationId(sessionId) || !nativeCwdResolvesToWorkspace(event.cwd, this.#workspace)) return false;
		if (this.#promoting?.event === event) return true;
		const windows = this.#windows;
		const branched = event.source === "fork" && this.#isBranchStart(event);
		if (windows !== undefined && event.source === "fork") {
			if (!this.#admitsWindowsFork(windows, sessionId, branched)) return false;
			if (branched) return true;
		}
		const providerId = this.#providerId;
		if (providerId === undefined) return true;
		if (windows !== undefined && sessionId.toLowerCase() === providerId.toLowerCase()) {
			if (event.source !== "startup"
				&& this.#transcript !== undefined && this.#transcript.path !== event.transcript_path) {
				// #911 Windows: a validated same-UUID non-startup root, in either hex case,
				// naming another transcript, or none, ends the old pre-fork witness here,
				// before the exact-UUID and end-state returns, so even a root this screen or
				// the observer then drops leaves no obsolete witness usable. Only a
				// positively admitted dispatch may establish a new witness.
				this.#invalidateWitness(windows);
			}
			// #911 Windows: the case fold is deny-only. A case-only spelling of the
			// current UUID is never the current conversation and never a different one:
			// it reaches neither the observer nor the replacement branch below.
			if (sessionId !== providerId) return false;
		}
		if (sessionId === providerId) {
			const end = this.#end;
			return end === undefined || event.source === "resume" || event.source === "startup"
				|| (end.reason === "clear" && event.source === "clear"
					&& (end.relayAt === undefined || event.relayStartedAtMs === undefined || event.relayStartedAtMs >= end.relayAt));
		}
		if (event.source === "fork" && !branched) {
			this.#considerFork(event, providerId, sessionId);
			return false;
		}
		// /clear, /resume and /branch create a new logical owner; they never inherit the
		// predecessor's work. A resume/clear whose end hook was lost still recovers.
		return branched || event.source === "resume" || event.source === "clear";
	}

	/**
	 * #911 Windows: every fork candidate is screened before the unbound and same-UUID
	 * shortcuts, and fences any capture begun before it. A fork never opens a first
	 * scope without a proved predecessor, never names the current UUID, and needs the
	 * exact live predecessor with that predecessor's own bound root transcript. A pinned
	 * pre-fork witness is used whenever the lane has one; a startup whose proof never
	 * answered (the fresh transcript file was not ready yet, and no later admitted hook
	 * re-captured it) is not refused on that account alone: the same exact bounded native
	 * read of that one bound path then answers with no expected file identity, and only
	 * its verdict moves any authority. A successor refused while nothing was bound (or
	 * after the witness was genuinely invalidated) is remembered for the lane's lifetime,
	 * so a replay after a fresh pin is still refused; once the non-evicting set holds its
	 * bound, every later fork is refused. The vetoes compare lowercase UUID keys (the
	 * validator and the native reader accept either hex case); the live-predecessor check
	 * and the proof keep the exact provider strings.
	 */
	#admitsWindowsFork(windows: WindowsWitness, sessionId: string, branched: boolean): boolean {
		windows.forkEpoch += 1;
		const successorKey = sessionId.toLowerCase();
		const replayed = successorKey === this.#providerId?.toLowerCase() || windows.unpinnedSeen.has(successorKey)
			|| windows.unpinnedSeen.size >= MAX_UNPINNED_SEEN_FORKS;
		// A `/branch` (#790) reads no continuation and takes over no owner, so of
		// these fences only the replay vetoes concern it.
		if (branched) return !replayed;
		// #911/#912 Windows: Agents-view successor continuity is a privilege of the
		// protected managed route alone. A row without it keeps its ordinary launch
		// and its current conversation's tools (and /clear or /resume still give a
		// fresh owner), but a fork never starts a continuation proof, so the
		// predecessor's logical owner can never transfer.
		if (this.#lane.route()?.windowsManaged !== true || replayed) return false;
		if (this.#providerId === undefined || this.#transcript === undefined) {
			windows.unpinnedSeen.add(successorKey);
			return false;
		}
		// #911 Windows: an accepted ordinary `SessionEnd` keeps this UUID and its
		// logical owner for a later recovery, but the end already makes that owner
		// unavailable for MCP calls, so it can never start a new follow. Only an
		// admitted root that clears the end makes a follow eligible again.
		return this.#end === undefined && this.#providerLive(this.#providerId);
	}

	#admitsEnd(event: NativeHookEvent, sessionId: string): boolean {
		const stamp = event.relayStartedAtMs;
		if (stamp !== undefined && this.#startRelayAt !== undefined && stamp < this.#startRelayAt) return false;
		// Ending the scope notifies the host, which must already see the end.
		this.#end = { reason: event.reason, relayAt: stamp, promptId: event.prompt_id };
		if (this.#windows !== undefined) {
			// #911 Windows: an end that keeps this owner for a later recovery still ends
			// every pending continuation follow and its witness capture now, so a verdict
			// answering after the end (or after the recovery) can transfer nothing. The
			// bound transcript path and any pinned witness stay for that recovery.
			this.#windows.capture = undefined;
			this.#forks.clear();
		}
		this.#lane.retireCalls();
		if (event.reason === "clear") {
			this.#lane.endScope(sessionId);
		} else if (event.reason === "resume" || event.reason === "logout" || event.reason === "prompt_input_exit") {
			this.#lane.endScope();
		}
		return true;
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
	#isBranchStart(event: NativeHookEvent): boolean {
		const end = this.#end;
		const startedAt = event.relayStartedAtMs;
		if (end?.reason !== "resume" || end.relayAt === undefined || startedAt === undefined
			|| end.promptId === undefined || event.prompt_id !== end.promptId
			// A branch is always a new conversation, never one whose owner is remembered.
			|| event.session_id === undefined || this.#logicalIds.has(event.session_id)
			|| event.session_id.toLowerCase() === this.#providerId?.toLowerCase()) return false;
		const now = this.#now();
		return startedAt >= end.relayAt && startedAt - end.relayAt <= CLAUDE_MCP_MAX_HOOK_AGE_MS
			&& startedAt >= now - CLAUDE_MCP_MAX_HOOK_AGE_MS && startedAt <= now;
	}

	/** Hold one fork and start reading for its proof, when a live predecessor could have made it. */
	#considerFork(event: NativeHookEvent, fromSessionId: string, toSessionId: string): void {
		const transcript = this.#transcript;
		const scope = this.#lane.scope();
		const stamp = event.relayStartedAtMs;
		if (stamp !== undefined && (stamp < Math.max(this.#startRelayAt ?? 0,
			this.#now() - CLAUDE_MCP_MAX_HOOK_AGE_MS) || stamp > this.#now())) return;
		if (transcript === undefined || scope === undefined || scope.ended
			|| this.#forks.size >= MAX_PENDING_FORKS || this.#forks.has(toSessionId)) return;
		const fork: PendingFork = { event: Object.freeze({ ...event }), held: [] };
		this.#forks.set(toSessionId, fork);
		fork.checked = this.#follow(scope, fromSessionId, toSessionId, transcript, fork);
	}

	async #follow(
		scope: ClaudeContinuityScope,
		fromSessionId: string,
		toSessionId: string,
		transcript: BoundTranscript,
		fork: PendingFork,
	): Promise<void> {
		// #911 Windows: the exact live predecessor, with no identity loss in between,
		// before the proof is read and again after it answers. A pinned witness stays
		// current only while this exact transcript object is still the bound one, so a
		// re-pin, a rebind, or an invalidation ends the follow.
		const windows = this.#windows;
		const identityEpoch = windows?.identityEpoch;
		const current = (): boolean => this.#lane.current()
			&& this.#lane.scope() === scope && !scope.ended && this.#providerId === fromSessionId
			&& this.#transcript === transcript && this.#forks.get(toSessionId) === fork
			&& (windows === undefined || (windows.identityEpoch === identityEpoch && this.#providerLive(fromSessionId)));
		try {
			const deadline = performance.now() + CLAUDE_MCP_HANDOFF_MS;
			// #911 Windows: the same handoff window on the lane's own clock, checked before
			// each read and again after it answers; a success arriving late proves nothing.
			const windowsDeadline = this.#now() + CLAUDE_MCP_HANDOFF_MS;
			const inWindow = (): boolean => windows === undefined || this.#now() <= windowsDeadline;
			let retryMs = 25;
			while (current() && performance.now() < deadline && inWindow()) {
				const proved = windows !== undefined
					// #911 Windows: the same exact bounded native read of the one bound transcript,
					// through the pinned witness when the lane has one, else with no expected file
					// identity. Never a numeric identity, and never the successor's own transcript.
					? await this.#readWindows(transcript, fromSessionId, toSessionId, deadline, scope.controller.signal)
					: await this.#posixIo.read({ transcriptPath: transcript.path, fromSessionId, toSessionId,
						notBeforeMs: transcript.since, ...(transcript.identity === undefined ? {} : { expectIdentity: transcript.identity }) });
				if (proved) {
					if (!current()) return;
					if (windows !== undefined && (performance.now() >= deadline || !inWindow())) return;
					this.#promote(fork, toSessionId);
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
			if (this.#forks.get(toSessionId) === fork) this.#forks.delete(toSessionId);
		}
	}

	/**
	 * Replay the proved successor's start; only if that made it current, hand over what
	 * was held for it. Each step can move the provider again, so each is rechecked.
	 */
	#promote(fork: PendingFork, toSessionId: string): void {
		this.#promoting = fork;
		try {
			this.#lane.promote({ kind: "hook", event: fork.event });
			if (this.#providerId === toSessionId && fork.inbox !== undefined) this.#lane.promote(fork.inbox);
			if (this.#providerId === toSessionId && fork.windowsInbox !== undefined) this.#lane.promote(fork.windowsInbox);
			if (this.#providerId === toSessionId) {
				for (const event of fork.held) this.#lane.promote({ kind: "hook", event });
				this.#lane.promote({ kind: "settled" });
			}
		} finally {
			this.#promoting = undefined;
		}
	}

	/** Whether a root start of this session must be proved again rather than deduplicated. */
	needsReconfirm(sessionId: string, source: string | undefined, transcriptChanged: boolean): boolean {
		return sessionId === this.#providerId
			&& (this.#end !== undefined || source === "resume" || source === "clear" || transcriptChanged);
	}

	/**
	 * #911 Windows: this hook's own root observer verdict. Only an identity the observer
	 * positively emitted, and the manager accepted, for this root hook's session during
	 * this exact dispatch (or its positive root tool verdict) may establish or re-capture
	 * the pre-fork witness; a silent or stale hook never can. Undefined on POSIX.
	 */
	beginDispatch(event: NativeHookEvent): ClaudeContinuityDispatch | undefined {
		const windows = this.#windows;
		if (windows === undefined) return undefined;
		const dispatch: ClaudeContinuityDispatch = {
			root: event.agent_id === undefined, sessionId: event.session_id, outer: windows.dispatch,
		};
		windows.dispatch = dispatch;
		return dispatch;
	}

	/**
	 * The manager accepted this identity. Separate from {@link accept}, which a revoked
	 * lane never reaches while the dispatch verdict still stands.
	 */
	dispatchAccepted(conversationId: string): void {
		const dispatch = this.#windows?.dispatch;
		if (dispatch?.root === true && dispatch.sessionId === conversationId) this.#windows?.accepted.add(dispatch);
	}

	endDispatch(dispatch: ClaudeContinuityDispatch | undefined): void {
		const windows = this.#windows;
		if (windows !== undefined && dispatch !== undefined && windows.dispatch === dispatch) {
			windows.dispatch = dispatch.outer;
		}
	}

	/**
	 * The observer took this admitted hook without failing. A live root start of the
	 * current provider binds its transcript and publishes the route.
	 */
	observed(event: NativeHookEvent, dispatch: ClaudeContinuityDispatch | undefined, toolAccepted: boolean): void {
		const windows = this.#windows;
		const rootAdmitted = windows !== undefined && dispatch?.root === true && typeof event.session_id === "string"
			&& ((windows.accepted.has(dispatch) && dispatch.sessionId === event.session_id) || toolAccepted);
		if (event.hook_event_name === "SessionStart" && event.agent_id === undefined
			&& event.session_id === this.#providerId && this.#lane.identity().live
			&& nativeCwdResolvesToWorkspace(event.cwd, this.#workspace)) {
			const stamp = event.relayStartedAtMs;
			if (stamp !== undefined && Number.isSafeInteger(stamp) && stamp >= 0 && stamp <= this.#now()
				&& event.source !== "compact") {
				this.#startRelayAt = Math.max(this.#startRelayAt ?? 0, stamp);
			}
			if (typeof event.transcript_path === "string") {
				if (windows === undefined) this.#bindPosixTranscript(event.transcript_path, event.source);
				else if (rootAdmitted) this.#bindWindowsTranscript(windows, event.transcript_path, event.source);
			}
			this.publishRoute();
		}
		if (windows !== undefined && rootAdmitted
			&& event.hook_event_name !== "SessionStart" && event.hook_event_name !== "SessionEnd"
			&& event.session_id === this.#providerId
			&& (event.cwd === undefined || nativeCwdResolvesToWorkspace(event.cwd, this.#workspace))) {
			// #911 Windows: an ordinary root hook re-captures an unpinned witness only on
			// this dispatch's own positive root observer verdict, for the bound transcript
			// (never adopting another path); a stale `Stop` or any other hook the observer
			// did not positively admit re-arms nothing. The capture re-proves the exact
			// run, scope, live predecessor, and transcript itself.
			const bound = this.#transcript;
			if (bound !== undefined && (event.transcript_path === undefined || event.transcript_path === bound.path)) {
				void this.#captureWitness(windows, bound);
			}
		}
	}

	#bindPosixTranscript(path: string, source: string | undefined): void {
		if (this.#transcript === undefined || source === "resume") {
			this.#transcript = { path, since: source === "startup" ? this.#armedAt : Date.now() };
		}
		const bound = this.#transcript;
		if (bound.path === path && bound.identity === undefined) void this.#pinPosixTranscript(bound);
	}

	#bindWindowsTranscript(windows: WindowsWitness, path: string, source: string | undefined): void {
		const previous = this.#transcript;
		if (previous === undefined || source === "resume") {
			const since = source === "startup" ? this.#armedAt : Date.now();
			windows.capture = undefined;
			// #911 Windows: a resume of the same live conversation on the same transcript
			// path is the same file in the same logical scope, so its pinned pre-fork witness
			// carries over: a fork arriving before any recapture is still refused a
			// replacement file the original proof would reject. The fresh object still
			// fences every read that began against the old binding, and the fresh floor
			// refuses the earlier activation's record. A changed or omitted path was
			// already invalidated by the screen, so nothing stale is ever carried across a
			// rebind, and an unpinned lane stays unpinned for the capture to fill in.
			this.#transcript = previous?.path === path && previous.windowsIdentity !== undefined
				? { path, since, windowsIdentity: previous.windowsIdentity }
				: { path, since };
		}
		const bound = this.#transcript;
		if (bound?.path === path && bound.windowsIdentity === undefined) {
			void this.#captureWitness(windows, bound);
		}
	}

	/**
	 * The manager accepted this conversation as the row's own. It is the current one
	 * again, a proved continuation of it (same scope, new id), or a replacement with a
	 * fresh logical owner. Ending the old scope notifies the host synchronously, and the
	 * host must still see the old provider then, so the provider changes last.
	 */
	accept(conversationId: string): void {
		const scope = this.#lane.scope();
		if (scope !== undefined && !scope.ended && this.#providerId === conversationId) {
			this.#end = undefined;
			return;
		}
		this.#lane.retireCalls();
		if (scope !== undefined && !scope.ended && this.#promoting?.event.session_id === conversationId) {
			this.#logicalIds.set(conversationId, scope.conversationId);
		} else {
			this.#lane.endScope();
			this.#lane.openScope(this.#logicalIds.get(conversationId) ?? conversationId);
		}
		this.#providerId = conversationId;
		this.#transcript = undefined;
		if (this.#windows !== undefined) this.#windows.capture = undefined;
		this.#forks.clear();
		this.#startRelayAt = undefined;
		this.#end = undefined;
	}

	/**
	 * No current observation is not a session death. Refuse new calls until the observer
	 * recovers; the authenticated launch and its managed owner stay alive.
	 */
	identityLost(): void {
		this.#lane.retireCalls();
		if (this.#windows !== undefined) {
			// #911 Windows: no pending fork or in-flight witness capture survives the
			// loss; their late completions cannot become current after recovery.
			this.#windows.identityEpoch += 1;
			this.#windows.capture = undefined;
			this.#forks.clear();
		}
	}

	/**
	 * #911 Windows: the old transcript's pre-fork witness, its capture, and every
	 * pending continuation read on it end here. Nothing is adopted from the hook
	 * that triggered the rebind; only a positively admitted root start sets a new one.
	 */
	transcriptRebound(conversationId: string): void {
		if (this.#windows !== undefined && this.#providerId === conversationId) this.#invalidateWitness(this.#windows);
	}

	/**
	 * Keep an undecided fork's first announcement of each kind, and answer whether the
	 * session is such a fork. Only its proved continuation hands the candidate back.
	 */
	holdInbox(sessionId: string, inbox: ClaudeHeldInbox): boolean {
		const fork = this.#forks.get(sessionId);
		if (fork === undefined) return false;
		if (inbox.kind === "inbox") fork.inbox ??= inbox;
		else fork.windowsInbox ??= inbox;
		return true;
	}

	/** Settles once the fork whose held `PreToolUse` names this key was accepted or discarded. */
	decisionFor(toolUseId: string): Promise<void> | undefined {
		for (const fork of this.#forks.values()) {
			if (fork.held.some((edge) => edge.hook_event_name === "PreToolUse" && edge.tool_use_id === toolUseId)) {
				return fork.checked;
			}
		}
		return undefined;
	}

	/** Store the current provider, its transcript, and its inbox in the hosted attach route, if there is one. */
	publishRoute(announced?: ReturnType<typeof readClaudeInboxAnnouncement>, windowsInbox?: NativeClaudeAttachWindowsDaemonInbox): void {
		const routing = this.#lane.route();
		const current = this.#providerId;
		if (routing === undefined || current === undefined || !this.#lane.runOwned() || !this.#lane.identity().live) return;
		if (announced?.sessionId === current) this.#lastAttachInbox = announced;
		if (this.#lastAttachInbox?.sessionId !== current) this.#lastAttachInbox = undefined;
		const known = this.#lastAttachInbox;
		const inbox = known === undefined ? undefined : { socketPath: known.socketPath, hookToken: known.hookToken };
		const owner = this.#lane.scope()?.conversationId;
		const publication = windowsInbox?.sessionId === current && routing.windowsManaged === true
			? routing.publish(current, this.#transcript?.path, inbox, owner, windowsInbox)
			: routing.publish(current, this.#transcript?.path, inbox, owner);
		void publication.then((saved) => {
			if (saved && this.#providerId === current) this.#lane.routeSaved(routing);
		}, () => undefined);
	}

	/** The row's accepted conversation is observed live and is exactly this provider. */
	#providerLive(providerId: string): boolean {
		const identity = this.#lane.identity();
		return identity.live && identity.conversationId === providerId;
	}

	async #pinPosixTranscript(transcript: BoundTranscript): Promise<void> {
		try {
			const stat = await this.#posixIo.stat(transcript.path);
			if (stat.isFile() && this.#transcript === transcript && this.#forks.size === 0) {
				this.#transcript = { ...transcript, identity: { dev: stat.dev, ino: stat.ino } };
			}
		} catch {
			// A fresh Claude conversation can start before its transcript exists.
		}
	}

	/**
	 * #911 Windows: capture the pre-fork witness (the bound transcript's proved
	 * handle identity) under the exact run, scope, live predecessor, and transcript,
	 * re-proved before the proof starts and when it answers. At most
	 * {@linkcode WINDOWS_CAPTURE_ATTEMPTS} proofs run per capture, one at a
	 * time: a positively admitted dispatch arriving while one runs coalesces into one
	 * further attempt, which never runs if a fork arrived after it was asked for. A
	 * completion pins only while it is still the current capture and no fork arrived
	 * since it began; an identity loss, a witness change, or a rebind meanwhile leaves
	 * it without effect, even after the identity recovers.
	 */
	async #captureWitness(windows: WindowsWitness, transcript: BoundTranscript): Promise<void> {
		const providerId = this.#providerId;
		const scope = this.#lane.scope();
		if (providerId === undefined || scope === undefined || transcript.windowsIdentity !== undefined) return;
		const current = (): boolean => this.#lane.current()
			&& this.#lane.scope() === scope && !scope.ended && this.#end === undefined && this.#forks.size === 0
			&& this.#transcript === transcript && this.#providerId === providerId && this.#providerLive(providerId);
		if (!current()) return;
		const capture = windows.capture ??= { attempts: 0, running: false };
		if (capture.running) {
			capture.againEpoch = windows.forkEpoch;
			return;
		}
		if (capture.attempts >= WINDOWS_CAPTURE_ATTEMPTS) return;
		capture.attempts += 1;
		capture.running = true;
		capture.againEpoch = undefined;
		const epoch = windows.forkEpoch;
		this.#onWitness("capture-started");
		try {
			const identity = await this.#witnessIo().prove({ transcriptPath: transcript.path, fromSessionId: providerId });
			if (identity !== undefined && windows.capture === capture && windows.forkEpoch === epoch && current()) {
				this.#transcript = { ...transcript, windowsIdentity: identity };
				windows.capture = undefined;
				this.#onWitness("pinned");
			}
		} catch {
			// Unpinned until a later positively admitted root dispatch captures it again.
		} finally {
			capture.running = false;
			if (windows.capture === capture && capture.againEpoch === windows.forkEpoch) {
				void this.#captureWitness(windows, transcript);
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
	async #readWindows(
		transcript: BoundTranscript,
		fromSessionId: string,
		toSessionId: string,
		deadline: number,
		signal: AbortSignal,
	): Promise<boolean> {
		if (signal.aborted) return false;
		const query: Parameters<ClaudeWindowsWitnessIo["read"]>[0] = Object.freeze({
			transcriptPath: transcript.path, fromSessionId, toSessionId, notBeforeMs: transcript.since,
			...(transcript.windowsIdentity === undefined
				? {} : { expectWindowsIdentity: transcript.windowsIdentity }),
		});
		const stop = new AbortController();
		const onAbort = (): void => stop.abort();
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			const read = this.#witnessIo().read(query);
			return await Promise.race([read, delay(Math.max(0, deadline - performance.now()), false,
				{ signal: stop.signal, ref: false })]);
		} finally {
			signal.removeEventListener("abort", onAbort);
			stop.abort();
		}
	}

	/** #911 Windows: end the pre-fork witness, its capture, and every fork relying on it. */
	#invalidateWitness(windows: WindowsWitness): void {
		this.#transcript = undefined;
		windows.capture = undefined;
		this.#forks.clear();
	}
}
