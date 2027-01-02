/**
 * One native status run as a receiver of peer messages (#1020): which proved root it may be
 * addressed as, whether a human wait refuses a message right now, and how one message is
 * handed to the row's own callback transport.
 *
 * A Claude run also owns its wait evidence. Two channels report a human wait, the run's hook
 * census and the daemon's own job state, and an observed wait on EITHER refuses. They are
 * kept here unmerged, because the sidebar's row projection may overwrite one channel with
 * the other. All of it ends with the run.
 *
 * `InstanceManager` keeps the row, the run and its fences, sender minting, and the daemon
 * poll. It reports what was observed and asks for a target; the recipient answers from its
 * own state plus its host port, whose every answer is read at call time and never kept.
 *
 * A target is minted only from the lane's CURRENT proved root scope and re-proves everything
 * on each use. A busy turn is never a block: the transport delivers into it. Nothing here
 * retries, logs, or keeps a message.
 */
import { sendClaudeInboxMessage } from "./native-claude-inbox-delivery";
import type { ClaudeAttachmentForegroundState } from "./native-claude-attachment-status";
import type { NativeCodexTuiRootFactsSource } from "./native-codex-tui-root-facts";
import type { NativeClaudeInboxSender, NativeCodexCallbackSender } from "./instances";
import type { NativeMcpLaneScope } from "./native-mcp-lane";
import {
	createNativeSessionPeerTarget,
	readNativePeerModel,
	type NativeSessionPeerHumanInput,
	type NativeSessionPeerSender,
} from "./native-session-peer";
import type { SessionPeerTarget } from "./session-peer";
import { claudeInboxSessionPeerResult, codexCallbackSessionPeerResult } from "./session-peer-handoff";

/** What a recipient reads of its run's MCP lane. */
export interface NativePeerLane {
	readonly revoked: boolean;
	readonly codexContinuity: boolean;
	/** The provider conversation that speaks for the scope's owner, on a lane that follows one. */
	readonly claude?: { readonly providerId?: string };
	currentScope(): NativeMcpLaneScope | undefined;
}

/** What the row's manager answers and does for either recipient. */
export interface NativePeerRecipientHost {
	/** The exact row and run are current, the child is live, and no stop or shutdown began. */
	runCurrent(): boolean;
	lane(): NativePeerLane | undefined;
	/** The live transport confirmed this handoff. Evidence only. */
	delivered(sessionId: string, text: string, current: () => boolean): void;
}

export interface ClaudePeerRecipientHost extends NativePeerRecipientHost {
	/** The inbox sender bound now, naming the exact provider session it was proved for. */
	boundSender(): NativeClaudeInboxSender | undefined;
	/** The same binding resolved for its logical owner, under the continuity owner's live fences. */
	managedSender(conversationId: string): NativeClaudeInboxSender | undefined;
	model(providerId: string): string | undefined;
}

/** The part of a Codex sender one peer delivery uses. */
export type CodexPeerSender = Pick<NativeCodexCallbackSender, "conversationId" | "isCurrent" | "deliver">;

export interface CodexPeerRecipientHost extends NativePeerRecipientHost {
	/** The row positively reports a pending human decision. */
	pendingInput(): boolean;
	/** The owned relay's published root facts. */
	rootFacts(): Pick<NativeCodexTuiRootFactsSource, "current" | "peerModel"> | undefined;
	callbackSender(): CodexPeerSender | undefined;
	/** A sender private to peer delivery, for a proved root that has had no human turn yet. */
	startupSender(scope: NativeMcpLaneScope, current: () => boolean): CodexPeerSender | undefined;
	/** The host holds delivery or candidate evidence for exactly this scope. It authorizes no send. */
	discoveryProved(scope: NativeMcpLaneScope): boolean;
}

interface PeerRoot {
	readonly lane: NativePeerLane;
	readonly scope: NativeMcpLaneScope;
	/** The run fences hold and the lane still serves this exact scope object. */
	readonly current: () => boolean;
}

function currentRoot(host: NativePeerRecipientHost): PeerRoot | undefined {
	const lane = host.lane();
	if (lane === undefined || !host.runCurrent()) return undefined;
	const scope = lane.currentScope();
	if (scope === undefined) return undefined;
	return {
		lane, scope,
		current: () => host.runCurrent() && lane.revoked !== true && lane.currentScope() === scope,
	};
}

