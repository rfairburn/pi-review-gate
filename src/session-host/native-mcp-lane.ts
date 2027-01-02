/**
 * One run's native MCP lane: its authenticated transport, the conversation scope that
 * transport serves now, which calls that scope admits, and its one revocation.
 *
 * The lane is the ONE authenticated transport of its launch. The conversation it serves
 * is a separate {@link NativeMcpLaneScope}: a proved Claude conversation replacement (a
 * `/clear`, or #839 a `/resume`), a Claude continuity decision, or an owned Codex relay's
 * in-session successor root may end one scope and open the next on the same transport.
 * Every other conversation change, loss, or unproved transition revokes the whole lane.
 * Revocation is terminal: the broker registration is released, in-flight calls are
 * aborted, and no rebinding, retry, or replay exists.
 *
 * All transition state is private. `InstanceManager` keeps the row, the run, its fences,
 * the Claude inbox, discovery catalogs, and the order in which a run retires. It reports
 * what happened and asks the questions below; the lane answers from its own state plus
 * {@link NativeMcpLaneHost}, whose every answer is read at call time and never kept.
 * Ending a scope calls back into the host synchronously, so the order of those calls
 * against the lane's own state changes is part of its contract. The lane never watches
 * for a stop: a stop closes the host's run fences at once, and revocation follows later.
 */
import { NATIVE_HOOK_TIMEOUT_SECONDS } from "./native-hook-launch-prep";
import type { NativeMcpRegistration } from "./broker";
import type { NativeMcpLaneContext, NativeMcpLaneRunScope } from "./instances";
import {
	NativeClaudeContinuity,
	type ClaudeContinuityLane,
	type ClaudeContinuityRoute,
	type ClaudePromotionStep,
	type ClaudeWindowsWitnessIo,
	type ClaudeWitnessEvent,
} from "./native-claude-continuity";
import {
	NativeClaudeToolCallOwner,
	type NativeClaudeToolCallDispatch,
	type NativeClaudeToolCallLaneView,
} from "./native-claude-tool-calls";
import { isStableCliVersionAtLeast } from "./native-cli-version-floor";
import { isNativeConversationId } from "./native-conversation";
import type { NativeHookEvent } from "./native-hook-protocol";
import type { OwnedNativeCodexBackendResource } from "./native-launch-codex-backend";
import { isValidNativeMcpThreadId, isValidNativeMcpToolUseId } from "./native-mcp-stdio";
import { SESSION_PEER_MCP_TOOL_NAMES } from "./native-session-peer";
import type { NativeCliBackend } from "./session-backend";

/**
 * #682: the minimum Claude CLI version admitted for `/clear` MCP recovery. The
 * sequence was proved end to end on Claude Code 2.1.330 (same MCP stdio
 * connection across `/clear`; authenticated root `SessionEnd(reason=clear, old
 * id)` then root `SessionStart(source=clear, new id)`;
 * `_meta["claudecode/toolUseId"]` equal to the root `PreToolUse` `tool_use_id`
 * before and after the clear). Newer well-formed stable versions are admitted on
 * the assumption that they keep the same sequence, without being separately
 * tested; every other recovery check still applies. A run whose own verified launch receipt names an older,
 * malformed, prerelease, or build-tagged version — or carries none — keeps
 * terminal revocation at `/clear`.
 */
export const NATIVE_MCP_CLAUDE_CLEAR_RECOVERY_MIN_CLI_VERSION = "2.1.330";

/**
 * Conversations one lane may have served across clears. A clear that would exceed
 * it is not recovered (the lane is revoked), so no retired id is ever forgotten.
 */
export const NATIVE_MCP_CLEAR_MAX_CONVERSATIONS = 64;

/**
 * #839: how long after a conversation's scope ended a `/resume` back to it grants no
 * calls. Claude's hooks carry no activation identity, so a revisited scope admits a
 * `PreToolUse` only by when its relay began ({@linkcode NativeHookEvent.relayStartedAtMs}),
 * never by when the host processed it: bytes a relay already wrote can outlive the
 * relay. Claude spawns a hook only while its conversation is current and kills it at
 * {@linkcode NATIVE_HOOK_TIMEOUT_SECONDS}, so a relay of the earlier activation began
 * within that limit of the old scope's end; the margin covers host scheduling. A
 * revisit therefore needs a relay that began at or after both that end plus this
 * window and the revisit's own acceptance. Every key spent before stays spent.
 */
export const NATIVE_MCP_REVISIT_QUARANTINE_MS = NATIVE_HOOK_TIMEOUT_SECONDS * 1000 + 10_000;

/**
 * One conversation scope of a lane (#682). Its object identity is the scope's lifecycle
 * token: a call admitted under it stays current only while it is still the lane's scope
 * and has not ended. Ending is terminal, and an ended scope stays readable.
 */
export interface NativeMcpLaneScope {
	/** The one provider conversation this scope serves. */
	readonly conversationId: string;
	readonly ended: boolean;
	/**
	 * The scope's one exact-run object, created at its first proved call and handed to
	 * every later call of this scope unchanged; a successor scope gets a new one.
	 */
	readonly runScope?: NativeMcpLaneRunScope;
	/**
	 * Every `tools/call` must consume one exact correlation recorded from this
	 * conversation's own authenticated root `PreToolUse`, and discovery is metadata-only.
	 */
	readonly correlated: boolean;
	/**
	 * #839: on a Codex lane, the owned TUI relay's selection epoch whose candidate or
	 * root this scope serves. A scope without one is never followed to a successor.
	 */
	readonly codexSelection?: number;
	readonly codexInitialConnection?: string;
	/**
	 * A rebound suspends peer delivery (`null`) until a root start proves the replacement.
	 * Object identity fences pending operations even on a later return to the original.
	 */
	readonly peerTranscript?: { readonly key: string } | null;
}

/** The `tools/call` fields the lane matches on. None of them is authority by itself. */
export interface NativeMcpLaneCallKey {
	readonly name: unknown;
	readonly toolUseId: unknown;
	readonly threadId?: unknown;
}

/** One admitted call, for as long as it is in flight. */
export interface NativeMcpLaneCall {
	/** The exact frozen context handed to the delegate. */
	readonly context: NativeMcpLaneContext;
	readonly scope: NativeMcpLaneScope;
	readonly runScope: NativeMcpLaneRunScope;
	/**
	 * #1020: whether THIS call carries its backend's root proof — a Codex call
	 * naming its bound root thread, or a Claude call that consumed the
	 * correlation of its own accepted root `PreToolUse` (a successor-scope call
	 * as before, or a first-scope call of one of the two peer tools). Only a
	 * root-proved call's capability may carry the host's peer messaging client;
	 * a subagent's or worker's call never has it.
	 */
	readonly rootProved: boolean;
}

