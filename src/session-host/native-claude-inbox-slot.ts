/**
 * One Claude run's native inbox slot (#682): the version its own launch verified, which
 * root start an announcement may back, the one binding attempt or bound sender, why the
 * last binding ended, and the slot's one revocation.
 *
 * A sender exists only after ALL of: a `verified` receipt with a supported version; a root
 * `SessionStart` whose identity the row accepted during that same dispatch; the
 * announcement of that same session in the row's canonical workspace; and the platform's
 * own endpoint proof. Revocation is terminal: no pending start, no binding, no rebinding.
 *
 * All of that state is private. `InstanceManager` keeps the row, the run and its fences,
 * the conversation identity, attach replay, managed aliases, and the order in which a run
 * retires. It reports what happened and asks the questions below; the slot answers from its
 * own state plus {@link ClaudeInboxHost}, whose every answer is read at call time and never
 * kept. The MCP lane is a separate owner: its revocation never revokes this slot by itself.
 *
 * The slot never stores the hook token. It stays inside the broker's opaque candidate until
 * the sender module's opaque capability takes it, or the attach route's publication does.
 * Nothing here sends, listens, or logs.
 */
import { randomBytes } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { NativeCallbackSenderLoss, NativeClaudeInboxSender } from "./instances";
import type { NativeClaudeContinuity } from "./native-claude-continuity";
import { readClaudeInboxAnnouncement, type ClaudeInboxAnnouncementCandidate } from "./native-claude-inbox-announcement";
import {
	CLAUDE_INBOX_SUPPORTED_PLATFORMS,
	claudeInboxEndpointRule,
	createClaudeDarwinInboxSendCapability,
	createClaudeInboxSendCapability,
	createClaudeWindowsBorrowedInboxSendCapability,
	isClaudeInboxSupportedCliVersion,
	proveClaudeInboxDarwinEndpoint,
	type ClaudeInboxEndpointIdentity,
	type ClaudeInboxSendCapability,
} from "./native-claude-inbox-delivery";
import type { NativeHookEvent } from "./native-hook-protocol";
import {
	readWindowsClaudeDaemonInboxAnnouncement,
	type WindowsClaudeDaemonInboxAnnouncementCandidate,
} from "./native-windows-claude-daemon-inbox-announcement";
import { createWindowsClaudeDaemonInboxPipeSend } from "./native-windows-claude-daemon-inbox-pipe-send";

/** How often a pending macOS proof looks again while a fork stays undecided. */
const FORK_PAUSE_MS = 25;

/** One POSIX bind attempt's lifecycle; carries no token, path, or row data. */
export type ClaudeInboxBindEvent = "started" | "bound" | "dropped";

/** What the slot may ask of its row and run, and what it reports back. Every answer is read at call time. */
export interface ClaudeInboxHost {
	/** Every fence of the slot's exact run holds: row, run, slot, live child, generation, admission, and workspace. */
	runCurrent(): boolean;
	/** The row's observation generation now. */
	observerGeneration(): number;
	/** The row's accepted conversation now. */
	identity(): { readonly conversationId?: string; readonly live: boolean };
	/** The run's continuity owner, if its MCP lane has one. */
	continuity(): Pick<NativeClaudeContinuity, "undecided" | "addresses" | "holdInbox" | "publishRoute"> | undefined;
	/** The row runs on a managed Windows attach route. */
	windowsManaged(): boolean;
	/** The row's published facts changed. */
	changed(): void;
}

export interface NativeClaudeInboxSlotOptions {
	/** The row's canonical workspace when the slot is armed; a root start must name exactly it. */
	readonly workspace: string;
	readonly host: ClaudeInboxHost;
	/** Must not throw. */
	readonly onBind?: (event: ClaudeInboxBindEvent) => void;
	/** Test seam of the Linux rule's endpoint capture; production uses the filesystem. */
	readonly captureEndpoint?: (socketPath: string) => Promise<ClaudeInboxEndpointIdentity | undefined>;
}

