/**
 * Native Claude tool-use replay protection and one-use call correlations.
 *
 * The ledger owns the lane's spent-key stores and their bounds. The owner also
 * owns each scope's pending first/successor correlations, observer dispatch
 * verdicts, tool-name parsing, and key reservation mechanics. The instance
 * manager retains lane and scope authority, actual currency computation,
 * provider transitions, live revocation, and peer root proof/dispatch. The
 * clock and all manager-only effects are injected through narrow views, so this
 * module never imports back into the manager.
 */
import {
	NATIVE_MCP_MAX_TOOL_NAME_LENGTH,
	isValidNativeMcpToolUseId,
} from "./native-mcp-stdio";
import { SESSION_PEER_MCP_TOOL_NAMES } from "./native-session-peer";

/** How long one post-clear `PreToolUse` correlation stays usable (covers a provider approval prompt). */
export const NATIVE_MCP_CLEAR_CORRELATION_TTL_MS = 10 * 60_000;

/** Bound for the spent-key stores; reaching it revokes only where requested. */
export const NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS = 4096;

/** Unconsumed correlations one scope holds; the oldest is dropped beyond it. */
export const NATIVE_MCP_CLEAR_MAX_PENDING_CORRELATIONS = 16;

/** Additional hook-age margin retained by continuity spent-key entries. */
export const CLAUDE_MCP_MAX_HOOK_AGE_MS = 30_000;

/** Options for one lane's spent-key owner. */
interface NativeClaudeToolCallLedgerOptions {
	/** Use the bounded expiring continuity map instead of the permanent set. */
	readonly continuity: boolean;
	/** The lane's monotonic clock, including the manager's test seam. */
	readonly now: () => number;
}

/**
 * One lane's spent tool-use ids.
 *
 * The room checks are raw reads: they do not expire entries or read the
 * clock. `has` and `spend` perform the continuity expiry read at the same points
 * as the manager did before this extraction. A continuity spend never asks for
 * revocation, even when its map is full.
 */
class NativeClaudeToolCallLedger {
	readonly #continuity: boolean;
	readonly #now: () => number;
	readonly #permanent = new Set<string>();
	readonly #expiring = new Map<string, number>();

	constructor(options: NativeClaudeToolCallLedgerOptions) {
		this.#continuity = options.continuity;
		this.#now = options.now;
	}