/** What the row's manager answers and does for one lane. Every answer is read at call time. */
export interface NativeMcpLaneHost {
	/** The run is not retired and is still its row's run. */
	runOwned(): boolean;
	/** Every fence of the lane's exact run holds: row, run, live child, generation, admission, and workspace. */
	runFencesHold(): boolean;
	/** The row's conversation now. On an accept or a loss, `live` has already changed and the id has not. */
	identity(): {
		readonly conversationId?: string;
		readonly live: boolean;
		readonly confirmed: boolean;
		/** The conversation this launch was asked to resume. */
		readonly resumeTarget?: string;
	};
	/** The owned Codex backend the row retains now. */
	retainedBackend(): OwnedNativeCodexBackendResource | undefined;
	/** The CLI version this launch's own receipt verified. */
	claudeVersion(): string | undefined;
	route(): ClaudeContinuityRoute | undefined;
	/** The row is an attached Claude session whose MCP connection was proved. */
	attachedRecoveryProved(): boolean;
	/** Another provider conversation is about to speak for the lane. */
	providerChanging(): void;
	/** The conversation was cleared: its peer address is not valid any more. */
	peerAddressCleared(providerId: string): void;
	/** The scope just ended, and its calls are not aborted yet. Must not throw. */
	scopeEnded(scope: NativeMcpLaneScope): void;
	/** The scope's exact-run object exists. `serves` answers for it until the scope ends. */
	runScopeOpened(runScope: NativeMcpLaneRunScope, serves: (sessionId: string) => boolean): void;
	/** A call is admitted and about to be invoked. Answers the synchronous settle for it. */
	callOpened(call: NativeMcpLaneCall): () => void;
	promote(step: ClaudePromotionStep): void;
	routeSaved(route: ClaudeContinuityRoute): void;
}

/** Synchronous reads of one owned Codex backend and its TUI relay's published root. */
export interface NativeMcpLaneCodexReads {
	/** Ready, not retired or settled, and not known by its own lease to be ending. */
	live(resource: OwnedNativeCodexBackendResource): boolean;
	/** The relay withdrew its root facts, or they are unreadable. */
	withdrawn(resource: OwnedNativeCodexBackendResource): boolean;
	reconnecting(resource: OwnedNativeCodexBackendResource): boolean;
	/** The relay's current candidate or bound root thread, with its in-session selection epoch. */
	selection(resource: OwnedNativeCodexBackendResource): {
		readonly threadId: string;
		readonly selection: number;
		readonly connectionId?: string;
	} | undefined;
}

export interface NativeMcpLaneOptions {
	readonly rowId: string;
	readonly backend: NativeCliBackend;
	/** The row's canonical workspace when the lane is armed. */
	readonly workspace: string;
	readonly host: NativeMcpLaneHost;
	readonly codex: NativeMcpLaneCodexReads;
	/** The machine-wide monotonic clock the lane's relays stamp with. */
	readonly now: () => number;
	/** The stable host MCP server name provider tool names carry. */
	readonly serverName: () => string | undefined;
	/** Codex only: authority survives a reconnect of the same relay. */
	readonly codexContinuity?: boolean;
	/** Claude only: present when this lane follows a continued conversation. */
	readonly claudeContinuity?: {
		readonly platform: NodeJS.Platform;
		readonly witnessIo?: () => ClaudeWindowsWitnessIo | undefined;
		readonly onWitness?: (event: ClaudeWitnessEvent) => void;
	};
}

/** What the run may ask and report about a continued Claude conversation. Lane transitions are not among them. */
export type NativeMcpLaneClaude =
	Omit<NativeClaudeContinuity, "accept" | "identityLost" | "transcriptRebound" | "decisionFor">;

/** One authenticated hook's pass through the observer, from {@link NativeMcpLane.beginHook}. */
export interface NativeMcpLaneHookPass {
	/** The observer positively accepted this hook as that session's root tool request. */
	toolAccepted(sessionId: string | undefined): boolean;
}

class LaneHookPass implements NativeMcpLaneHookPass {
	constructor(
		/** Which half of a conversation replacement this hook is, if any. */
		readonly replacement: "end" | "start" | undefined,
		readonly tool: NativeClaudeToolCallDispatch | undefined,
	) {}

	toolAccepted(sessionId: string | undefined): boolean {
		return this.tool?.accepted === true && this.tool.sessionId === sessionId;
	}
}

/** Transition metadata for a correlated scope (#682, #839). Pending correlations belong to the tool-call owner. */
interface ScopeReplacement {
	/**
	 * #839: for a `/resume` back to a conversation this lane already served, the
	 * earliest relay start (on the lane's clock) whose `PreToolUse`
	 * may correlate: the later of the revisit's acceptance and that conversation's
	 * previous scope end plus {@linkcode NATIVE_MCP_REVISIT_QUARANTINE_MS}. An edge
	 * whose relay began earlier, or carries no stamp, may belong to the earlier
	 * activation however late it arrives; it is spent. Absent for every other scope.
	 */
	readonly quarantineUntil?: number;
	/**
	 * #839: for the same revisit, the validated relay start of the accepted root
	 * `SessionStart(source=resume)` that opened it. A root
	 * `SessionEnd(reason=clear|resume)` of this conversation whose relay began
	 * strictly earlier is the earlier activation's own end, delivered late: it is
	 * dropped before the lane or the observer sees it. Absent (no valid start
	 * stamp), no end is ever classified as stale.
	 */
	readonly revisitStartRelayAt?: number;
}

interface ScopeProof {
	readonly successor?: ScopeReplacement;
	/**
	 * For a replacement scope: the broker's opaque identity of the ONE authenticated
	 * relay connection that was live across the replacement. The scope is current only
	 * while that exact connection still is.
	 */
	readonly connection?: object;
	readonly codexSelection?: number;
	readonly codexInitialConnection?: string;
}

/** The lane's own half of a scope. Consumers hold it as the readonly {@link NativeMcpLaneScope}. */
class LaneScope implements NativeMcpLaneScope {
	/** Aborted once when this scope ends (a proved replacement, or the lane's revocation). */
	readonly controller = new AbortController();
	readonly successor?: ScopeReplacement;
	readonly connection?: object;
	readonly codexSelection?: number;
	readonly codexInitialConnection?: string;
	ended = false;
	runScope?: NativeMcpLaneRunScope;
	peerTranscript?: { readonly key: string } | null;

	constructor(readonly conversationId: string, proof: ScopeProof = {}) {
		this.successor = proof.successor;
		this.connection = proof.connection;
		this.codexSelection = proof.codexSelection;
		this.codexInitialConnection = proof.codexInitialConnection;
	}

	get correlated(): boolean { return this.successor !== undefined; }
}

/**
 * A Claude conversation replacement in progress (#682, #839). Either
 * the accepted first half of a `/clear` or `/resume` — the root
 * `SessionEnd(reason=clear|resume)` of the current scope's own conversation was
 * authenticated and the old scope already ended — or a start-only successor staged
 * during its own root `SessionStart` dispatch, with the old scope ended at that
 * dispatch. Only the exact successor root `SessionStart` that the run's observer
 * accepts may open the next scope; anything else revokes the lane.
 */