/**
 * One root `SessionStart` on its way through the observer. Its object identity names that
 * dispatch; what was read from the event and the verdict on it stay inside the slot.
 */
export interface ClaudeInboxStart {
	readonly sessionId: string;
}

interface RootStart {
	readonly sessionId: string;
	readonly cwd: string;
	readonly generation: number;
	/**
	 * The conversation the row accepted DURING this dispatch. That positive emission is the
	 * only verdict the observer gives: a silent return (for example a deduplicated repeat)
	 * is never acceptance, and an identity from an earlier event never stands in for it.
	 */
	acceptedId?: string;
}

/** The current binding. Its object identity is its token: once replaced or detached it is never current again. */
interface Binding {
	readonly sessionId: string;
	/** Fresh opaque correlation id for this binding; never the row id. */
	readonly launchId: string;
	/** Present once the endpoint was proved and the capability minted. */
	sender?: NativeClaudeInboxSender;
	/** #1174: a macOS proof's own lifetime, aborted when the binding is dropped. */
	cancel?: AbortController;
}

/** #822: the closed set of reasons a binding ends (diagnostic labels only). */
type DropReason =
	| "session-end"
	| "root-start-unpaired"
	| "conversation-lost"
	| "conversation-changed"
	| "replaced"
	| "endpoint-unavailable"
	| "sender-create-failed"
	| "revoked";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The exact observed CLI version from one launch descriptor's `verified` inbox
 * compatibility receipt, or `undefined` for anything else (absent, declined, malformed, or
 * a version below the sender's stable floor).
 */
function readVerifiedVersion(descriptor: unknown): string | undefined {
	if (!isPlainRecord(descriptor)) return undefined;
	const outcome = descriptor.claudeInboxCompatibility;
	if (!isPlainRecord(outcome) || outcome.compatibility !== "verified") return undefined;
	const version = outcome.version;
	return typeof version === "string" && isClaudeInboxSupportedCliVersion(version) ? version : undefined;
}

/**
 * Capture the identity of one announced Linux endpoint, or `undefined`. The path must
 * already be canonical (its realpath is itself), name a Unix socket owned by the current
 * user on a supported platform, and keep the same device/inode across the canonicality
 * check. The sender re-proves this identity and its protected namespace before every send;
 * this capture only pins which endpoint that is. It never connects and never throws.
 */
async function captureLinuxEndpoint(socketPath: string): Promise<ClaudeInboxEndpointIdentity | undefined> {
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	if (uid === undefined || !CLAUDE_INBOX_SUPPORTED_PLATFORMS.includes(process.platform)) {
		return undefined;
	}
	try {
		const before = await lstat(socketPath, { bigint: true });
		if (!before.isSocket() || before.uid !== BigInt(uid)) {
			return undefined;
		}
		if (await realpath(socketPath) !== socketPath) {
			return undefined;
		}
		const after = await lstat(socketPath, { bigint: true });
		if (!after.isSocket() || after.uid !== before.uid || after.dev !== before.dev || after.ino !== before.ino) {
			return undefined;
		}
		return { dev: after.dev, ino: after.ino, uid };
	} catch {
		return undefined;
	}
}

export class NativeClaudeInboxSlot {
	readonly #workspace: string;
	readonly #host: ClaudeInboxHost;
	readonly #onBind: (event: ClaudeInboxBindEvent) => void;
	readonly #captureEndpoint: (socketPath: string) => Promise<ClaudeInboxEndpointIdentity | undefined>;
	readonly #starts = new WeakMap<ClaudeInboxStart, RootStart>();
	#version?: string;
	/** The root start being dispatched to the observer now. */
	#dispatch?: RootStart;
	/** The accepted root start the next announcement may use. Every other delivery clears it. */
	#pending?: RootStart;
	#binding?: Binding;
	/** #822: labels a loss that already happened; nothing reads it as a fence. */
	#lastDrop?: { readonly reason: DropReason; readonly at: number };
	#revoked = false;

	constructor(options: NativeClaudeInboxSlotOptions) {
		this.#workspace = options.workspace;
		this.#host = options.host;
		this.#onBind = options.onBind ?? (() => undefined);
		this.#captureEndpoint = options.captureEndpoint ?? captureLinuxEndpoint;
	}

	/* ----------------------------- what the slot is now ----------------------------- */

	get revoked(): boolean { return this.#revoked; }

	/**
	 * The CLI version this launch's own receipt verified. It survives revocation: it is a
	 * fact about the child, and the MCP lane's clear recovery still needs it after an
	 * unmanaged Windows launch withdrew its inbox.
	 */
	get verifiedVersion(): string | undefined { return this.#version; }

	/** A binding attempt is still proving its endpoint. */
	get bindingPending(): boolean { return this.#binding !== undefined && this.#binding.sender === undefined; }

	/** The bound sender, only while every fence of its binding holds. One object for the life of one binding. */
	sender(): NativeClaudeInboxSender | undefined {
		const binding = this.#binding;
		return binding?.sender !== undefined && this.#bindingCurrent(binding) ? binding.sender : undefined;
	}

	/** #822: names the first fact, in a fixed order, that leaves the slot without a sender. Never a fence. */
	loss(): NativeCallbackSenderLoss | undefined {
		if (this.#revoked) return { reason: "inbox-revoked" };
		if (this.#version === undefined) return { reason: "version-unverified" };
		if (!this.#host.runCurrent()) return { reason: "run-not-current" };
		const binding = this.#binding;
		if (binding === undefined) {
			const drop = this.#lastDrop;
			return drop === undefined ? { reason: "unbound" } : { reason: `dropped-${drop.reason}`, lostAt: drop.at };
		}
		if (binding.sender === undefined) return { reason: "binding-pending" };
		const identity = this.#host.identity();
		if (!identity.live) return { reason: "conversation-not-live" };
		if (identity.conversationId !== binding.sessionId) return { reason: "conversation-changed" };
		return undefined;
	}

	/* ----------------------------- launch and retirement ----------------------------- */

	/**
	 * Record what this launch's provider answered, before any child exists. Only a `verified`
	 * receipt with a supported version keeps the slot, and only when the run also `kept` the
	 * lane the receipt needs; anything else revokes it.
	 */
	applyReceipt(descriptor: unknown, kept: boolean): void {
		if (this.#revoked) return;
		const version = readVerifiedVersion(descriptor);
		if (version === undefined || !kept) {
			this.revoke();
			return;
		}
		this.#version = version;
	}

	/** Revoke the slot, once and terminally. */
	revoke(): void {
		if (this.#revoked) return;
		this.#revoked = true;
		this.#pending = undefined;
		this.#dispatch = undefined;
		this.#drop("revoked");
	}

	/* ----------------------------- hooks and identity ----------------------------- */

	/** Another delivery arrived: what it carries never backs an announcement of an earlier start. */
	clearPendingStart(): void { this.#pending = undefined; }

	/**
	 * One authenticated hook, before the observer sees it. A root `SessionEnd` ends the
	 * binding of ITS OWN session only: a late end of an earlier conversation never touches a
	 * successor's binding, even while its endpoint is being proved. A root `SessionStart`'s
	 * facts are read here, before the observer can touch the event object.
	 *
	 * With a continuity owner, an end that keeps the scope (`scopeEnded` is false) keeps the
	 * bound sender too. #1174: it still retires a pending macOS proof, so a later start can
	 * never complete it with the ended session's announcement.
	 */
	beginHook(event: NativeHookEvent, scopeEnded: boolean): ClaudeInboxStart | undefined {
		if (event.backend !== "claude" || event.agent_id !== undefined) return undefined;
		if (event.hook_event_name === "SessionEnd") {
			const binding = this.#binding;
			if (binding !== undefined && event.session_id === binding.sessionId
				&& (scopeEnded || this.#host.continuity() === undefined
					|| (binding.cancel !== undefined && binding.sender === undefined))) {
				this.#drop("session-end");
			}
			return undefined;
		}
		const { session_id: sessionId, cwd } = event;
		if (this.#revoked || event.hook_event_name !== "SessionStart"
			|| typeof sessionId !== "string" || typeof cwd !== "string") {
			return undefined;
		}
		const start: ClaudeInboxStart = Object.freeze({ sessionId });
		const facts: RootStart = { sessionId, cwd, generation: this.#host.observerGeneration() };
		this.#starts.set(start, facts);
		this.#dispatch = facts;
		return start;
	}

	/** The observer returned or threw: no later identity can be this start's verdict. */
	endHook(start: ClaudeInboxStart): void {
		if (this.#dispatch !== undefined && this.#dispatch === this.#starts.get(start)) this.#dispatch = undefined;
	}

	/** The row accepted `conversationId`: any other binding ends, and a start in dispatch has its verdict. */
	identityAccepted(conversationId: string): void {
		if (this.#binding !== undefined && this.#binding.sessionId !== conversationId) this.#drop("conversation-changed");
		if (this.#dispatch !== undefined) this.#dispatch.acceptedId = conversationId;
	}

	/** The row lost its live conversation. A continuity owner decides what such a gap ends; without one the binding does. */
	identityLost(): void {
		if (this.#host.continuity() === undefined) this.#drop("conversation-lost");
	}

	/** Whether the row accepted exactly this start's conversation during its own dispatch. */
	startAccepted(start: ClaudeInboxStart): boolean {
		return !this.#revoked && this.#starts.get(start)?.acceptedId === start.sessionId;
	}

	/**
	 * Let an accepted start back the announcement the broker hands over next, once. Without a
	 * continuity owner the previous binding ends here, announced or not. An unaccepted start
	 * changes nothing: an existing binding stays exactly as it was.
	 */
	commitStart(start: ClaudeInboxStart): void {
		if (!this.startAccepted(start)) return;
		this.#pending = this.#starts.get(start);
		this.#starts.delete(start);
		if (this.#host.continuity() === undefined) this.#drop("root-start-unpaired");
	}

	/* ----------------------------- announcements ----------------------------- */

	/**
	 * The broker's authenticated announcement, delivered synchronously right after the root
	 * start that carried it. It always consumes the pending start. It must name that session,
	 * the start's `cwd` must be the row's canonical workspace, and the row must already hold
	 * that session as its live accepted conversation. Anything else is ignored silently, but
	 * the announcement of an undecided fork is held for its proved continuation.
	 */
	announce(candidate: ClaudeInboxAnnouncementCandidate): void {
		const pending = this.#pending;
		this.#pending = undefined;
		const announced = readClaudeInboxAnnouncement(candidate);
		if (announced === undefined || !this.#current()) return;
		if (pending === undefined) {
			// This is the candidate from the held root start, not a binding. Only the
			// original transcript's exact continuation can bring it back here.
			this.#host.continuity()?.holdInbox(announced.sessionId, { kind: "inbox", candidate });
			return;
		}
		if (announced.sessionId !== pending.sessionId || !this.#startHolds(pending)) return;
		this.#host.continuity()?.publishRoute(announced);
		const binding = this.#replaceBinding(announced.sessionId);
		this.#onBind("started");
		void (claudeInboxEndpointRule() === "darwin"
			? this.#bindDarwin(binding, candidate)
			: this.#bindLinux(binding, candidate));
	}

	/**
	 * The Windows daemon's form, delivered after the same authenticated root hook. A start it
	 * does not match stays pending. The candidate itself is the proof, so the sender is minted
	 * at once; `persist` then stores a fresh announcement in the attach route, while one
	 * replayed from that route is never republished.
	 */
	announceWindows(candidate: WindowsClaudeDaemonInboxAnnouncementCandidate, persist: boolean): void {
		if (!this.#host.windowsManaged()) return;
		const announced = readWindowsClaudeDaemonInboxAnnouncement(candidate);
		const version = this.#version;
		if (announced === undefined || version === undefined || !this.#current()) return;
		const pending = this.#pending;
		if (pending?.sessionId !== announced.sessionId) {
			this.#host.continuity()?.holdInbox(announced.sessionId, { kind: "windows-inbox", candidate });
			return;
		}
		if (!this.#startHolds(pending)) return;
		this.#pending = undefined;
		const binding = this.#replaceBinding(announced.sessionId);
		const isCurrent = (): boolean => this.#liveConversation(binding.sessionId) && this.#bindingCurrent(binding);
		const send = createWindowsClaudeDaemonInboxPipeSend({ candidate, sessionId: binding.sessionId, isCurrent });
		const created = send.ok ? createClaudeWindowsBorrowedInboxSendCapability({
			launchId: binding.launchId, sessionId: binding.sessionId, claudeVersion: version, isCurrent, send: send.send,
		}) : undefined;
		if (!created?.ok) {
			this.#drop("sender-create-failed");
			return;
		}
		this.#bound(binding, created.capability, isCurrent);
		if (persist) this.#host.continuity()?.publishRoute(undefined, announced);
		this.#host.changed();
	}

	/* ----------------------------- fences ----------------------------- */

	/** The slot may hold a binding: not revoked, verified, and every run fence holds. */
	#current(): boolean {
		return !this.#revoked && this.#version !== undefined && this.#host.runCurrent();
	}

	/** The accepted start is still of this observation generation, in the row's workspace, and live. */
	#startHolds(start: RootStart): boolean {
		return start.generation === this.#host.observerGeneration() && start.cwd === this.#workspace
			&& this.#liveConversation(start.sessionId);
	}

	#liveConversation(sessionId: string): boolean {
		const identity = this.#host.identity();
		return identity.live && identity.conversationId === sessionId;
	}

	/** This exact binding may send: it is owned, and no fork is undecided. */
	#bindingCurrent(binding: Binding): boolean {
		return this.#host.continuity()?.undecided !== true && this.#bindingOwned(binding);
	}

	/**
	 * Every fence of {@link #bindingCurrent} except an undecided fork. #1174: it only lets a
	 * pending macOS proof outwait that fork; it never proves, mints, or sends.
	 */
	#bindingOwned(binding: Binding): boolean {
		if (this.#binding !== binding || !this.#current()) return false;
		const continuity = this.#host.continuity();
		return continuity === undefined ? this.#liveConversation(binding.sessionId) : continuity.addresses(binding.sessionId);
	}

	/* ----------------------------- binding ----------------------------- */

	#replaceBinding(sessionId: string): Binding {
		this.#drop("replaced");
		const binding: Binding = { sessionId, launchId: `claude-inbox-${randomBytes(12).toString("hex")}` };
		this.#binding = binding;
		return binding;
	}

	#bound(binding: Binding, capability: ClaudeInboxSendCapability, isCurrent: () => boolean): void {
		binding.sender = Object.freeze({ conversationId: binding.sessionId, capability, isCurrent });
	}

	/** End the current binding, if any. It is detached and its loss recorded before its proof hears of it. */
	#drop(reason: DropReason): void {
		const binding = this.#binding;
		if (binding === undefined) return;
		this.#binding = undefined;
		this.#lastDrop = { reason, at: Date.now() };
		binding.cancel?.abort();
	}

	/** A bind attempt failed. A successor's binding is never touched. */
	#bindFailed(binding: Binding, reason: DropReason): void {
		if (this.#binding === binding) this.#drop(reason);
		this.#onBind("dropped");
	}

	/**
	 * Capture the announced endpoint's identity and mint the capability, or drop the attempt.
	 * Every fence is re-proved after the capture, so a binding whose run, conversation, or
	 * slot changed meanwhile never becomes a sender. The hook token is read from the opaque
	 * candidate only at minting and passes straight into the opaque capability.
	 */
	async #bindLinux(binding: Binding, candidate: ClaudeInboxAnnouncementCandidate): Promise<void> {
		const socketPath = readClaudeInboxAnnouncement(candidate)?.socketPath;
		const endpoint = socketPath === undefined ? undefined : await this.#captureEndpoint(socketPath);
		const version = this.#version;
		if (endpoint === undefined || version === undefined || !this.#bindingCurrent(binding)) {
			this.#bindFailed(binding, "endpoint-unavailable");
			return;
		}
		const announced = readClaudeInboxAnnouncement(candidate);
		const isCurrent = (): boolean => this.#bindingCurrent(binding);
		const created = announced === undefined || announced.socketPath !== socketPath
			? undefined
			: createClaudeInboxSendCapability({
				launchId: binding.launchId,
				sessionId: binding.sessionId,
				socketPath: announced.socketPath,
				endpoint,
				hookToken: announced.hookToken,
				claudeVersion: version,
				isCurrent,
			});
		if (created === undefined || !created.ok) {
			this.#bindFailed(binding, "sender-create-failed");
			return;
		}
		this.#bound(binding, created.capability, isCurrent);
		this.#onBind("bound");
	}

	/**
	 * The macOS form of the same bind. The announcement stays a candidate until the ACL-aware
	 * proof of its socket (canonical path, or only the stock `/tmp`/`/var` alias) succeeds
	 * against this exact binding's currency; every fence is re-proved after it, and the
	 * capability is minted from that still-fresh proof, keeping the announced and canonical
	 * spellings and the proven dev/ino/uid for the sender's own re-proof around every connect.
	 * Any refusal, expiry, or lost fence drops the attempt, with one exception (#1174): a fork
	 * still being decided only pauses it, granting nothing. A rejected fork leaves this binding
	 * to one complete fresh proof, pinned to the first socket that was validated; a promoted
	 * one drops it. `cancel` exists before the first suspension: a root end depends on it.
	 */
	async #bindDarwin(binding: Binding, candidate: ClaudeInboxAnnouncementCandidate): Promise<void> {
		const isCurrent = (): boolean => this.#bindingCurrent(binding);
		const socketPath = readClaudeInboxAnnouncement(candidate)?.socketPath;
		const cancel = new AbortController();
		binding.cancel = cancel;
		let expectedEndpoint: ClaudeInboxEndpointIdentity | undefined;
		let proved: Awaited<ReturnType<typeof proveClaudeInboxDarwinEndpoint>> | undefined;
		while (socketPath !== undefined) {
			proved = await proveClaudeInboxDarwinEndpoint({
				socketPath, expectedEndpoint, isCurrent, onSocket: (socket) => { expectedEndpoint ??= socket; },
			}, { signal: cancel.signal }).catch(() => undefined);
			if (proved === undefined || proved.ok || proved.reason !== "not_current" || !this.#bindingOwned(binding)) break;
			// Still owned but not current: only an undecided fork, which ends by itself.
			while (this.#bindingOwned(binding) && !isCurrent()) {
				await delay(FORK_PAUSE_MS, undefined, { signal: cancel.signal, ref: false }).catch(() => undefined);
			}
		}
		const version = this.#version;
		const announced = readClaudeInboxAnnouncement(candidate);
		const created = proved === undefined || !proved.ok || version === undefined || !isCurrent()
			|| announced === undefined || announced.socketPath !== socketPath
			? undefined
			: createClaudeDarwinInboxSendCapability({
				launchId: binding.launchId,
				sessionId: binding.sessionId,
				socketPath: announced.socketPath,
				hookToken: announced.hookToken,
				claudeVersion: version,
				isCurrent,
			}, proved.proof);
		if (created === undefined || !created.ok) {
			this.#bindFailed(binding, "sender-create-failed");
			return;
		}
		this.#bound(binding, created.capability, isCurrent);
		this.#onBind("bound");
	}
}
