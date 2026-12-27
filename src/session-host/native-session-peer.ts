/**
 * #1020: the native receiving adapter for SessionPeers / SessionSend.
 *
 * This module builds the one {@linkcode SessionPeerTarget} a top-level hosted
 * native (Claude or Codex) row exposes to the host's peer coordinator. It is
 * an ADAPTER over the row's existing host-owned callback transports — the
 * Claude inbox sender and the owned Codex callback sender — read FRESH at mint
 * and again at every delivery, independently of any previous managed tool call
 * or lane state. It adds no transport of its own: no PTY write, no socket, no
 * retry, and no new provider surface.
 *
 * ## Delivery contract (fail closed)
 *
 * - The message body crosses this module only as the exact
 *   {@linkcode formatSessionPeerMessage} framing handed to the row's own
 *   sender; nothing is logged, returned, or retained.
 * - Before any handoff the target re-proves: its manager fence (row, run,
 *   lane scope identity, stop, shutdown), the sender's own currentness and
 *   conversation identity (a missing or replaced sender is never used), and
 *   the optional human-input guard. A pending human question (including the
 *   Codex async question queue), a pending approval the fence cannot clear, or
 *   an unknown guard result refuses the delivery with nothing written. A busy
 *   turn is never a block: busy tools are preserved and the message is
 *   delivered into the busy turn by the transport itself.
 * - The result is the transport's honest verdict under the shared #1192
 *   handoff rule (./session-peer-handoff): `refused` only when nothing was
 *   written, `unknown` when the effect cannot be established, `unavailable`
 *   when the row's sender or fence fell before or during the attempt,
 *   `claude_inbox_delivered` for a complete Claude inbox write, and `accepted`
 *   only when the provider itself accepted the input (a Codex steer, started
 *   turn, or confirmed queued row).
 *
 * ## Root-only
 *
 * A target is built only from a lane's CURRENT proved root scope, so its
 * `conversationId` is the stable native provider root id (unchanged across
 * verified resumes, distinct after a proved clear or fork — a successor scope
 * is a different conversation and a different target). Subagents and workers
 * are permanently excluded: they are never a row's root scope, and on Claude
 * the SessionPeers/SessionSend MCP calls that reach a peer are separately
 * fenced by a consumed root `PreToolUse` correlation in `InstanceManager`.
 * The target itself never travels to a tool; tools receive only the scoped
 * {@linkcode SessionPeerClient} the host supplies.
 */
import { nativePeerModel } from "./native-peer-model";
import {
	formatSessionPeerMessage,
	isSessionPeerEnvelope,
	isSessionPeerResult,
	type SessionPeerClient,
	type SessionPeerEnvelope,
	type SessionPeerListing,
	type SessionPeerResult,
	type SessionPeerTarget,
} from "./session-peer";

/**
 * The canonical MCP tool names of the two peer tools a native lane may expose
 * (#1020). They are the names the lane's trusted delegate defines and the
 * names an authenticated root `PreToolUse` must name for a peer call to be
 * admitted on a Claude lane. Any other spelling is not this tool.
 */
export const SESSION_PEERS_TOOL_NAME = "SessionPeers";
export const SESSION_SEND_TOOL_NAME = "SessionSend";

/** The exact set of MCP tool names whose Claude calls need a root `PreToolUse` proof. */
export const SESSION_PEER_MCP_TOOL_NAMES: ReadonlySet<string> = Object.freeze(
	new Set([SESSION_PEERS_TOOL_NAME, SESSION_SEND_TOOL_NAME]),
);

/**
 * #1020: the client a native lane capability carries when the host supplies a
 * messaging factory but THIS request carries no root proof — a `tools/list`
 * discovery or a call that failed its fence. Its presence keeps the two peer
 * tools visible in discovery (the delegate lists them from the capability's
 * messaging slot), while every request it receives is refused with nothing
 * executed: it holds no transport, no row, and no authority at all.
 */
export const METADATA_ONLY_SESSION_PEER_CLIENT: SessionPeerClient = Object.freeze({
	peers: async (): Promise<SessionPeerListing> => Object.freeze({ outcome: "unavailable" as const, peers: [] }),
	send: async (): Promise<SessionPeerResult> => "refused" as const,
});

/**
 * Closed per-delivery human-input guard result. Only literal `none` permits a
 * handoff: `pending` is a positively observed human wait (a question or
 * approval), and `unknown` — including a throwing or absent guard — is never
 * treated as clear.
 */
export type NativeSessionPeerHumanInput = "none" | "pending" | "unknown";

/**
 * One FRESH read of the row's host-owned callback sender, shaped so this
 * module never imports the transport. `conversationId` is the sender's own
 * proved provider conversation; `deliver` makes at most one attempt, never
 * retries, and reports the transport's closed verdict.
 */
export interface NativeSessionPeerSender {
	readonly conversationId: string;
	readonly isCurrent: () => boolean;
	deliver(input: {
		readonly messageId: string;
		readonly text: string;
		readonly signal: AbortSignal;
	}): Promise<SessionPeerResult>;
}