interface PendingReplacement {
	readonly endedConversationId: string;
	/** The broker's identity of the authenticated relay connection live at the end (or start-only start). */
	readonly connection: object;
	/** True only during the `SessionEnd` dispatch itself. */
	endDispatch: boolean;
	/**
	 * True once the observer positively withdrew the ended identity in that dispatch.
	 * A start-only successor (#839) sets it at staging: it has no end half, and with
	 * `endDispatch` false any identity loss during its start dispatch still revokes.
	 */
	endAccepted: boolean;
	/** The successor session id, only during its exact successor `SessionStart` dispatch. */
	startSessionId?: string;
	/**
	 * #839: the successor start's source. A `resume` successor may name a
	 * conversation this lane already served (resuming back); a `clear` successor
	 * must name a conversation it never served.
	 */
	startSource?: "clear" | "resume";
	/** #839: the validated relay start of this exact successor start dispatch, if stamped. */
	startRelayAt?: number;
	/**
	 * #839: the accepted end's reason, which the successor start's source must
	 * match; absent for a start-only successor, which saw no end.
	 */
	readonly endReason?: "clear" | "resume";
}

export class NativeMcpLane {
	readonly workspace: string;
	/** An owned Codex lane whose authority survives a reconnect of the same relay. */
	readonly codexContinuity: boolean;
	readonly #rowId: string;
	/** A Codex lane's relay and conversation live in the run's OWNED app-server, so a live TUI alone proves nothing. */
	readonly #backend: NativeCliBackend;
	readonly #host: NativeMcpLaneHost;
	readonly #codex: NativeMcpLaneCodexReads;
	readonly #now: () => number;
	/** Which provider id speaks for the scope's owner. Absent unless the lane follows continued conversations. */
	readonly #claude?: NativeClaudeContinuity;
	/** Spent keys and one-use correlations. It asks for a revocation through the view; only the lane performs it. */
	readonly #toolCalls: NativeClaudeToolCallOwner;
	readonly #callView: NativeClaudeToolCallLaneView;
	/** Aborted once, at revocation. */
	readonly #controller = new AbortController();
	/** The broker registration of THIS launch, until revocation. */
	#registration?: NativeMcpRegistration;
	/** #911: withdraws this launch's staged Codex startup catalog, called once at revocation. */
	#withdrawStartupCatalog?: () => void;
	/** The exact owned backend captured when the lane bound; re-proved on every call. */
	#ownedBackend?: OwnedNativeCodexBackendResource;
	#scope?: LaneScope;
	/** True once any scope was opened. */
	#everBound = false;
	/**
	 * Every conversation any scope of this lane ever served, for the transport's whole
	 * lifetime: a clear may never reopen one of them (a `/resume` may, #839). Bounded; a
	 * replacement that would exceed the bound is not recovered.
	 */
	readonly #served = new Set<string>();
	/**
	 * #839: when each served conversation's newest scope ended; a `/resume` back to it
	 * is quarantined from that moment. Bounded by {@link #served}.
	 */
	readonly #endedAt = new Map<string, number>();
	/** While present the lane has NO current scope, so every request is refused. */
	#replacement?: PendingReplacement;
	/**
	 * #839: present only on a Codex lane between the identity loss that ended its
	 * current scope because the owned TUI relay re-armed on an in-session successor
	 * root (`/new`, an exact `/resume`, or `/fork`) and the successor's own validated
	 * identity. While present the lane has NO current scope, so every request is
	 * refused; the next identity either opens the successor scope or revokes.
	 */
	#codexSuccessor?: { readonly afterSelection: number };
	#revoked = false;