/** The daemon's answer about one exact conversation scope and provider root. It governs no other. */
interface DaemonWait {
	readonly scope: NativeMcpLaneScope;
	readonly providerId: string;
	readonly pendingInput: boolean | null;
}

export class ClaudePeerRecipient {
	readonly backend = "claude";
	readonly #host: ClaudePeerRecipientHost;
	/** The raw hook census; `null` while it is not observed. */
	#hookInput: boolean | null = null;
	#daemonWait?: DaemonWait;

	constructor(host: ClaudePeerRecipientHost) { this.#host = host; }

	/** The run's observer reported its hook census. */
	hookObserved(pendingInput: boolean | null): void { this.#hookInput = pendingInput; }

	/** The census is no longer observed: unknown, never a stale clear. */
	hookLost(): void { this.#hookInput = null; }

	/**
	 * One daemon poll answered for this scope and provider root; `undefined` means it was
	 * unavailable. An observed wait sticks across unavailable polls: only the daemon's own
	 * idle or busy answer clears it, or a move to another scope or root.
	 */
	daemonObserved(
		scope: NativeMcpLaneScope, providerId: string, state: ClaudeAttachmentForegroundState | undefined,
	): void {
		const waited = this.#daemonInput(scope, providerId) === true;
		const pendingInput = state === "waiting" ? true
			: state === "idle" || state === "busy" ? false
			: waited ? true : null;
		this.#daemonWait = { scope, providerId, pendingInput };
	}

	/**
	 * Claude Code queues an inbox frame safely behind an open human decision (2.1.345,
	 * `permissions.ask` with a PermissionRequest hook), so a row without a daemon observation
	 * is not disabled: its census governs. With neither channel known, the wait is unknown.
	 */
	#humanInput(scope: NativeMcpLaneScope, providerId: string): NativeSessionPeerHumanInput {
		const daemon = this.#daemonInput(scope, providerId);
		if (this.#hookInput === true || daemon === true) return "pending";
		if (this.#hookInput === false || daemon === false) return "none";
		return "unknown";
	}

	#daemonInput(scope: NativeMcpLaneScope, providerId: string): boolean | null {
		const wait = this.#daemonWait;
		return wait?.scope === scope && wait.providerId === providerId ? wait.pendingInput : null;
	}

	/** The current root as a peer target, or `undefined` while it or its sender is unproved. */
	target(): SessionPeerTarget | undefined {
		const host = this.#host;
		const root = currentRoot(host);
		if (root === undefined) return undefined;
		const { lane, scope } = root;
		const { conversationId, peerTranscript: transcript } = scope;
		if (transcript === null) return undefined;
		// The target's identity is the PROVIDER root, not the managed owner's logical id: a
		// verified continuation fork keeps the logical id while the provider id moves, and a
		// peer target must never follow that move onto the fork's sender.
		const provider = (): string => lane.claude?.providerId ?? conversationId;
		const providerId = provider();
		if (host.boundSender()?.conversationId !== providerId) return undefined;
		const minted = host.managedSender(conversationId);
		if (minted === undefined) return undefined;
		const current = (): boolean => root.current() && scope.peerTranscript === transcript
			&& provider() === providerId
			&& host.boundSender()?.conversationId === providerId
			&& host.managedSender(conversationId) === minted;
		const humanInput = (): NativeSessionPeerHumanInput => this.#humanInput(scope, providerId);
		const readSender = (): NativeSessionPeerSender | undefined => {
			// Only the EXACT sender this target was minted against: a replaced binding is a
			// new sender object and answers none.
			if (host.managedSender(conversationId) !== minted) return undefined;
			const sender: NativeSessionPeerSender = {
				conversationId: providerId,
				isCurrent: () => minted.isCurrent(),
				deliver: async ({ text, signal }) => {
					// Read synchronously beside the transport call, and again through
					// `preWriteGuard` immediately before its write: a wait that opened after
					// either check refuses with nothing written. The target's own fence rides
					// along, because the inbox capability checks neither the lane nor its scope.
					if (humanInput() !== "none") return "refused";
					return claudeInboxSessionPeerResult(await sendClaudeInboxMessage(minted.capability, text, {
						signal, preWriteGuard: () => current() && humanInput() === "none",
					}));
				},
			};
			return Object.freeze(sender);
		};
		return createNativeSessionPeerTarget({
			conversationId: providerId, harness: "claude", readSender, current, humanInput,
			onDelivered: (id, text, owns) => host.delivered(id, text, owns), transcriptKey: transcript?.key, readModel: () => host.model(providerId),
		});
	}
}

export class CodexPeerRecipient {
	readonly backend = "codex";
	readonly #host: CodexPeerRecipientHost;

	constructor(host: CodexPeerRecipientHost) { this.#host = host; }

	/** The row's own pending decision, then the relay's async question queue (#1015) for this exact root. */
	#humanInput(conversationId: string): NativeSessionPeerHumanInput {
		if (this.#host.pendingInput()) return "pending";
		const facts = this.#host.rootFacts();
		if (facts === undefined || typeof facts.current !== "function") return "unknown";
		try {
			const snapshot = facts.current();
			if (snapshot.phase === "bound" ? snapshot.rootThreadId !== conversationId
				: snapshot.phase !== "candidate" || snapshot.candidateThreadId !== conversationId) return "unknown";
			return snapshot.asyncInput === "none" ? "none"
				: snapshot.asyncInput === "pending" ? "pending" : "unknown";
		} catch {
			return "unknown";
		}
	}

	#model(conversationId: string): string | undefined {
		const facts = this.#host.rootFacts();
		const snapshot = facts?.current();
		if (!snapshot?.connectionId) return undefined;
		const selected = snapshot.phase === "bound" ? snapshot.rootThreadId
			: snapshot.phase === "candidate" ? snapshot.candidateThreadId : undefined;
		return selected === conversationId ? facts?.peerModel?.(snapshot.connectionId, conversationId) : undefined;
	}

	/**
	 * The current root as a peer target. Without a sender, a continuity lane's proved root is
	 * still listed for discovery, and that listing is never promoted into a delivery target.
	 */
	target(): SessionPeerTarget | undefined {
		const host = this.#host;
		const root = currentRoot(host);
		if (root === undefined) return undefined;
		const { lane, scope, current } = root;
		const { conversationId } = scope;
		const humanInput = (): NativeSessionPeerHumanInput => this.#humanInput(conversationId);
		const readModel = (): string | undefined => this.#model(conversationId);
		const readSender = (): NativeSessionPeerSender | undefined => {
			// The callback sender's own currentness fences the ready backend, the bound root,
			// and #911's open server operator input; the guard below adds the relay's queue.
			const owned = host.callbackSender() ?? host.startupSender(scope, current);
			if (owned === undefined || owned.conversationId !== conversationId) return undefined;
			const sender: NativeSessionPeerSender = {
				conversationId,
				isCurrent: () => owned.isCurrent(),
				// The envelope's own id is the stable submission id, so the sender's no-retry
				// guard refuses a second attempt. The human guard travels as its per-delivery
				// fence and is re-read at the final write edge, not only here.
				deliver: async ({ messageId, text, signal }) => codexCallbackSessionPeerResult(await owned.deliver({
					clientUserMessageId: messageId, text, signal, extraCurrent: () => humanInput() === "none",
				})),
			};
			return Object.freeze(sender);
		};
		const target = createNativeSessionPeerTarget({
			conversationId, harness: "codex", readSender, current, humanInput, readModel,
			onDelivered: (id, text, owns) => host.delivered(id, text, owns),
		});
		if (target !== undefined) return target;

		// The workspace-validated TUI selection can precede the first turn, and it survives
		// temporary callback restrictions.
		const visible = (): boolean => lane.codexContinuity && current() && host.discoveryProved(scope);
		if (!visible()) return undefined;
		return Object.freeze({
			conversationId, harness: "codex" as const, discoveryOnly: true as const,
			get model() { return readNativePeerModel(visible, readModel); },
			current: visible, available: false, deliver: async () => "unavailable" as const,
		});
	}
}

/** One run's recipient. Only Claude's takes wait evidence. */
export type NativePeerRecipient = ClaudePeerRecipient | CodexPeerRecipient;