	hasRoom(): boolean {
		return (this.#continuity ? this.#expiring : this.#permanent).size < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS;
	}

	/** Recovery projects only permanent spends plus unspent first-scope keys. */
	hasRoomAfterFirstScope(pending: Iterable<string> | undefined): boolean {
		let projected = this.#permanent.size;
		for (const id of pending ?? []) {
			if (!this.#permanent.has(id)) projected += 1;
		}
		return projected < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS;
	}

	/** Expire continuity entries whose deadline has been reached, oldest first. */
	#expire(): void {
		if (!this.#continuity) return;
		const now = this.#now();
		for (const [id, expiresAt] of this.#expiring) {
			if (expiresAt > now) break;
			this.#expiring.delete(id);
		}
	}

	/** Look up an id, expiring the continuity map before the lookup when applicable. */
	has(id: string): boolean {
		if (!this.#continuity) return this.#permanent.has(id);
		this.#expire();
		return this.#expiring.has(id);
	}

	/**
	 * Record one spent id and answer whether the manager should revoke the lane.
	 * Permanent spends request revocation only when `revokeOnFull` is true and
	 * the bound has been reached; continuity spends always return `false`.
	 */
	spend(id: string, revokeOnFull = true): boolean {
		if (this.#continuity) {
			this.#expire();
			if (!this.#expiring.has(id) && this.#expiring.size < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS) {
				this.#expiring.set(id, this.#now() + NATIVE_MCP_CLEAR_CORRELATION_TTL_MS + CLAUDE_MCP_MAX_HOOK_AGE_MS);
			}
			return false;
		}
		if (this.#permanent.size < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS) {
			this.#permanent.add(id);
		}
		return revokeOnFull && this.#permanent.size >= NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS;
	}
}

/** The narrow hook fields used by the native correlation owner. */
interface NativeClaudeToolCallEvent {
	readonly backend?: string;
	readonly hook_event_name?: string;
	readonly agent_id?: string;
	readonly session_id?: string;
	readonly tool_use_id?: string;
	readonly tool_name?: string;
	readonly prompt_id?: string;
	readonly relayStartedAtMs?: number;
}

/** A scope identity and only the transition facts needed by correlation code. */
interface NativeClaudeToolCallScopeView {
	readonly conversationId: string;
	readonly ended: boolean;
	readonly successor?: {
		readonly quarantineUntil?: number;
	};
}

/** Only the continuity facts read by correlation recording. */
interface NativeClaudeToolCallContinuityView {
	readonly providerId?: string;
	readonly startRelayAt?: number;
}

/**
 * A live, narrow lane view. Getters let the manager keep authority and re-read
 * revocation/clear state at the same points as the original dispatch paths.
 */
export interface NativeClaudeToolCallLaneView {
	readonly backend: "claude" | "codex";
	readonly revoked: boolean;
	readonly clear: boolean;
	readonly scope?: NativeClaudeToolCallScopeView;
	readonly continuity?: NativeClaudeToolCallContinuityView;
	readonly retiredConversations: ReadonlySet<string>;
	/** Spend through the manager, which alone performs any requested revocation. */
	readonly spend: (toolUseId: string, revokeOnFull?: boolean) => void;
}

/** The call fields used for key reservation and exact correlation consumption. */
interface NativeClaudeToolCallRequest {
	readonly name: unknown;
	readonly toolUseId: unknown;
}

/** One root `PreToolUse` in dispatch, and its observer verdict. */
export interface NativeClaudeToolCallDispatch {
	readonly sessionId: string;
	readonly toolUseId: string;
	readonly toolName: string;
	accepted: boolean;
}

interface NativeClaudeToolCallCorrelation {
	/** The exact bare MCP tool name the authenticated `PreToolUse` named for this server. */
	readonly toolName: string;
	/** The `PreToolUse` event's own `prompt_id`, when it carried one. */
	readonly promptId: string | undefined;
	/** Monotonic deadline after which the correlation is stale. */
	readonly expiresAt: number;
}

type PendingCalls = Map<string, NativeClaudeToolCallCorrelation>;

/** Options for the complete per-lane Claude tool-call owner. */
interface NativeClaudeToolCallOwnerOptions extends NativeClaudeToolCallLedgerOptions {
	/** The broker server name used to parse `mcp__<server>__<tool>` hook names. */
	readonly serverName: () => string | undefined;
}

/**
 * The per-lane owner for Claude spent keys and one-use tool-call correlations.
 *
 * Pending maps are keyed by scope identity, not conversation id. The manager
 * supplies the live views and spend callback, decides which scope is current,
 * and performs revocation.
 */
export class NativeClaudeToolCallOwner extends NativeClaudeToolCallLedger {
	readonly #serverName: () => string | undefined;
	readonly #now: () => number;
	readonly #first = new WeakMap<NativeClaudeToolCallScopeView, PendingCalls>();
	readonly #successors = new WeakMap<NativeClaudeToolCallScopeView, PendingCalls>();
	#dispatch?: NativeClaudeToolCallDispatch;

	constructor(options: NativeClaudeToolCallOwnerOptions) {
		super(options);
		this.#serverName = options.serverName;
		this.#now = options.now;
	}

	#successorPending(scope: NativeClaudeToolCallScopeView): PendingCalls {
		let pending = this.#successors.get(scope);
		if (pending === undefined) {
			pending = new Map();
			this.#successors.set(scope, pending);
		}
		return pending;
	}

	/** Keys retained for the recovery projection, without expiring the spent ledger. */
	firstScopeKeys(scope: NativeClaudeToolCallScopeView): Iterable<string> {
		return this.#first.get(scope)?.keys() ?? [];
	}

	/** Retire both scopes' pending maps in the manager's original end order. */
	retireScope(scope: NativeClaudeToolCallScopeView, view: NativeClaudeToolCallLaneView): void {
		const first = this.#first.get(scope);
		this.#first.delete(scope);
		for (const toolUseId of first?.keys() ?? []) {
			view.spend(toolUseId, false);
		}
		if (scope.successor === undefined) return;
		const pending = this.#successorPending(scope);
		const unconsumed = [...pending.keys()];
		pending.clear();
		for (const toolUseId of unconsumed) {
			view.spend(toolUseId);
		}
	}

	/** Retire only a continuity lane's successor correlations. */
	retireSuccessor(scope: NativeClaudeToolCallScopeView, view: NativeClaudeToolCallLaneView): void {
		if (scope.successor === undefined) return;
		const pending = this.#successorPending(scope);
		for (const toolUseId of pending.keys()) {
			view.spend(toolUseId);
		}
		pending.clear();
	}

	/** Retire every unconsumed correlation after a same-session transcript rebound. */
	retireTranscript(scope: NativeClaudeToolCallScopeView, view: NativeClaudeToolCallLaneView): void {
		const successor = scope.successor;
		const successorPending = successor === undefined ? undefined : this.#successorPending(scope);
		const unconsumed = [
			...(successorPending?.keys() ?? []),
			...(this.#first.get(scope)?.keys() ?? []),
		];
		successorPending?.clear();
		this.#first.delete(scope);
		for (const toolUseId of unconsumed) {
			view.spend(toolUseId, successor !== undefined || view.clear);
		}
	}

	/** Reserve a pre-proof root tool key as a veto only. */
	reservePreProofKey(view: NativeClaudeToolCallLaneView, event: NativeClaudeToolCallEvent): void {
		if (view.revoked || view.scope !== undefined || view.clear
			|| event.backend !== "claude" || event.agent_id !== undefined || event.hook_event_name !== "PreToolUse"
			|| !isValidNativeMcpToolUseId(event.tool_use_id) || this.#toolName(event.tool_name) === undefined) {
			return;
		}
		view.spend(event.tool_use_id, false);
	}

	/** Start the observer verdict for one root tool hook, if this lane can correlate it. */
	beginDispatch(view: NativeClaudeToolCallLaneView, event: NativeClaudeToolCallEvent): NativeClaudeToolCallDispatch | undefined {
		if (view.revoked || event.agent_id !== undefined || event.hook_event_name !== "PreToolUse"
			|| typeof event.session_id !== "string" || typeof event.tool_use_id !== "string" || typeof event.tool_name !== "string") {
			return undefined;
		}
		let dispatch: NativeClaudeToolCallDispatch | undefined;
		if (view.scope?.successor === undefined) {
			// First scopes collect verdicts only for their two peer tools.
			if (view.scope !== undefined && !view.clear
				&& SESSION_PEER_MCP_TOOL_NAMES.has(this.#toolName(event.tool_name) ?? "")) {
				dispatch = {
					sessionId: event.session_id!, toolUseId: event.tool_use_id!, toolName: event.tool_name!, accepted: false,
				};
			}
		} else {
			// Successor scopes collect the verdict for every tool.
			dispatch = {
				sessionId: event.session_id!, toolUseId: event.tool_use_id!, toolName: event.tool_name!, accepted: false,
			};
		}
		if (dispatch !== undefined) this.#dispatch = dispatch;
		return dispatch;
	}

	/** Clear only the exact dispatch token installed by the matching finally block. */
	clearDispatch(dispatch: NativeClaudeToolCallDispatch): void {
		if (this.#dispatch === dispatch) this.#dispatch = undefined;
	}

	/** Accept an observer verdict only for the current matching dispatch. */
	acceptDispatch(
		isCurrent: () => boolean,
		conversationId: string,
		toolUseId: string,
		toolName: string,
	): boolean {
		const dispatch = this.#dispatch;
		if (dispatch === undefined || !isCurrent()
			|| dispatch.sessionId !== conversationId || dispatch.toolUseId !== toolUseId || dispatch.toolName !== toolName) {
			return false;
		}
		dispatch.accepted = true;
		return true;
	}

	/** Reserve a presented call key unless this is an armed first-scope peer call. */
	reserveCall(view: NativeClaudeToolCallLaneView, call: NativeClaudeToolCallRequest | undefined): void {
		const observedKey = call?.toolUseId;
		const firstScopePeerCall = view.backend === "claude" && view.scope !== undefined
			&& view.scope.successor === undefined && !view.clear
			&& call !== undefined && typeof call.name === "string" && SESSION_PEER_MCP_TOOL_NAMES.has(call.name);
		if (view.backend === "claude" && !view.revoked && isValidNativeMcpToolUseId(observedKey)
			&& !firstScopePeerCall && (view.scope?.successor === undefined || view.clear)) {
			view.spend(observedKey, view.clear);
		}
	}

	/** Record or invalidate correlations from one authenticated Claude hook. */
	noteEvent(
		view: NativeClaudeToolCallLaneView,
		scope: NativeClaudeToolCallScopeView | undefined,
		event: NativeClaudeToolCallEvent,
		dispatch: NativeClaudeToolCallDispatch | undefined,
	): void {
		const successor = scope?.successor;
		const continuity = view.continuity;
		const providerId = continuity?.providerId ?? scope?.conversationId;
		const seenId = event.tool_use_id;
		const unbound = view.scope === undefined && !view.clear;
		const firstScopePeerEdge = scope !== undefined && !scope.ended && successor === undefined
			&& !view.clear && event.agent_id === undefined
			&& typeof event.session_id === "string" && event.session_id === providerId
			&& SESSION_PEER_MCP_TOOL_NAMES.has(this.#toolName(event.tool_name) ?? "");
		if (!view.revoked && event.agent_id === undefined
			&& (event.hook_event_name === "PreToolUse" || event.hook_event_name === "PostToolUse"
				|| event.hook_event_name === "PostToolUseFailure")
			&& typeof event.session_id === "string"
			&& (view.retiredConversations.has(event.session_id) || (unbound && event.hook_event_name === "PreToolUse"))
			&& (successor === undefined || event.session_id !== providerId)
			&& !firstScopePeerEdge
			&& isValidNativeMcpToolUseId(seenId) && this.#toolName(event.tool_name) !== undefined) {
			if (successor !== undefined && scope !== undefined) this.#successorPending(scope).delete(seenId);
			view.spend(seenId, view.scope?.successor !== undefined || view.clear);
			return;
		}
		if (scope === undefined || successor === undefined
			|| event.agent_id !== undefined || event.session_id !== providerId) {
			if (scope !== undefined && successor === undefined && view.backend === "claude") {
				this.#noteFirstScopeEvent(view, scope, event, dispatch);
			}
			return;
		}
		const pending = this.#successorPending(scope);
		switch (event.hook_event_name) {
			case "PreToolUse": {
				const toolUseId = event.tool_use_id;
				const toolName = this.#toolName(event.tool_name);
				if (toolName === undefined || !isValidNativeMcpToolUseId(toolUseId)) {
					return;
				}
				if (this.has(toolUseId) || pending.has(toolUseId)) {
					pending.delete(toolUseId);
					view.spend(toolUseId);
					return;
				}
				const relayStarted = event.relayStartedAtMs;
				if (continuity !== undefined && (relayStarted === undefined || !Number.isSafeInteger(relayStarted)
					|| relayStarted > this.#now() || relayStarted < Math.max(continuity.startRelayAt ?? 0,
						this.#now() - CLAUDE_MCP_MAX_HOOK_AGE_MS))) return;
				if (successor.quarantineUntil !== undefined
					&& (relayStarted === undefined || !Number.isSafeInteger(relayStarted)
						|| relayStarted < successor.quarantineUntil || relayStarted > this.#now())) {
					view.spend(toolUseId);
					return;
				}
				if (dispatch === undefined || !dispatch.accepted || dispatch.toolUseId !== toolUseId
					|| dispatch.sessionId !== providerId || dispatch.toolName !== event.tool_name) {
					view.spend(toolUseId);
					return;
				}
				pending.set(toolUseId, Object.freeze({
					toolName,
					promptId: typeof event.prompt_id === "string" ? event.prompt_id : undefined,
					expiresAt: this.#now() + NATIVE_MCP_CLEAR_CORRELATION_TTL_MS,
				}));
				while (pending.size > NATIVE_MCP_CLEAR_MAX_PENDING_CORRELATIONS) {
					const oldest = pending.keys().next().value as string;
					pending.delete(oldest);
					view.spend(oldest);
				}
				return;
			}
			case "PostToolUse":
			case "PostToolUseFailure": {
				const toolUseId = event.tool_use_id;
				if (isValidNativeMcpToolUseId(toolUseId)
					&& (pending.delete(toolUseId) || this.#toolName(event.tool_name) !== undefined)) {
					view.spend(toolUseId);
				}
				return;
			}
			case "UserPromptSubmit": {
				const promptId = typeof event.prompt_id === "string" ? event.prompt_id : undefined;
				for (const [toolUseId, entry] of [...pending]) {
					if (promptId === undefined || entry.promptId !== promptId) {
						pending.delete(toolUseId);
						view.spend(toolUseId);
					}
				}
				return;
			}
			case "Interrupt": {
				for (const [toolUseId, entry] of [...pending]) {
					if (event.prompt_id !== undefined && entry.promptId === event.prompt_id) {
						pending.delete(toolUseId);
						view.spend(toolUseId);
					}
				}
				return;
			}
			case "SessionStart":
			case "Stop":
			case "StopFailure": {
				const unconsumed = [...pending.keys()];
				pending.clear();
				for (const toolUseId of unconsumed) {
					view.spend(toolUseId);
				}
				return;
			}
			default:
				return;
		}
	}

	/** Record or invalidate first-scope peer-tool correlations. */
	#noteFirstScopeEvent(
		view: NativeClaudeToolCallLaneView,
		scope: NativeClaudeToolCallScopeView,
		event: NativeClaudeToolCallEvent,
		dispatch: NativeClaudeToolCallDispatch | undefined,
	): void {
		if (view.revoked || event.agent_id !== undefined) {
			return;
		}
		const providerId = view.continuity?.providerId ?? scope.conversationId;
		if (typeof event.session_id !== "string" || event.session_id !== providerId) {
			return;
		}
		switch (event.hook_event_name) {
			case "PreToolUse": {
				const toolUseId = event.tool_use_id;
				const toolName = this.#toolName(event.tool_name);
				if (toolName === undefined || !SESSION_PEER_MCP_TOOL_NAMES.has(toolName)
					|| !isValidNativeMcpToolUseId(toolUseId)) {
					return;
				}
				if (view.continuity === undefined && !this.hasRoom()) {
					return;
				}
				const pending = this.#first.get(scope) ?? new Map<string, NativeClaudeToolCallCorrelation>();
				if (this.has(toolUseId) || pending.has(toolUseId)) {
					pending.delete(toolUseId);
					this.#first.set(scope, pending);
					view.spend(toolUseId, false);
					return;
				}
				if (dispatch === undefined || !dispatch.accepted || dispatch.toolUseId !== toolUseId
					|| dispatch.sessionId !== providerId || dispatch.toolName !== event.tool_name) {
					view.spend(toolUseId, false);
					return;
				}
				pending.set(toolUseId, Object.freeze({
					toolName,
					promptId: typeof event.prompt_id === "string" ? event.prompt_id : undefined,
					expiresAt: this.#now() + NATIVE_MCP_CLEAR_CORRELATION_TTL_MS,
				}));
				while (pending.size > NATIVE_MCP_CLEAR_MAX_PENDING_CORRELATIONS) {
					const oldest = pending.keys().next().value as string;
					pending.delete(oldest);
					view.spend(oldest, false);
				}
				this.#first.set(scope, pending);
				return;
			}
			case "PostToolUse":
			case "PostToolUseFailure": {
				const toolUseId = event.tool_use_id;
				if (isValidNativeMcpToolUseId(toolUseId)
					&& (this.#first.get(scope)?.delete(toolUseId) === true
						|| this.#toolName(event.tool_name) !== undefined)) {
					view.spend(toolUseId, false);
				}
				return;
			}
			case "UserPromptSubmit": {
				const promptId = typeof event.prompt_id === "string" ? event.prompt_id : undefined;
				for (const [toolUseId, entry] of [...(this.#first.get(scope) ?? [])]) {
					if (promptId === undefined || entry.promptId !== promptId) {
						this.#first.get(scope)?.delete(toolUseId);
						view.spend(toolUseId, false);
					}
				}
				return;
			}
			case "Interrupt": {
				for (const [toolUseId, entry] of [...(this.#first.get(scope) ?? [])]) {
					if (event.prompt_id !== undefined && entry.promptId === event.prompt_id) {
						this.#first.get(scope)?.delete(toolUseId);
						view.spend(toolUseId, false);
					}
				}
				return;
			}
			case "SessionStart":
			case "Stop":
			case "StopFailure": {
				const unconsumed = [...(this.#first.get(scope)?.keys() ?? [])];
				this.#first.delete(scope);
				for (const toolUseId of unconsumed) {
					view.spend(toolUseId, false);
				}
				return;
			}
			default:
				return;
		}
	}

	/** Parse the bare MCP tool name for this owner's server. */
	#toolName(toolName: unknown): string | undefined {
		const serverName = this.#serverName();
		if (serverName === undefined || typeof toolName !== "string") return undefined;
		const prefix = `mcp__${serverName}__`;
		if (!toolName.startsWith(prefix)) return undefined;
		const bare = toolName.slice(prefix.length);
		return bare.length > 0 && bare.length <= NATIVE_MCP_MAX_TOOL_NAME_LENGTH ? bare : undefined;
	}

	/** Consume one successor correlation, spending it before checking admission. */
	consumeSuccessor(
		scope: NativeClaudeToolCallScopeView,
		view: NativeClaudeToolCallLaneView,
		call: NativeClaudeToolCallRequest,
	): boolean {
		const { name, toolUseId } = call;
		if (!isValidNativeMcpToolUseId(toolUseId)) {
			return false;
		}
		const continuity = view.continuity;
		const pending = this.#successorPending(scope);
		if (continuity !== undefined && (this.has(toolUseId) || !this.hasRoom())) {
			pending.delete(toolUseId);
			return false;
		}
		const entry = pending.get(toolUseId);
		if (entry === undefined) {
			view.spend(toolUseId);
			return false;
		}
		pending.delete(toolUseId);
		view.spend(toolUseId);
		return !view.revoked && typeof name === "string" && entry.toolName === name && this.#now() < entry.expiresAt;
	}

	/** Consume one first-scope peer correlation with the same spend-first rule. */
	consumeFirst(
		scope: NativeClaudeToolCallScopeView,
		view: NativeClaudeToolCallLaneView,
		call: NativeClaudeToolCallRequest,
	): boolean {
		const { name, toolUseId } = call;
		if (!isValidNativeMcpToolUseId(toolUseId)) {
			return false;
		}
		const continuity = view.continuity;
		if (this.has(toolUseId) || (continuity !== undefined && !this.hasRoom())) {
			this.#first.get(scope)?.delete(toolUseId);
			return false;
		}
		if (continuity === undefined && !this.hasRoom()) {
			this.#first.get(scope)?.delete(toolUseId);
			return false;
		}
		const entry = this.#first.get(scope)?.get(toolUseId);
		if (entry === undefined) {
			view.spend(toolUseId, false);
			return false;
		}
		this.#first.get(scope)?.delete(toolUseId);
		view.spend(toolUseId, false);
		return !view.revoked && typeof name === "string" && entry.toolName === name && this.#now() < entry.expiresAt;
	}
}