	constructor(options: NativeMcpLaneOptions) {
		this.workspace = options.workspace;
		this.codexContinuity = options.backend === "codex" && options.codexContinuity === true;
		this.#rowId = options.rowId;
		this.#backend = options.backend;
		this.#host = options.host;
		this.#codex = options.codex;
		this.#now = options.now;
		const continuity = options.backend === "claude" ? options.claudeContinuity : undefined;
		this.#toolCalls = new NativeClaudeToolCallOwner({
			continuity: continuity !== undefined, now: options.now, serverName: options.serverName,
		});
		if (continuity !== undefined) {
			this.#claude = new NativeClaudeContinuity({
				workspace: options.workspace, lane: this.#continuityPort(), now: options.now, ...continuity,
			});
		}
		this.#callView = this.#toolCallView();
	}

	/* ----------------------------- what the lane is now ----------------------------- */

	get revoked(): boolean { return this.#revoked; }

	/** The transport's lifetime: aborted once, at revocation, never by one scope's end. */
	get signal(): AbortSignal { return this.#controller.signal; }

	/** The exact owned Codex backend this lane bound on. */
	get ownedBackend(): OwnedNativeCodexBackendResource | undefined { return this.#ownedBackend; }

	get claude(): NativeMcpLaneClaude | undefined { return this.#claude; }

	/**
	 * Every fence of this lane, right now, without any conversation: not revoked, the
	 * host's run fences, and, for Codex, the exact pinned owned backend still live.
	 */
	runCurrent(): boolean {
		if (this.#revoked || !this.#host.runFencesHold()) return false;
		if (this.#backend !== "codex") return true;
		const resource = this.#ownedBackend;
		return resource !== undefined && this.#host.retainedBackend() === resource
			&& this.#codex.live(resource) && !this.#codex.withdrawn(resource);
	}

	/**
	 * The lane's current conversation scope, when — and only when — every run fence
	 * holds right now, no replacement is pending, the scope's conversation is
	 * still the row's proved, live one, and (for a replacement scope) the exact
	 * relay connection that spanned the replacement is still the live one.
	 */
	currentScope(): NativeMcpLaneScope | undefined { return this.#current(); }

	/** The newest scope, also after it ended. It proves nothing and admits nothing. */
	retainedScope(): NativeMcpLaneScope | undefined { return this.#scope; }

	/**
	 * The newest scope while it is open, WITHOUT the run and conversation fences: only for
	 * matching discovery evidence that authorizes nothing by itself.
	 */
	unfencedOpenScope(): NativeMcpLaneScope | undefined {
		const scope = this.#scope;
		return this.#revoked || scope === undefined || scope.ended || this.#replacement !== undefined ? undefined : scope;
	}

	/**
	 * Whether the scope's owner may still be served. A continuity owner outlives
	 * individual transports and transient observation gaps. A new call still has to
	 * prove its current provider scope separately.
	 */
	ownerScopeCurrent(scope: NativeMcpLaneScope): boolean {
		return this.#claude === undefined && !this.codexContinuity
			? this.#current() === scope
			: this.#scope === scope && !scope.ended && this.runCurrent();
	}

	/** One authenticated relay connection is live right now. */
	connected(): boolean { return this.#liveConnection() !== undefined; }

	/**
	 * Whether `tools/list` may be answered from the host's fixed catalog: before the first
	 * scope, always on a Claude continuity lane, while an owned Codex relay reconnects, and
	 * (#839) between scopes for a Codex in-session successor root (a native Codex CLI starts
	 * one MCP server per thread, which may list only once). It grants no call.
	 */
	servesFixedCatalog(): boolean {
		if (this.#revoked) return false;
		if (!this.#everBound || this.#claude !== undefined) return true;
		const resource = this.#ownedBackend;
		return (this.codexContinuity && resource !== undefined && this.#codex.reconnecting(resource) && this.runCurrent())
			|| this.#codexSuccessorPending();
	}

	/** No conversation is or was bound yet, or a Codex lane is positively between two of them. */
	rootFreeWindow(): boolean {
		return !this.#revoked && this.#replacement === undefined && (!this.#everBound || this.#codexSuccessorPending());
	}

	/**
	 * #822: a diagnostic label for the first reason an owned Codex lane has no current
	 * scope, in a fixed order, or `undefined` when nothing below fails. Never a fence.
	 */
	loss(): string | undefined {
		if (this.#revoked) return "lane-revoked";
		if (!this.runCurrent()) {
			const resource = this.#ownedBackend;
			if (resource !== undefined && this.#codex.withdrawn(resource)) return "root-withdrawn";
			if (resource === undefined || this.#host.retainedBackend() !== resource || !this.#codex.live(resource)) {
				return "backend-not-live";
			}
			return "run-not-current";
		}
		if (this.#replacement !== undefined) return "clear-pending";
		const scope = this.#scope;
		if (scope === undefined) return "unbound";
		if (scope.ended) return this.#codexSuccessor !== undefined ? "successor-root" : "scope-ended";
		const identity = this.#host.identity();
		if (!identity.live) return "conversation-not-live";
		if (identity.conversationId !== scope.conversationId) return "conversation-changed";
		if (scope.connection !== undefined && this.#liveConnection() !== scope.connection) return "connection-changed";
		return undefined;
	}

	#current(): LaneScope | undefined {
		if (!this.runCurrent()) return undefined;
		const scope = this.#scope;
		const identity = this.#host.identity();
		if (this.#replacement !== undefined || scope === undefined || scope.ended
			|| this.#claude?.ended === true || !identity.live
			|| identity.conversationId !== this.#providerOf(scope)) {
			return undefined;
		}
		if (scope.connection !== undefined && this.#liveConnection() !== scope.connection) {
			return undefined;
		}
		if (this.codexContinuity && this.#ownedBackend !== undefined) {
			const current = this.#codex.selection(this.#ownedBackend);
			if (current?.connectionId === undefined || current.threadId !== scope.conversationId
				|| current.selection !== scope.codexSelection) return undefined;
		}
		return scope;
	}

	/** The provider conversation that speaks for this scope's owner now. */
	#providerOf(scope: LaneScope): string {
		return this.#claude?.providerId ?? scope.conversationId;
	}

	/** The broker's opaque identity of this lane's live authenticated relay connection, if any. */
	#liveConnection(): object | undefined {
		const read = this.#registration?.liveConnection;
		if (typeof read !== "function") {
			return undefined;
		}
		try {
			const connection = read();
			return typeof connection === "object" && connection !== null ? connection : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * #839: whether this Codex lane is positively between scopes for an in-session
	 * successor root: its previous scope ended for that successor and every run fence
	 * still holds. Discovery there is metadata only; calls stay refused until the
	 * successor's own scope opens.
	 */
	#codexSuccessorPending(): boolean {
		return this.#codexSuccessor !== undefined && this.#scope?.ended === true && this.runCurrent();
	}

	/* ------------------------------ transport lifecycle ------------------------------ */

	/** Take ownership of this launch's own validated broker registration, until revocation. */
	adopt(registration: NativeMcpRegistration): void {
		this.#registration = registration;
	}

	/** Hold the staged startup catalog's withdrawal until revocation; a revoked lane withdraws it now. */
	holdStartupCatalog(withdraw: () => void): void {
		if (this.#revoked) withdraw();
		else this.#withdrawStartupCatalog = withdraw;
	}

	/** This owned backend settled: a Codex lane it carried, or that never bound another, ends with it. */
	backendSettled(resource: OwnedNativeCodexBackendResource): void {
		if (this.#backend === "codex" && (this.#ownedBackend ?? resource) === resource) this.revoke();
	}

	/**
	 * A Codex root withdrawal keeps the observer's saved identity (no identity loss
	 * is emitted), but the lane ends here (#682) when the observer publishes.
	 */
	revokeIfRootWithdrawn(): void {
		const resource = this.#ownedBackend;
		if (resource !== undefined && this.#host.retainedBackend() === resource && this.#codex.withdrawn(resource)) {
			this.revoke();
		}
	}

	/**
	 * Revoke the lane, once and terminally: release its broker registration (which
	 * invalidates the bootstrap and aborts the broker's in-flight calls) and abort
	 * every delegate signal. Staged files are NOT touched here; they follow the run's
	 * own settlement.
	 */
	revoke(): void {
		if (this.#revoked) return;
		this.#revoked = true;
		this.#replacement = undefined;
		const withdrawStartupCatalog = this.#withdrawStartupCatalog;
		this.#withdrawStartupCatalog = undefined;
		withdrawStartupCatalog?.();
		// The current conversation scope ends with its transport: its calls and its
		// exact-run object are aborted for good.
		this.#endScope(this.#scope);
		const registration = this.#registration;
		this.#registration = undefined;
		if (registration !== undefined) {
			try {
				registration.release();
			} catch {
				// The broker owns its own refusal to release; the lane is revoked either way.
			}
		}
		this.#controller.abort();
	}

	/** End one conversation scope, once: its calls and its run object are aborted for good. */
	#endScope(scope: LaneScope | undefined): void {
		if (scope === undefined || scope.ended) {
			return;
		}
		scope.ended = true;
		this.#endedAt.set(scope.conversationId, this.#now());
		this.#host.scopeEnded(scope);
		// A buffered predecessor call can still arrive on the same relay.
		this.#toolCalls.retireScope(scope, this.#callView);
		scope.controller.abort();
	}

	/* ------------------------------- conversation scope ------------------------------- */

	/**
	 * The run accepted this conversation proof. The first one binds the lane, once; any later
	 * accepted proof of a DIFFERENT conversation revokes it. The exceptions are a Claude
	 * continuity decision; the successor of a proved Claude `/clear` (#682) or `/resume`
	 * (#839), accepted during its exact root `SessionStart` dispatch; and (#839) an owned
	 * Codex lane's in-session successor root. Each opens a fresh scope on the SAME transport.
	 * Reported only from the fenced identity channel, after acceptance.
	 */
	conversationAccepted(conversationId: string): void {
		if (this.#revoked) return;
		const claude = this.#claude;
		if (claude !== undefined) {
			if (claude.providerId !== conversationId) this.#host.providerChanging();
			claude.accept(conversationId);
			return;
		}
		if (this.#replacement !== undefined) {
			this.#acceptReplacement(this.#replacement, conversationId);
		} else if (this.#codexSuccessor !== undefined) {
			this.#acceptCodexSuccessor(this.#codexSuccessor.afterSelection, conversationId);
		} else if (this.#scope === undefined) {
			this.#bindFirst(conversationId);
		} else if (this.#scope.conversationId !== conversationId) {
			this.revoke();
		}
	}

	/**
	 * An observed identity loss (#682). It revokes the lane — unless it is the
	 * observer's own withdrawal inside the very `SessionEnd(reason=clear|resume)` dispatch
	 * this lane already accepted as the first half of a proved replacement, which is the
	 * positive evidence that half requires — or (#839) a Codex lane whose owned TUI
	 * relay re-armed on an in-session successor root: its current scope ends at once
	 * (aborting its calls) and the transport stays for that successor's own identity.
	 */
	conversationLost(): void {
		if (this.#claude !== undefined) {
			this.#claude.identityLost();
			return;
		}
		const replacement = this.#replacement;
		if (replacement !== undefined && replacement.endDispatch && !replacement.endAccepted) {
			replacement.endAccepted = true;
			return;
		}
		if (this.#beginCodexSuccessor()) return;
		this.revoke();
	}

	#bindFirst(conversationId: string): void {
		let selected: ReturnType<NativeMcpLaneCodexReads["selection"]>;
		if (this.#backend === "codex") {
			// A Codex conversation is carried by this run's owned backend: bind only
			// while that exact backend is ready and running, and pin it.
			const resource = this.#host.retainedBackend();
			if (resource === undefined || !this.#codex.live(resource) || this.#codex.withdrawn(resource)) {
				this.revoke();
				return;
			}
			this.#ownedBackend = resource;
			// #839: a Codex scope remembers the relay selection it serves, so an
			// in-session successor can later be told apart from a loss.
			selected = this.#codex.selection(resource);
		}
		// #839: the launch's expected `--resume` id proves the restore target, not that
		// this start was the launch boundary (a missed first proof and an in-process
		// resume back to it look the same), so a Claude restore's first scope admits
		// calls only through exact per-call correlation, like a successor.
		const correlateFirstResume = this.#backend === "claude" && this.#host.identity().resumeTarget === conversationId;
		this.#open(new LaneScope(conversationId, {
			...(correlateFirstResume ? { successor: {} } : {}),
			...(selected !== undefined && selected.threadId === conversationId
				? { codexSelection: selected.selection, codexInitialConnection: selected.connectionId }
				: {}),
		}));
	}

	/**
	 * The successor must be accepted during its exact root `SessionStart` dispatch, on the same
	 * live launch and the same live authenticated relay connection, and a `/clear` successor
	 * names a conversation this lane never served. Any other proof while a replacement is
	 * pending is an unproved transition.
	 */
	#acceptReplacement(replacement: PendingReplacement, conversationId: string): void {
		const served = this.#served.has(conversationId);
		const admitted = replacement.startSource === "resume"
			? served || this.#served.size < NATIVE_MCP_CLEAR_MAX_CONVERSATIONS
			: !served && this.#served.size < NATIVE_MCP_CLEAR_MAX_CONVERSATIONS;
		if (replacement.startSessionId !== conversationId || !replacement.endAccepted || !admitted
			|| !this.runCurrent() || this.#liveConnection() !== replacement.connection) {
			this.revoke();
			return;
		}
		this.#replacement = undefined;
		const { connection, startRelayAt } = replacement;
		this.#open(new LaneScope(conversationId, {
			connection,
			successor: served
				? {
					// A served conversation's scope always ended before; if its end
					// were somehow unrecorded, the quarantine runs from now.
					quarantineUntil: Math.max(this.#now(),
						(this.#endedAt.get(conversationId) ?? this.#now()) + NATIVE_MCP_REVISIT_QUARANTINE_MS),
					...(startRelayAt === undefined ? {} : { revisitStartRelayAt: startRelayAt }),
				}
				: {},
		}));
	}

	/**
	 * #839: whether this identity loss is a Codex lane's in-session successor — the
	 * lane bound, its current scope open under a known
	 * selection epoch, every run fence holding (the exact pinned owned backend live
	 * and its relay NOT withdrawn), and that relay now naming a strictly newer
	 * selection. If so the current scope ends and the lane waits for the successor.
	 */
	#beginCodexSuccessor(): boolean {
		const scope = this.#scope;
		const resource = this.#ownedBackend;
		if (this.#backend !== "codex" || this.#revoked || this.#replacement !== undefined
			|| this.#codexSuccessor !== undefined || scope === undefined || scope.ended
			|| scope.codexSelection === undefined || resource === undefined || !this.runCurrent()) {
			return false;
		}
		const current = this.#codex.selection(resource);
		if (current === undefined || current.selection <= scope.codexSelection) {
			return false;
		}
		this.#endScope(scope);
		this.#codexSuccessor = { afterSelection: scope.codexSelection };
		return true;
	}

	/**
	 * #839: the successor's own validated identity. It opens the next scope on
	 * the SAME transport only when it is exactly the owned relay's current,
	 * strictly newer selection, with every run fence holding; anything else is
	 * an unproved transition.
	 */
	#acceptCodexSuccessor(afterSelection: number, conversationId: string): void {
		this.#codexSuccessor = undefined;
		const resource = this.#ownedBackend;
		const current = resource === undefined ? undefined : this.#codex.selection(resource);
		if (this.#scope?.ended !== true || current === undefined || current.threadId !== conversationId
			|| current.selection <= afterSelection
			|| (!this.#served.has(conversationId) && this.#served.size >= NATIVE_MCP_CLEAR_MAX_CONVERSATIONS)
			|| !this.runCurrent()) {
			this.revoke();
			return;
		}
		this.#open(new LaneScope(conversationId, {
			codexSelection: current.selection, codexInitialConnection: current.connectionId,
		}));
	}

	#open(scope: LaneScope): void {
		this.#scope = scope;
		this.#everBound = true;
		this.#served.add(scope.conversationId);
	}

	/**
	 * What the continuity owner may ask and do. Each answer is read from the
	 * host and lane at call time; that owner alone decides who speaks for the scope.
	 */
	#continuityPort(): ClaudeContinuityLane {
		const host = this.#host;
		return {
			revoked: () => this.#revoked,
			current: () => this.runCurrent(),
			runOwned: () => host.runOwned(),
			identity: () => host.identity(),
			route: () => host.route(),
			scope: () => this.#scope,
			retireCalls: () => {
				if (this.#scope !== undefined) this.#toolCalls.retireSuccessor(this.#scope, this.#callView);
			},
			endScope: (clearedProviderId) => {
				if (clearedProviderId !== undefined && this.#scope?.ended !== true) host.peerAddressCleared(clearedProviderId);
				this.#endScope(this.#scope);
			},
			openScope: (logicalId) => {
				// The continuity owner, not the served set, remembers its logical owners.
				this.#scope = new LaneScope(logicalId, { successor: {} });
				this.#everBound = true;
			},
			promote: (step) => host.promote(step),
			routeSaved: (route) => host.routeSaved(route),
		};
	}

	/* ------------------------------ Claude hook phases ------------------------------ */

	/** Before any conversation is proved, an authenticated root tool hook reserves its key as a veto only. */
	reservePreProof(event: NativeHookEvent): void {
		this.#toolCalls.reservePreProofKey(this.#callView, event);
	}

	/**
	 * #839: true only for a provably stale end in a revisited conversation: a root
	 * Claude `SessionEnd(reason=clear|resume)` naming the current revisit scope's
	 * conversation whose relay began, by its own stamp, strictly before the relay of
	 * the resume start that opened that scope. That conversation's earlier activation
	 * ended exactly that way, and a relay killed at Claude's hook timeout cannot
	 * retract bytes it already wrote. Host acceptance is not the cutoff: a start
	 * whose relay timed out can still be buffered while a genuine end of the new
	 * visit has already begun its own relay. The same holds while that revisit's
	 * genuine end has already closed its scope and the accepted replacement waits
	 * for its successor start, on the same run and the same live connection: an
	 * older end must not cancel that pending successor. Anything ambiguous (either
	 * stamp missing, a stamp from the future, another reason, or any other scope)
	 * is not stale and keeps its ordinary fail-closed handling.
	 */
	isStaleRevisitEnd(event: NativeHookEvent): boolean {
		if (this.#claude !== undefined || event.backend !== "claude" || event.hook_event_name !== "SessionEnd"
			|| event.agent_id !== undefined || (event.reason !== "clear" && event.reason !== "resume")) {
			return false;
		}
		let scope = this.#current();
		const replacement = this.#replacement;
		const ended = this.#scope;
		if (scope === undefined && ended?.ended === true && replacement !== undefined
			&& replacement.endReason !== undefined && replacement.endAccepted && !replacement.endDispatch
			&& replacement.startSessionId === undefined && replacement.endedConversationId === ended.conversationId
			&& this.runCurrent() && this.#liveConnection() === replacement.connection) {
			// The revisit's genuine end already closed it; its successor is pending.
			scope = ended;
		}
		const startRelayAt = scope?.successor?.revisitStartRelayAt;
		const started = event.relayStartedAtMs;
		return scope !== undefined && startRelayAt !== undefined && event.session_id === scope.conversationId
			&& started !== undefined && Number.isSafeInteger(started) && started >= 0
			&& started < startRelayAt && started <= this.#now();
	}

	/**
	 * One authenticated hook BEFORE the observer sees it. A conversation replacement is
	 * decided first, then a root `PreToolUse` the scope could correlate starts collecting
	 * the observer's verdict (#682). Close the pass with {@link endHook}, whatever happens.
	 */
	beginHook(event: NativeHookEvent): NativeMcpLaneHookPass {
		if (event.backend !== "claude") return new LaneHookPass(undefined, undefined);
		const replacement = this.#claude === undefined ? this.#beginReplacement(event) : undefined;
		return new LaneHookPass(replacement, this.#toolCalls.beginDispatch(this.#callView, event));
	}

	/**
	 * The observer's synchronous verdict that this is a root tool request of the
	 * conversation. Only the hook whose pass is open can receive it.
	 */
	rootToolAccepted(conversationId: string, toolUseId: string, toolName: string): boolean {
		return this.#toolCalls.acceptDispatch(() => this.#host.runOwned(), conversationId, toolUseId, toolName);
	}

	/**
	 * Close one pass, whatever the observer did. The end half of a replacement stands
	 * only if the observer positively withdrew the ended identity DURING that dispatch;
	 * after it, that withdrawal is no longer excused. The start half must have opened
	 * the successor during that exact dispatch. Anything else revokes the lane.
	 */
	endHook(pass: NativeMcpLaneHookPass): void {
		if (!(pass instanceof LaneHookPass)) return;
		if (pass.tool !== undefined) this.#toolCalls.clearDispatch(pass.tool);
		const replacement = this.#replacement;
		if (pass.replacement === undefined || replacement === undefined) return;
		if (pass.replacement === "end" && replacement.endAccepted) {
			replacement.endDispatch = false;
			return;
		}
		this.revoke();
	}

	/**
	 * The observer took this hook without failing. One-use correlations (#682) come only
	 * from such a hook, and a `PreToolUse` only with the positive verdict of its own pass.
	 */
	hookObserved(event: NativeHookEvent, pass: NativeMcpLaneHookPass): void {
		if (event.backend !== "claude" || !(pass instanceof LaneHookPass)) return;
		this.#toolCalls.noteEvent(this.#callView, this.#current(), event, pass.tool);
	}

	/** A hook delivery was lost. While a replacement is pending, that leaves its ordering unproved (#682). */
	hookFailed(): void {
		if (this.#replacement !== undefined) this.revoke();
	}

	/**
	 * The observer reset this conversation's transcript scope in place (#682). It only
	 * removes permission: peer delivery is suspended and EVERY unconsumed correlation of
	 * the scope, a successor's or a first scope's alike, is spent (#1020), because the reset
	 * can be discovered by any hook, not only a `SessionStart`. A later copy is a replay.
	 */
	transcriptRebound(conversationId: string): void {
		if (this.#backend !== "claude") return;
		this.#claude?.transcriptRebound(conversationId);
		const scope = this.#current();
		if (scope === undefined || this.#providerOf(scope) !== conversationId) return;
		scope.peerTranscript = null;
		this.#toolCalls.retireTranscript(scope, this.#callView);
	}

	/**
	 * An accepted root start names the transcript peers may address this session by.
	 * `key` is asked only when the open scope serves that session; an unchanged key
	 * keeps the bound object, and so every operation pending on it.
	 */
	bindPeerTranscript(sessionId: string, key: () => string): void {
		const scope = this.#scope;
		if (scope === undefined || scope.ended || this.#providerOf(scope) !== sessionId) return;
		const next = key();
		if (scope.peerTranscript?.key !== next) scope.peerTranscript = { key: next };
	}

	/**
	 * Whether this run may recover its lane across a Claude `/clear` or `/resume` (#682, #839):
	 * answers the ONE authenticated relay connection live right now (so the transport
	 * demonstrably predates the replacement) for a Claude lane whose run carries this launch's
	 * own verified CLI version receipt at or above the recovery floor, whose given scope is
	 * still exactly current, and whose bounded conversation and key history still has room.
	 * A full history is never forgotten to make room: recovery is refused.
	 */
	#recoverableConnection(scope: LaneScope): object | undefined {
		if (this.#backend !== "claude"
			|| !isStableCliVersionAtLeast(this.#host.claudeVersion(), NATIVE_MCP_CLAUDE_CLEAR_RECOVERY_MIN_CLI_VERSION)
			|| this.#served.size >= NATIVE_MCP_CLEAR_MAX_CONVERSATIONS
			|| !this.#toolCalls.hasRoomAfterFirstScope(this.#toolCalls.firstScopeKeys(scope))
			|| this.#current() !== scope) {
			return undefined;
		}
		const connection = this.#liveConnection();
		return connection === undefined || (scope.connection !== undefined && scope.connection !== connection)
			? undefined : connection;
	}

	/**
	 * Which half of a conversation replacement this hook is (#682, #839), if any. A root
	 * `SessionEnd` of the current scope's conversation either
	 * begins a proved replacement (reason `clear` or `resume` on a recoverable run: the
	 * old scope ends at once, the transport stays) or revokes the lane, as before.
	 * While a replacement is pending, only the exact root `SessionStart` with source
	 * `clear` (naming a conversation this lane never served) or `resume`, in its
	 * canonical workspace, over the same live relay connection, may proceed; a late
	 * NON-lifecycle delivery of the ended conversation changes nothing, and anything
	 * else — a root `SessionStart` naming the ended conversation included — revokes.
	 * Without a pending replacement, such a root `SessionStart` naming a different
	 * conversation on a bound, recoverable lane is a start-only successor (#839). A
	 * root `SessionStart(source=clear)` this lane cannot accept — including on a lane
	 * that never bound, whose earlier proof was missed — is terminal, as is a root
	 * `SessionEnd(reason=clear)` on such a lane.
	 */
	#beginReplacement(event: NativeHookEvent): "end" | "start" | undefined {
		if (this.#revoked) {
			return undefined;
		}
		const root = event.agent_id === undefined;
		const sessionId = event.session_id;
		// #839: a root SessionStart that replaces the conversation in the live process.
		const successorSource = root && event.hook_event_name === "SessionStart"
			&& (event.source === "clear" || event.source === "resume")
			? event.source
			: undefined;
		// #839: a resume start's own relay stamp, kept only when it is a valid reading
		// no later than now; it later bounds which end of that conversation is stale.
		const stamp = event.relayStartedAtMs;
		const startRelayAt = successorSource === "resume" && stamp !== undefined
			&& Number.isSafeInteger(stamp) && stamp >= 0 && stamp <= this.#now()
			? stamp
			: undefined;
		const successorEligible = (): boolean => successorSource !== undefined
			&& isNativeConversationId(sessionId)
			// A `/clear` successor is always a conversation this lane never served; a
			// `/resume` may return to one it served before.
			&& (successorSource === "resume" || !this.#served.has(sessionId))
			&& event.cwd === this.workspace;
		const pending = this.#replacement;
		if (pending !== undefined) {
			// The ended conversation is never its own successor: a root SessionStart
			// naming it (a late copy of an earlier start) is terminal below, as before.
			if (successorEligible() && pending.endReason === successorSource && sessionId !== pending.endedConversationId
				&& this.runCurrent() && this.#liveConnection() === pending.connection) {
				pending.startSessionId = sessionId;
				pending.startSource = successorSource;
				pending.startRelayAt = startRelayAt;
				return "start";
			}
			if (sessionId !== undefined && sessionId === pending.endedConversationId
				&& event.hook_event_name !== "SessionStart" && !(root && event.hook_event_name === "SessionEnd")) {
				// A late NON-lifecycle delivery of the conversation that already ended (a
				// delayed tool or turn hook): it authorizes nothing and is not the
				// successor, so the transition just waits. Any intervening root
				// `SessionEnd` — even a logout of that same old id — is terminal below.
				return undefined;
			}
			this.revoke();
			return undefined;
		}
		const scope = this.#scope;
		if (successorSource !== undefined && scope !== undefined && !scope.ended
			&& sessionId !== scope.conversationId && successorEligible()) {
			// #839: a start-only successor. A `/resume` (or a `/clear` whose end this
			// lane never saw) proves its replacement conversation by its own root
			// SessionStart, accepted during this exact dispatch on the same live launch
			// and the same live authenticated relay connection — the proof a fresh
			// launch resuming that conversation would give. The old scope ends at once;
			// the transport stays. A start the observer does not accept still revokes.
			const connection = this.#recoverableConnection(scope);
			if (connection !== undefined) {
				this.#endScope(scope);
				this.#replacement = {
					endedConversationId: scope.conversationId,
					connection,
					endDispatch: false,
					endAccepted: true,
					startSessionId: sessionId,
					startSource: successorSource,
					...(startRelayAt === undefined ? {} : { startRelayAt }),
				};
				return "start";
			}
		}
		// #839: on a lane that never bound, a `SessionStart(source=resume)` is an
		// ordinary first proof ONLY as this launch's own resume — the exact conversation
		// the host passed to `--resume`, before the row confirmed any conversation.
		// Anything else may be an in-process replacement after a missed first proof.
		const identity = this.#host.identity();
		const launchResume = identity.resumeTarget !== undefined && !identity.confirmed
			&& sessionId === identity.resumeTarget;
		if (root && ((event.hook_event_name === "SessionStart" && event.source === "clear")
			|| (scope === undefined && event.hook_event_name === "SessionStart" && event.source === "resume" && !launchResume)
			|| (scope === undefined && event.hook_event_name === "SessionEnd"
				&& (event.reason === "clear" || event.reason === "resume")))) {
			// A replacement this lane could not accept: never a first (ungated) bind.
			this.revoke();
			return undefined;
		}
		if (scope === undefined || scope.ended || !root || event.hook_event_name !== "SessionEnd"
			|| event.session_id !== scope.conversationId) {
			return undefined;
		}
		// The observer withdraws the identity only for an end that replaces the
		// conversation in the live process (`clear`, `resume`); any other end closes it.
		const endReason = event.reason === "clear" || event.reason === "resume" ? event.reason : undefined;
		const connection = endReason !== undefined ? this.#recoverableConnection(scope) : undefined;
		if (connection !== undefined) {
			this.#endScope(scope);
			this.#replacement = {
				endedConversationId: scope.conversationId,
				connection,
				endDispatch: true,
				endAccepted: false,
				endReason,
			};
			return "end";
		}
		this.revoke();
		return undefined;
	}

	/** The live facts correlation rules read. A full permanent key store asks the lane to revoke. */
	#toolCallView(): NativeClaudeToolCallLaneView {
		const lane = this;
		return {
			backend: this.#backend,
			get revoked() { return lane.#revoked; },
			get clear() { return lane.#replacement !== undefined; },
			get scope() { return lane.#scope; },
			get continuity() { return lane.#claude; },
			get retiredConversations() { return lane.#served; },
			spend: (toolUseId, revokeOnFull) => {
				if (lane.#toolCalls.spend(toolUseId, revokeOnFull)) lane.revoke();
			},
		};
	}

	/* --------------------------------- call admission --------------------------------- */

	/**
	 * One lane call: refused before the delegate is reached unless every fence holds,
	 * handed a frozen host-proved context, and its result discarded (as a rejection,
	 * which the broker answers with a fixed error) if any fence fell while it ran. A
	 * `call` of `undefined` is discovery.
	 *
	 * In a correlated scope (#682) a `tools/call` must additionally consume
	 * one exact, unexpired correlation recorded from that conversation's own
	 * authenticated root `PreToolUse` — one the observer positively accepted — for this
	 * server and this tool name. The MCP tool-use id is only the key that selects it; a
	 * missing, unknown, mismatched, stale, superseded, or already used key is refused
	 * before the delegate.
	 */
	dispatch<T>(
		signal: AbortSignal | undefined,
		call: NativeMcpLaneCallKey | undefined,
		invoke: (context: NativeMcpLaneContext) => Promise<T>,
	): Promise<T> {
		return this.#serve(signal, call, invoke, false);
	}

	/** Resume the saved work of a proved attached Claude owner, without any tool call or correlation. */
	recoverAttached<T>(signal: AbortSignal, invoke: (context: NativeMcpLaneContext) => Promise<T>): Promise<T> {
		return this.#serve(signal, undefined, invoke, true);
	}

	/** With no undecided fork to wait for, everything up to `invoke` is one synchronous stretch. */
	async #serve<T>(
		signal: AbortSignal | undefined,
		call: NativeMcpLaneCallKey | undefined,
		invoke: (context: NativeMcpLaneContext) => Promise<T>,
		recovering: boolean,
	): Promise<T> {
		const claude = this.#claude;
		const toolUseId = call?.toolUseId;
		if (claude !== undefined && isValidNativeMcpToolUseId(toolUseId)) {
			const decided = claude.decisionFor(toolUseId);
			if (decided !== undefined && signal?.aborted !== true) {
				let cancel: (() => void) | undefined;
				const cancelled = new Promise<void>((resolve) => {
					cancel = resolve;
					signal?.addEventListener("abort", cancel, { once: true });
				});
				try { await Promise.race([decided, cancelled]); }
				finally { if (cancel !== undefined) signal?.removeEventListener("abort", cancel); }
			}
		}
		const scope = this.#current();
		if (claude !== undefined && signal?.aborted === true) throw new Error("session-host: the native MCP lane request was cancelled");
		// The tool-call owner reserves presented keys and keeps an armed first-scope
		// peer key until its exact correlation consumes it.
		this.#toolCalls.reserveCall(this.#callView, call);
		if (scope === undefined) {
			throw new Error("session-host: the native MCP lane has no current proved conversation");
		}
		if (recovering && (this.#backend !== "claude" || !this.#host.attachedRecoveryProved() || !this.connected())) {
			throw new Error("session-host: no verified Claude attachment to recover");
		}
		const rootProved = this.#admit(scope, call, recovering);
		const { conversationId } = scope;
		const { signal: combined, isCurrent } = this.#callLifetime(scope, signal, call);
		const runScope = this.#runScopeOf(scope);
		const context: NativeMcpLaneContext = Object.freeze({
			rowId: this.#rowId,
			backend: this.#backend,
			workspace: this.workspace,
			conversationId,
			signal: combined,
			isCurrent,
			run: runScope,
		});
		const settle = this.#host.callOpened({ context, scope, runScope, rootProved });
		let result: T;
		try {
			result = await invoke(context);
		} finally {
			settle();
		}
		if (!isCurrent()) {
			throw new Error("session-host: the native MCP lane was revoked before its result was returned");
		}
		return result;
	}

	/** Refuse a call its scope does not admit; otherwise answer whether it carries its backend's root proof. */
	#admit(scope: LaneScope, call: NativeMcpLaneCallKey | undefined, recovering: boolean): boolean {
		if (scope.successor !== undefined && !recovering
			&& (call === undefined || !this.#toolCalls.consumeSuccessor(scope, this.#callView, call))) {
			// A correlated scope never reaches the delegate without its exact correlation; its
			// discovery is served metadata-only before this point.
			throw new Error("session-host: the native MCP lane refused a call without its exact post-clear correlation");
		}
		// A `tools/list` carries no root proof: metadata only.
		if (call === undefined) return false;
		if (this.#backend === "codex") {
			if (!isValidNativeMcpThreadId(call.threadId) || call.threadId !== scope.conversationId) {
				// #839: the native Codex CLI runs one MCP server per loaded thread and names
				// the thread on every call. Only the bound root thread's calls are served; a
				// previous root, a child agent, or a call naming no thread never is.
				throw new Error("session-host: the native MCP lane refused a Codex call that does not name its bound root thread");
			}
			return true;
		}
		// #1020: the consumption above already admitted a correlated call. In a first
		// scope the two peer tools must consume a correlation of this
		// conversation's own accepted root `PreToolUse` HERE, and a call that
		// fails it is refused before the delegate. Every other first-scope tool
		// keeps its unchanged path and simply gets no peer capability.
		if (scope.successor !== undefined) return true;
		if (!isPeerCall(call)) return false;
		if (!this.#toolCalls.consumeFirst(scope, this.#callView, call)) {
			throw new Error("session-host: the native MCP lane refused a peer call without its exact root PreToolUse correlation");
		}
		return true;
	}

	/** The request, the lane's transport, and this exact conversation scope: any of them ending ends the call. */
	#callLifetime(
		scope: LaneScope,
		request: AbortSignal | undefined,
		call: NativeMcpLaneCallKey | undefined,
	): { readonly signal: AbortSignal; readonly isCurrent: () => boolean } {
		// #1020: a correlated Claude PEER call is pinned to the provider root it
		// was authorized under: a verified continuation fork keeps this scope and
		// the logical owner while the provider id moves, and an in-flight peer
		// call must not outlive that move. Ordinary managed calls keep their
		// unchanged logical-owner continuity.
		const peerProviderId = this.#backend === "claude" && isPeerCall(call) ? this.#providerOf(scope) : undefined;
		const peerTranscript = scope.peerTranscript;
		const codexResource = this.codexContinuity ? this.#ownedBackend : undefined;
		const codexConnection = codexResource === undefined ? undefined : this.#codex.selection(codexResource)?.connectionId;
		const own = [this.#controller.signal, scope.controller.signal];
		const signal = AbortSignal.any(request instanceof AbortSignal ? [request, ...own] : own);
		const isCurrent = (): boolean =>
			!signal.aborted && this.ownerScopeCurrent(scope)
			&& (peerProviderId === undefined || (
				scope.peerTranscript === peerTranscript
				&& this.#providerOf(scope) === peerProviderId
				&& this.#claude?.undecided !== true
				&& this.#current() === scope))
			&& (codexResource === undefined || (codexConnection !== undefined
				&& this.#codex.selection(codexResource)?.connectionId === codexConnection));
		return { signal, isCurrent };
	}

	/**
	 * The scope's one exact-run object, created once at its first proved call. It
	 * carries only the scope's own controller signal — never a request's — and
	 * re-proves the same fence as each call. A scope never rebinds, so every later
	 * call of the same scope shares this object unchanged; a successor
	 * scope gets a different one, and the predecessor's is aborted for good.
	 */
	#runScopeOf(scope: LaneScope): NativeMcpLaneRunScope {
		if (scope.runScope !== undefined) return scope.runScope;
		const { signal } = scope.controller;
		const runScope: NativeMcpLaneRunScope = Object.freeze({
			signal,
			isCurrent: (): boolean => !signal.aborted && this.ownerScopeCurrent(scope),
		});
		scope.runScope = runScope;
		this.#host.runScopeOpened(runScope, (sessionId) => !scope.ended
			&& (scope.conversationId === sessionId || this.#claude?.providerId === sessionId));
		return runScope;
	}
}

/** A call of one of the two peer messaging tools. */
function isPeerCall(call: NativeMcpLaneCallKey | undefined): boolean {
	return typeof call?.name === "string" && SESSION_PEER_MCP_TOOL_NAMES.has(call.name);
}