export interface NativeSessionPeerTargetOptions {
	/** The lane's current proved root conversation (the target's identity). */
	readonly conversationId: string;
	readonly harness: "claude" | "codex";
	readonly transcriptKey?: string;
	readonly readModel?: () => string | undefined;
	/** Recipient evidence only, after the live transport confirms the handoff. */
	readonly onDelivered?: (sessionId: string, text: string, current: () => boolean) => void;
	/** Fresh read of the row's current sender; `undefined` means none right now. */
	readonly readSender: () => NativeSessionPeerSender | undefined;
	/**
	 * Manager fence: row, run, lane-scope identity, stop, and shutdown facts,
	 * independent of the sender. Re-proved at mint, at every `current()`, and
	 * immediately before every handoff.
	 */
	readonly current: () => boolean;
	/**
	 * OPTIONAL per-delivery human-input guard (questions, approvals, and — for
	 * Codex — the relay's async question queue). Absent or throwing is unknown,
	 * which refuses: absence never grants a handoff.
	 */
	readonly humanInput?: () => NativeSessionPeerHumanInput;
}

function safeCurrent(fn: () => boolean): boolean {
	try {
		return fn() === true;
	} catch {
		return false;
	}
}

/** Discovery can lose a label without losing the peer or changing its authority. */
export function readNativePeerModel(current: () => boolean, read?: () => string | undefined): string | null {
	try {
		return read && current() ? nativePeerModel(read()) ?? null : null;
	} catch {
		return null;
	}
}

function safeHumanInput(fn: (() => NativeSessionPeerHumanInput) | undefined): NativeSessionPeerHumanInput {
	if (fn === undefined) return "unknown";
	try {
		const value = fn();
		return value === "none" || value === "pending" ? value : "unknown";
	} catch {
		return "unknown";
	}
}

function freshSender(options: NativeSessionPeerTargetOptions): NativeSessionPeerSender | undefined {
	let sender: NativeSessionPeerSender | undefined;
	try {
		sender = options.readSender();
	} catch {
		return undefined;
	}
	if (sender === undefined || typeof sender !== "object"
		|| typeof sender.deliver !== "function"
		|| sender.conversationId !== options.conversationId
		|| !safeCurrent(sender.isCurrent)) {
		return undefined;
	}
	return sender;
}

/**
 * Mint one native peer target, or `undefined` when the row has no eligible
 * fresh root right now (no fence, no proved scope, or no current sender). The
 * returned target is frozen and stateless: every read re-proves everything,
 * so a target captured earlier never outlives its row, scope, or sender.
 */
export function createNativeSessionPeerTarget(
	options: NativeSessionPeerTargetOptions,
): SessionPeerTarget | undefined {
	if (options === null || typeof options !== "object"
		|| typeof options.conversationId !== "string" || options.conversationId === ""
		|| (options.harness !== "claude" && options.harness !== "codex")
		|| typeof options.readSender !== "function" || typeof options.current !== "function") {
		return undefined;
	}
	if (!safeCurrent(options.current)) return undefined;
	// Identity requires a current sender even while a human wait blocks delivery.
	const minted = freshSender(options);
	if (minted === undefined) return undefined;
	const current = (): boolean => safeCurrent(options.current) && freshSender(options) !== undefined;
	const deliver = async (envelope: SessionPeerEnvelope, signal: AbortSignal): Promise<SessionPeerResult> => {
		if (!isSessionPeerEnvelope(envelope)) return "refused";
		if (!(signal instanceof AbortSignal) || signal.aborted) return "unavailable";
		if (!safeCurrent(options.current)) return "unavailable";
		// Human waits and identity are re-proved immediately before the handoff;
		// a busy turn is not a wait and is preserved by the transport itself.
		if (safeHumanInput(options.humanInput) !== "none") return "refused";
		const sender = freshSender(options);
		if (sender === undefined) return "unavailable";
		let text: string;
		try {
			text = formatSessionPeerMessage(envelope);
		} catch {
			return "refused";
		}
		let result: unknown;
		try {
			result = await sender.deliver({ messageId: envelope.messageId, text, signal });
		} catch {
			// The transport threw: whether anything reached the provider is not
			// provable, and this module never retries.
			return "unknown";
		}
		if ((result === "accepted" || result === "claude_inbox_delivered") && options.onDelivered && safeCurrent(options.current)) {
			try {
				options.onDelivered(options.conversationId, text, () => safeCurrent(options.current));
			} catch {
				// Evidence cannot change the transport outcome or cause another send.
			}
		}
		return isSessionPeerResult(result) ? result : "unknown";
	};
	return Object.freeze({
		conversationId: options.conversationId,
		harness: options.harness,
		...(options.transcriptKey === undefined ? {} : { transcriptKey: options.transcriptKey }),
		get model() { return readNativePeerModel(current, options.readModel); },
		// Keep blocked sessions discoverable, but withhold the message body at
		// the source. Delivery checks again in case a wait began in transit.
		get available(): boolean {
			return current() && safeHumanInput(options.humanInput) === "none";
		},
		current,
		deliver,
	});
}
