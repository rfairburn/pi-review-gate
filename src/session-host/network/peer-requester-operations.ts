/**
 * Requester side of every owner operation one peer coordinator can ask of another host:
 * Close, Recover, the three creates, both renames, the Saved exchange, and remote
 * Review settings.
 *
 * This module owns what one request may do between its call and its answer:
 *
 * - admission: the one frozen copy of the caller's request, the one borrowed
 *   {@link DestinationLease}, and the facts that operation requires of it;
 * - the last-instant fence the raw viewer evaluates immediately before it writes;
 * - settlement: whether an answer that may follow a write is still this request's own;
 * - the bounded waits of Review-settings requests for an automatic reconnect that is
 *   already running (see `peer-requester-operations-reconnect.ts`);
 * - what each destination can be asked for, as the descriptive facts of its DTO.
 *
 * It borrows everything else. `peer-destinations.ts` owns connections, pins, rosters,
 * and reconnects, and the roster viewer owns the wire: frames, queued writes, sequence
 * numbers, deadlines, one-in-flight slots, and the correlation of replies.
 *
 * Rules shared by every operation:
 *
 * - A request names one saved destination and the EXACT owner run the caller observed.
 *   Nothing is rewritten to a newer run, a sibling row, another target, or another lane,
 *   and nothing connects, pairs, queues, retries, replays, or cancels.
 * - The lease is borrowed BEFORE the caller's proof runs, and every independent fact is
 *   re-proved AFTER it returns. That proof is arbitrary code that may reenter this
 *   coordinator, so it can never authorize a request on its own, and an A -> B -> A
 *   change inside it cannot restore the connection the request was built for.
 * - `not-sent` is reported only with positive proof that no byte reached the transport,
 *   and it stays true whatever changes later. Once the viewer was asked to write, an
 *   answer that cannot be attributed to this request is `unknown`.
 * - Nothing here changes local state. Only the owner's next complete snapshot can.
 */

import type { PeerUiHost, PeerUiHostReviewSettings } from "../peer-ui-protocol";
import { isValidNativeSessionId, isValidRenameName } from "../protocol";
import { isRecord } from "../../record-guard";
import { isNativeCliBackend, isNativeCliTargetId } from "../session-backend";
import type { WorkspaceCreation } from "../workspace-creation";
import { peerKeysEqual } from "./identity";
import type { PeerCloseController, PeerCloseResult, PeerCloseTarget } from "./peer-close";
import {
	captureOwnerSessionSpawn,
	findRemoteNativeCliTarget,
	isOwnerCreateRunStillCurrent,
	isOwnerCreateWorkspace,
	readOwnerCreationField,
	type PeerCreateController,
	type PeerCreateNotSentReason,
	type PeerCreateOptions,
	type PeerCreateResult,
	type PeerSpawnTarget,
	type RemoteNativeCliTarget,
} from "./peer-create";
import {
	copyNativeTargets,
	type DestinationLease,
	type DestinationView,
	type PeerDestinations,
	type RosterObservation,
} from "./peer-destinations";
import type { PeerRecoverController, PeerRecoverResult, PeerRecoverTarget } from "./peer-recover";
import {
	isOwnerCodexRenameRequest,
	isOwnerCodexRenameRowStillCurrent,
	isOwnerRenameTupleStillCurrent,
	type PeerCodexRenameResult,
	type PeerCodexRenameTarget,
	type PeerRenameController,
	type PeerRenameOptions,
	type PeerRenameResult,
	type PeerRenameTarget,
} from "./peer-rename";
import { ReconnectWaits, type ReconnectWaitCaller } from "./peer-requester-operations-reconnect";
import {
	copyReviewSettingsPayload,
	type OwnerReviewSettingsPolicyState,
	type PeerReviewSettingsLoadOutcome,
	type PeerReviewSettingsLoadRequest,
	type PeerReviewSettingsNotSentReason,
	type PeerReviewSettingsResult,
	type PeerReviewSettingsSaveOutcome,
	type PeerReviewSettingsSaveRequest,
} from "./peer-review-settings";
import {
	isOwnerSavedIdentifier,
	isOwnerSavedQuery,
	isOwnerSavedScalar,
	type OwnerSavedDeleteFacts,
	type OwnerSavedDeleteRequest,
	type OwnerSavedListRequest,
	type OwnerSavedResumeFacts,
	type OwnerSavedResumeRequest,
	type OwnerSavedSearchRequest,
	type OwnerSavedWindowFacts,
	type OwnerSavedWindowRequest,
	type PeerSavedController,
	type PeerSavedResult,
} from "./peer-saved";
import type {
	RosterBridgeReviewSettingsViewer,
	RosterBridgeSavedViewer,
	RosterBridgeViewer,
} from "./roster-bridge-client";
import { isRosterBridgeIdentifier } from "./roster-bridge-protocol";

// ------------------------------------------- remote Review-settings contract

/**
 * Longest bounded wait one caller may ask of the coordinator's ALREADY RUNNING
 * automatic reconnect for one remote Review-settings request. It is one longest
 * automatic reconnect interval: a longer value is refused rather than honoured,
 * and no value at all makes the coordinator wait for nothing.
 */
export const PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS = 30_000;

/**
 * One requester-side remote Review-settings request: this side's local
 * saved-destination handle plus the exact owner run it names. `hostId` is a local
 * action handle and never crosses the wire; `hostRunId` is REQUIRED input naming
 * the exact owner run this side last observed, and it is never rewritten to a
 * newer one. Unknown extra fields (a UI intent's request id, a form generation, a
 * drawn-frame token, a path) are never forwarded.
 */
export interface PeerRemoteReviewSettingsTarget {
	readonly hostId: string;
	readonly hostRunId: string;
}

/**
 * One save: the same destination and exact owner run, plus the exact opaque
 * envelope bytes to hand the owner. The bytes are validated only as one bounded
 * well-formed UTF-8 JSON value and copied once at admission; no field of the
 * envelope is read, interpreted, logged, or stored here, and the caller's copy is
 * never aliased.
 */
export interface PeerRemoteReviewSettingsSaveTarget extends PeerRemoteReviewSettingsTarget {
	readonly payload: Uint8Array;
}

/**
 * The caller's own controls for one remote Review-settings request.
 *
 * - `stillCurrent` is REQUIRED: `true` only while the caller still owns this exact
 *   logical read (or the actually written frame it built the save from). It runs at
 *   admission and again inside the ordered write that is about to call the
 *   transport, with this side's own destination facts re-proved after it returns. A
 *   missing, non-function, `false`, or throwing proof refuses before any write.
 * - `signal` optionally abandons the caller's own interest. It is honoured before
 *   any byte is handed to the transport (including during an optional reconnect
 *   wait); it never cancels, replays, or re-sends bytes already submitted, and an
 *   already-submitted request keeps reporting the transport's own honest answer.
 * - `waitForReconnectMs` optionally waits, at most that long, for this destination's
 *   ALREADY RUNNING automatic reconnect to restore this exact destination, pin, and
 *   owner run. It is entered only while such an automatic attempt is genuinely
 *   pending or in flight AND the missing half is that binding itself: a destination
 *   that is connected is never held open for anything, an owner that is simply Off
 *   never waits, and a restored binding whose owner already described itself Off ends
 *   the wait at once instead of holding it for a policy flip. It never connects,
 *   pairs, retries, or re-dials anything of its own, and it is refused (not clamped)
 *   when it is not an integer in `[1, PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS]`.
 */
export interface PeerRemoteReviewSettingsOptions {
	readonly stillCurrent: () => boolean;
	readonly signal?: AbortSignal;
	readonly waitForReconnectMs?: number;
}

export type PeerRemoteReviewSettingsLoadResult = PeerReviewSettingsResult<PeerReviewSettingsLoadOutcome>;

export type PeerRemoteReviewSettingsSaveResult = PeerReviewSettingsResult<PeerReviewSettingsSaveOutcome>;

/**
 * The requester side of the optional Review-settings exchange, reached through
 * these two coordinator methods rather than through any model tool: the owner's
 * persisted Review configuration is not a model-facing surface, and nothing here
 * interprets it. They ride the destination's existing connected metadata viewer
 * under the same verified pin, connection lease, and exact owner run as Close,
 * Create, Rename, and Saved, and they need no selection, displayed row, native
 * tuple, focus, lease, or on-demand connection.
 *
 * Every method never throws and never surfaces a raw error. `not-sent` is returned
 * only with positive proof that no byte reached the transport; an `owner-result` is
 * exactly what the captured request observed for its own exact owner run; anything
 * else is `unknown`, which is never retried, replayed, reconnected, or cancelled.
 * A save that may have reached the owner is therefore never replayed.
 *
 * Optional so an older coordinator or a fake stays representable (a caller holding
 * one simply finds the methods absent and asks nothing); a coordinator built without
 * an owner-side provider on the far end keeps answering `not-sent` with
 * `capability-unsupported`.
 */
export interface PeerCoordinatorWithRemoteReviewSettingsExchange {
	loadRemoteReviewSettings(
		target: PeerRemoteReviewSettingsTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsLoadResult>;
	saveRemoteReviewSettings(
		target: PeerRemoteReviewSettingsSaveTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsSaveResult>;
}

// -------------------------------------------------------------- one request

const NOT_READY = Object.freeze({ kind: "not-sent", reason: "not-ready" } as const);
const INVALID_REQUEST = Object.freeze({ kind: "not-sent", reason: "invalid-request" } as const);
const TARGET_UNAVAILABLE = Object.freeze({ kind: "not-sent", reason: "target-unavailable" } as const);
const CAPABILITY_UNSUPPORTED = Object.freeze({ kind: "not-sent", reason: "capability-unsupported" } as const);
const BUSY = Object.freeze({ kind: "not-sent", reason: "busy" } as const);
const UNKNOWN = Object.freeze({ kind: "unknown" } as const);

type Unknown = typeof UNKNOWN;
type SendOptions = Readonly<{ stillCurrent: () => boolean }>;

/** What one admitted request is fenced by once the raw viewer holds it. */
interface TicketFences<Result> {
	/** The caller's own proof. Close and Recover take none. */
	readonly callerHolds?: () => boolean;
	/** This side's independent facts, re-proved after the caller's proof at the write. */
	readonly current: () => boolean;
	/** Whether an answer that may follow a write is still this request's own. */
	readonly answers: (result: Result) => boolean;
}

/**
 * One request from its call to its answer. It is never registered or shared: the
 * operation that opened it holds the only reference. Until `submit`, no byte can have
 * reached the transport; from then on, a fault or a foreign answer proves nothing.
 */
class RequestTicket<Result extends { readonly kind: string }> {
	#fences: TicketFences<Result> | null = null;

	/**
	 * Commit to asking the raw viewer, and return the fence it evaluates synchronously
	 * immediately before its queued write reaches the transport.
	 */
	submit(fences: TicketFences<Result>): SendOptions {
		this.#fences = fences;
		const { callerHolds, current } = fences;
		return Object.freeze({
			stillCurrent: () => (callerHolds === undefined || callerHolds()) && current(),
		});
	}

	/** What the raw viewer's result establishes about this request. */
	settle(result: Result): Result | Unknown {
		// A positively-not-sent answer stays true regardless of any later change.
		if (result.kind === "not-sent") return result;
		return this.#fences?.answers(result) === true ? result : UNKNOWN;
	}

	/** The honest answer when an unexpected fault ended this request. */
	fault(): typeof NOT_READY | Unknown {
		return this.#fences === null ? NOT_READY : UNKNOWN;
	}
}

/**
 * Run one operation whose contract never rejects. A hostile input or an unavailable raw
 * API is a result, and a fault after submission never claims that nothing was sent.
 */
async function contained<Result extends { readonly kind: string }>(
	run: (ticket: RequestTicket<Result>) => Promise<Result | Unknown | typeof NOT_READY>,
): Promise<Result | Unknown | typeof NOT_READY> {
	const ticket = new RequestTicket<Result>();
	try {
		return await run(ticket);
	} catch {
		return ticket.fault();
	}
}

/** The caller's proof, where anything but an exact `true` is no proof at all. */
function provenBy(proof: Function): () => boolean {
	return () => {
		try {
			return proof() === true;
		} catch {
			return false;
		}
	};
}

/** The REQUIRED caller proof, or null when the options carry no readable one. */
function readCallerProof(options: unknown): (() => boolean) | null {
	try {
		const proof = isRecord(options) ? options.stillCurrent : undefined;
		return typeof proof === "function" ? provenBy(proof) : null;
	} catch {
		return null;
	}
}

/** A capability whose unreadable or inexact value counts as unsupported. */
function supports(
	viewer: RosterBridgeViewer,
	capability: "supportsNative" | "supportsNativeAvailability" | "supportsNativeName" | "supportsRename"
		| "supportsCreate" | "supportsCreateWorkspace" | "supportsCloneWorkspace",
): boolean {
	try {
		return viewer[capability] === true;
	} catch {
		return false;
	}
}

// --------------------------------------------------------- closed requests
//
// Each reader validates and copies one request onto a closed frozen shape. A request the
// contract cannot represent is refused rather than repaired, defaulted, trimmed, or
// retargeted, and extra fields (UI request ids, form generations, paths) never travel.
// Every copied field is read exactly once, so a getter cannot hand one value to
// validation and another to the transport.

function readCloseTarget(value: unknown): PeerCloseTarget | null {
	if (!isRecord(value)) return null;
	const { hostId, hostRunId, rowId, confirmed } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isRosterBridgeIdentifier(rowId)) return null;
	if (typeof confirmed !== "boolean") return null;
	return Object.freeze({ hostId, hostRunId, rowId, confirmed });
}

/** The conversation id, epoch, and name follow the same canonical native rules as the lane codec. */
function readRenameTarget(value: unknown): PeerRenameTarget | null {
	if (!isRecord(value)) return null;
	const { hostId, hostRunId, rowId, expectedSessionId, expectedSessionEpoch, name } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isRosterBridgeIdentifier(rowId)) return null;
	if (!isValidNativeSessionId(expectedSessionId)) return null;
	if (typeof expectedSessionEpoch !== "number"
		|| !Number.isSafeInteger(expectedSessionEpoch)
		|| expectedSessionEpoch < 1) return null;
	if (!isValidRenameName(name)) return null;
	return Object.freeze({ hostId, hostRunId, rowId, expectedSessionId, expectedSessionEpoch, name });
}

/** Only the exact written Codex selection, never one a newer snapshot might report. */
function readCodexRenameTarget(value: unknown): PeerCodexRenameTarget | null {
	if (!isRecord(value)) return null;
	const { hostId, hostRunId, rowId, backend, nativeNameSelection, name } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isRosterBridgeIdentifier(rowId)) return null;
	const request = { hostRunId, rowId, backend, nativeNameSelection, name };
	if (!isOwnerCodexRenameRequest(request)) return null;
	return Object.freeze({ hostId, ...request });
}

// ------------------------------------------------------------- create lanes

/**
 * One create on one lane. The lanes share their admission and their run fence and never
 * fall back to each other.
 */
interface CreateLane {
	readonly hostId: string;
	readonly hostRunId: string;
	/** Creation intent is never dropped: unsupported intent sends nothing. */
	readonly creation: WorkspaceCreation | undefined;
	supported(viewer: RosterBridgeViewer): boolean;
	/** Why the current observation does not offer this create, or null when it does. */
	refusal(roster: RosterObservation): PeerCreateNotSentReason | null;
	submit(viewer: RosterBridgeViewer, options: SendOptions): Promise<PeerCreateResult>;
	/**
	 * Whether an answer also needs the requested run to be observed still. Only a prompted
	 * spawn does; blank and native creates need the lease alone.
	 */
	readonly answerNeedsRun: boolean;
}

/** The ordinary blank create. It needs no row: an empty owner roster is a valid target. */
function blankCreate(value: unknown): CreateLane | null {
	if (!isRecord(value)) return null;
	// The creation field is read exactly once, through the closed field reader.
	const read = readOwnerCreationField(value);
	if (read === null) return null;
	const { hostId, hostRunId, workspace } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isOwnerCreateWorkspace(workspace)) return null;
	const { creation } = read;
	return {
		hostId, hostRunId, creation,
		supported: (viewer) => viewer.supportsCreate,
		refusal: () => null,
		submit: (viewer, options) => viewer.createSession({
			hostRunId, workspace, ...(creation ? { createWorkspace: creation } : {}),
		}, options),
		answerNeedsRun: false,
	};
}

/**
 * The prompted create. It is captured from own data descriptors without running any
 * getter, so a getter on another field can never erase or change the creation intent,
 * and the local `hostId` handle never enters the payload.
 */
function promptedSpawn(value: unknown): CreateLane | null {
	const captured = captureOwnerSessionSpawn(value, true);
	if (captured === null || typeof captured.hostId !== "string" || captured.hostId.length === 0) return null;
	const { hostId, payload } = captured;
	return {
		hostId, hostRunId: payload.hostRunId, creation: payload.createWorkspace,
		supported: (viewer) => viewer.supportsSessionSpawn === true && typeof viewer.spawnSession === "function",
		refusal: () => null,
		submit: (viewer, options) => viewer.spawnSession!(payload, options),
		answerNeedsRun: true,
	};
}

/**
 * A native create names one exact backend and target id, which only the owner's own
 * catalog in a CURRENT complete observation can offer. Asking for Pi is what the blank
 * create is for, and a requester's own configured targets are never consulted.
 */
function nativeCreate(value: unknown): CreateLane | null {
	if (!isRecord(value)) return null;
	const read = readOwnerCreationField(value);
	if (read === null) return null;
	const { hostId, hostRunId, workspace, backend, targetId } = value;
	if (typeof hostId !== "string" || hostId.length === 0) return null;
	if (!isRosterBridgeIdentifier(hostRunId)) return null;
	if (!isOwnerCreateWorkspace(workspace)) return null;
	if (!isNativeCliBackend(backend)) return null;
	if (!isNativeCliTargetId(targetId)) return null;
	const { creation } = read;
	return {
		hostId, hostRunId, creation,
		supported: (viewer) => supports(viewer, "supportsNative"),
		refusal: (roster) => {
			if (roster.state !== "current" || roster.rows === null) return "target-unavailable";
			const advertised = copyNativeTargets(roster.nativeCliTargets);
			if (advertised === null) return "target-unavailable";
			return findRemoteNativeCliTarget(advertised, backend, targetId) === null ? "invalid-request" : null;
		},
		submit: (viewer, options) => viewer.createNativeSession({
			hostRunId, workspace, backend, targetId, ...(creation ? { createWorkspace: creation } : {}),
		}, options),
		answerNeedsRun: false,
	};
}

// --------------------------------------------------------- Saved operations

/** One destination handle, which never crosses the wire, and the exact request that does. */
interface Addressed<Request> {
	readonly hostId: string;
	readonly request: Request;
}

/** One Saved operation: how its request is read, asked, and matched to its answer. */
interface SavedOperation<Request extends { readonly hostRunId: string }, Facts> {
	/**
	 * A read only describes, so its answer needs the same live destination. A resume or a
	 * delete is a mutation the owner may have performed: what its captured request saw
	 * stays reported exactly as observed.
	 */
	readonly kind: "read" | "resume" | "remove";
	/** Read and validate the operation's own fields after the shared addressing. */
	readonly read: (value: Record<string, unknown>, hostRunId: string) => Request | null;
	readonly submit: (
		saved: RosterBridgeSavedViewer,
		request: Request,
		options: SendOptions,
	) => Promise<PeerSavedResult<Facts>>;
	/** Whether one owner outcome really answers this exact captured request. */
	readonly answers: (request: Request, outcome: Record<string, unknown>) => boolean;
}

/** A positive, safe window size. The raw viewer applies the lane's own upper bound. */
function isSavedWindowCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * A window answers only the run and offset it was asked for, with no more entries than
 * were requested. The fixed refusals name nothing and always answer.
 */
function answersWindow(
	request: { readonly hostRunId: string; readonly offset: number; readonly count: number },
	outcome: Record<string, unknown>,
	named: () => boolean,
): boolean {
	const { kind } = outcome;
	if (kind === "refused" || kind === "unavailable" || kind === "unknown") return true;
	if (kind !== "window") return false;
	if (outcome.hostRunId !== request.hostRunId || outcome.offset !== request.offset) return false;
	if (!named()) return false;
	const { entries } = outcome;
	return Array.isArray(entries) && entries.length <= request.count;
}

/** The query is preserved verbatim; the only size bound is the lane frame. */
const SAVED_LIST: SavedOperation<OwnerSavedListRequest, OwnerSavedWindowFacts> = {
	kind: "read",
	read: ({ query, offset, count }, hostRunId) => {
		if (!isOwnerSavedQuery(query) || !isOwnerSavedScalar(offset) || !isSavedWindowCount(count)) return null;
		return Object.freeze({ hostRunId, query, offset, count });
	},
	submit: (saved, request, options) => saved.list(request, options),
	answers: (request, outcome) => answersWindow(request, outcome, () => true),
};

const SAVED_SEARCH: SavedOperation<OwnerSavedSearchRequest, OwnerSavedWindowFacts> = {
	kind: "read",
	read: ({ catalogId, query, offset, count }, hostRunId) => {
		if (!isOwnerSavedIdentifier(catalogId)) return null;
		if (!isOwnerSavedQuery(query) || !isOwnerSavedScalar(offset) || !isSavedWindowCount(count)) return null;
		return Object.freeze({ hostRunId, catalogId, query, offset, count });
	},
	submit: (saved, request, options) => saved.search(request, options),
	answers: (request, outcome) =>
		answersWindow(request, outcome, () => outcome.catalogId === request.catalogId),
};

const SAVED_WINDOW: SavedOperation<OwnerSavedWindowRequest, OwnerSavedWindowFacts> = {
	kind: "read",
	read: ({ catalogId, resultId, offset, count }, hostRunId) => {
		if (!isOwnerSavedIdentifier(catalogId) || !isOwnerSavedIdentifier(resultId)) return null;
		if (!isOwnerSavedScalar(offset) || !isSavedWindowCount(count)) return null;
		return Object.freeze({ hostRunId, catalogId, resultId, offset, count });
	},
	submit: (saved, request, options) => saved.window(request, options),
	answers: (request, outcome) => answersWindow(
		request, outcome, () => outcome.catalogId === request.catalogId && outcome.resultId === request.resultId,
	),
};

const SAVED_RESUME: SavedOperation<OwnerSavedResumeRequest, OwnerSavedResumeFacts> = {
	kind: "resume",
	read: ({ catalogId, resultId, entryId }, hostRunId) => {
		if (!isOwnerSavedIdentifier(catalogId) || !isOwnerSavedIdentifier(resultId)) return null;
		if (!isOwnerSavedIdentifier(entryId)) return null;
		return Object.freeze({ hostRunId, catalogId, resultId, entryId });
	},
	submit: (saved, request, options) => saved.resume(request, options),
	answers: (request, { kind, hostRunId }) => kind === "started"
		? hostRunId === request.hostRunId
		: kind === "refused" || kind === "unconfirmed" || kind === "unknown",
};

const SAVED_REMOVE: SavedOperation<OwnerSavedDeleteRequest, OwnerSavedDeleteFacts> = {
	kind: "remove",
	read: ({ catalogId, resultId, entryId, confirmed }, hostRunId) => {
		if (!isOwnerSavedIdentifier(catalogId) || !isOwnerSavedIdentifier(resultId)) return null;
		if (!isOwnerSavedIdentifier(entryId) || typeof confirmed !== "boolean") return null;
		return Object.freeze({ hostRunId, catalogId, resultId, entryId, confirmed });
	},
	submit: (saved, request, options) => saved.remove(request, options),
	answers: (_request, { kind }) => kind === "confirmation-required" || kind === "deleted"
		|| kind === "refused" || kind === "unconfirmed" || kind === "unknown",
};

/** A hostile getter or revoked proxy is a malformed request, never a fault. */
function readSavedTarget<Request extends { readonly hostRunId: string }, Facts>(
	operation: SavedOperation<Request, Facts>,
	value: unknown,
): Addressed<Request> | null {
	try {
		if (!isRecord(value)) return null;
		const { hostId, hostRunId } = value;
		if (typeof hostId !== "string" || hostId.length === 0) return null;
		if (!isOwnerSavedIdentifier(hostRunId)) return null;
		const request = operation.read(value, hostRunId);
		return request === null ? null : { hostId, request };
	} catch {
		return null;
	}
}

// ----------------------------------------------- Review-settings operations

/** One Review-settings operation: how its request is read and asked. */
interface ReviewSettingsOperation<Request extends { readonly hostRunId: string }, Outcome> {
	readonly read: (value: Record<string, unknown>, hostRunId: string) => Request | null;
	readonly submit: (
		lane: RosterBridgeReviewSettingsViewer,
		request: Request,
		options: SendOptions,
	) => Promise<PeerReviewSettingsResult<Outcome>>;
	/**
	 * A load hands over a payload, so its answer needs the binding it was asked of. A save
	 * the captured request saw accepted stays reported exactly as observed.
	 */
	readonly answerNeedsBinding: boolean;
}

const REVIEW_SETTINGS_LOAD: ReviewSettingsOperation<PeerReviewSettingsLoadRequest, PeerReviewSettingsLoadOutcome> = {
	// A load carries no envelope, and a supplied one is never ignored or sent as a save.
	read: (value, hostRunId) => Object.prototype.hasOwnProperty.call(value, "payload")
		? null
		: Object.freeze({ hostRunId }),
	submit: (lane, request, options) => lane.load(request, options),
	answerNeedsBinding: true,
};

const REVIEW_SETTINGS_SAVE: ReviewSettingsOperation<PeerReviewSettingsSaveRequest, PeerReviewSettingsSaveOutcome> = {
	// Accepted only as one bounded well-formed UTF-8 JSON value, in a private copy.
	read: (value, hostRunId) => {
		const payload = copyReviewSettingsPayload(value.payload);
		return payload === null ? null : Object.freeze({ hostRunId, payload });
	},
	submit: (lane, request, options) => lane.save(request, options),
	answerNeedsBinding: false,
};

/** A hostile getter or revoked proxy is a malformed request, never a fault. */
function readReviewSettingsTarget<Request extends { readonly hostRunId: string }, Outcome>(
	operation: ReviewSettingsOperation<Request, Outcome>,
	value: unknown,
): Addressed<Request> | null {
	try {
		if (!isRecord(value)) return null;
		const { hostId, hostRunId } = value;
		if (typeof hostId !== "string" || hostId.length === 0) return null;
		if (!isRosterBridgeIdentifier(hostRunId)) return null;
		const request = operation.read(value, hostRunId);
		return request === null ? null : { hostId, request };
	} catch {
		return null;
	}
}

interface ReviewSettingsCaller extends ReconnectWaitCaller {
	/** Zero asks for no wait; null is a malformed bound, which is refused, never clamped. */
	readonly waitMs: number | null;
}

/** Read the caller's controls once, or null when its proof or signal is unusable. */
function readReviewSettingsCaller(options: unknown): ReviewSettingsCaller | null {
	try {
		if (!isRecord(options)) return null;
		const { stillCurrent, signal, waitForReconnectMs } = options;
		if (typeof stillCurrent !== "function") return null;
		if (signal !== undefined && !isAbortSignalLike(signal)) return null;
		return {
			holds: provenBy(stillCurrent),
			aborted: () => {
				try {
					return signal !== undefined && signal.aborted === true;
				} catch {
					// An unavailable signal is treated as one the caller already abandoned.
					return true;
				}
			},
			signal,
			waitMs: waitForReconnectMs === undefined
				? 0
				: isReconnectWait(waitForReconnectMs) ? waitForReconnectMs : null,
		};
	} catch {
		return null;
	}
}

function isReconnectWait(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value)
		&& value >= 1 && value <= PEER_REMOTE_REVIEW_SETTINGS_WAIT_MAX_MS;
}

/**
 * A real caller AbortSignal. Duck-typed, so a signal from another realm still
 * works and a lookalike object without the listener contract is refused.
 */
function isAbortSignalLike(value: unknown): value is AbortSignal {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return typeof record.aborted === "boolean"
		&& typeof record.addEventListener === "function"
		&& typeof record.removeEventListener === "function";
}

// ------------------------------------------------------------------- fences
//
// Pure reads of current state, so each can be repeated at admission, inside the raw
// write, and after an answer.

/** The observed run and row of Close and Recover. A stale observation is allowed: the owner decides. */
function observesRow(roster: RosterObservation, hostRunId: string, rowId: string): boolean {
	return roster.hostRunId === hostRunId && roster.rows?.some((row) => row.id === rowId) === true;
}

/** A create names the run itself, so it needs no row and no current roster. */
function holdsRun(lease: DestinationLease, hostRunId: string): boolean {
	return lease.holds() && isOwnerCreateRunStillCurrent(lease.observation().hostRunId, hostRunId);
}

/** The requested row in a CURRENT complete observation of the exact run, or undefined. */
function currentRow(lease: DestinationLease, hostRunId: string, rowId: string) {
	if (!lease.holds()) return undefined;
	const roster = lease.observation();
	if (roster.state !== "current" || roster.hostRunId !== hostRunId) return undefined;
	return roster.rows?.find((row) => row.id === rowId);
}

function holdsConversation(lease: DestinationLease, request: PeerRenameTarget): boolean {
	return isOwnerRenameTupleStillCurrent(
		currentRow(lease, request.hostRunId, request.rowId)?.nativeSession, request,
	);
}

function holdsCodexSelection(lease: DestinationLease, request: PeerCodexRenameTarget): boolean {
	return isOwnerCodexRenameRowStillCurrent(currentRow(lease, request.hostRunId, request.rowId), request);
}

/**
 * The binding of a Review-settings request: the lease, and a CURRENT complete observation
 * of the exact run. It says nothing about the owner's described opt-in, because an answer
 * this binding already produced is not invalidated by a description that arrived later.
 */
function holdsCurrentRun(lease: DestinationLease, hostRunId: string): boolean {
	if (!lease.holds()) return false;
	const roster = lease.observation();
	return roster.state === "current" && roster.rows !== null
		&& isOwnerCreateRunStillCurrent(roster.hostRunId, hostRunId);
}

// ---------------------------------------------------------------- the owner

/** What one destination can be asked for, as its DTO describes it. Never authority. */
export type PeerRequesterFacts = Required<Pick<PeerUiHost,
	"reviewSettings" | "renameSupported" | "createSupported" | "createWorkspaceSupported"
	| "cloneWorkspaceSupported" | "nativeCli" | "nativeNameSupported">> & Pick<PeerUiHost, "saved">;

export interface PeerRequesterOperationsOptions {
	/** Latched once the coordinator stops admitting requests. */
	readonly isClosed: () => boolean;
	readonly destinations: Pick<PeerDestinations,
		"borrow" | "ownerView" | "watchReconnect" | "refreshNativeTargets">;
	/**
	 * Explicit requester-side Saved opt-in, fixed for the lifecycle. Without it nothing was
	 * offered on the wire, nothing is described, and every Saved request is refused.
	 */
	readonly savedViewer: boolean;
}

/** The one requester of owner operations for one OwnedPeerCoordinator lifecycle. */
export class PeerRequesterOperations {
	readonly #isClosed: () => boolean;
	readonly #destinations: PeerRequesterOperationsOptions["destinations"];
	readonly #savedViewer: boolean;
	readonly #reconnectWaits: ReconnectWaits;

	// Each controller is one stable object for the lifecycle. None needs a selection, a
	// displayed row, focus, a controller lease, or an on-demand connection.

	readonly ownerClose: PeerCloseController = {
		closeSession: (target) => this.#close(target),
	};
	/** The saved-row recovery controller (#922). */
	readonly ownerRecover: PeerRecoverController = {
		recoverSession: (target) => this.#recover(target),
	};
	readonly ownerCreate: PeerCreateController = {
		// Negotiated support only, so it is answered even for a destination that is not
		// connected or a coordinator that is closing; admission re-proves the rest.
		supportsSessionSpawn: (hostId) =>
			this.#destinations.ownerView(hostId)?.viewer?.supportsSessionSpawn === true,
		supportsCreateWorkspace: (hostId) => this.#createsWorkspace(this.#destinations.ownerView(hostId)),
		supportsCloneWorkspace: (hostId) => this.#clonesWorkspace(this.#destinations.ownerView(hostId)),
		spawnSession: (target, options) => this.#spawn(target, options),
		createSession: (target, options) => this.#create(() => blankCreate(target), options),
		createNativeSession: (target, options) => this.#create(() => nativeCreate(target), options),
		refreshNativeTargets: (hostId) => this.#destinations.refreshNativeTargets(hostId),
	};
	readonly ownerRename: PeerRenameController = {
		renameSession: (target, options) => this.#rename(target, options),
		renameCodexSession: (target, options) => this.#renameCodex(target, options),
	};
	readonly ownerSaved: PeerSavedController = Object.freeze<PeerSavedController>({
		list: (target, options) => this.#saved(SAVED_LIST, target, options),
		search: (target, options) => this.#saved(SAVED_SEARCH, target, options),
		window: (target, options) => this.#saved(SAVED_WINDOW, target, options),
		resume: (target, options) => this.#saved(SAVED_RESUME, target, options),
		remove: (target, options) => this.#saved(SAVED_REMOVE, target, options),
	});

	constructor(options: PeerRequesterOperationsOptions) {
		this.#isClosed = options.isClosed;
		this.#destinations = options.destinations;
		this.#savedViewer = options.savedViewer;
		this.#reconnectWaits = new ReconnectWaits(options.isClosed);
	}

	// -------------------------------------------------------- Close and Recover

	async #close(target: PeerCloseTarget): Promise<PeerCloseResult> {
		if (this.#isClosed()) return NOT_READY;
		const request = readCloseTarget(target);
		if (request === null) return INVALID_REQUEST;
		const { hostId, hostRunId, rowId, confirmed } = request;
		const lease = this.#destinations.borrow(hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null || !lease.holds()
			|| !observesRow(lease.observation(), hostRunId, rowId)) return TARGET_UNAVAILABLE;
		if (!viewer.supportsClose) return CAPABILITY_UNSUPPORTED;
		const ticket = new RequestTicket<PeerCloseResult>();
		const options = ticket.submit({ current: () => lease.holds(), answers: () => lease.holds() });
		return ticket.settle(await viewer.closeSession({ hostRunId, rowId, confirmed }, options));
	}

	/** Ask one connected owner to reopen one row's saved conversation (#922), fenced like Close. */
	async #recover(target: PeerRecoverTarget): Promise<PeerRecoverResult> {
		if (this.#isClosed()) return NOT_READY;
		if (!isRecord(target) || typeof target.hostId !== "string" || target.hostId.length === 0
			|| !isRosterBridgeIdentifier(target.hostRunId) || !isRosterBridgeIdentifier(target.rowId)) {
			return INVALID_REQUEST;
		}
		const { hostId, hostRunId, rowId } = target;
		const lease = this.#destinations.borrow(hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null || !lease.holds()
			|| !observesRow(lease.observation(), hostRunId, rowId)) return TARGET_UNAVAILABLE;
		if (viewer.supportsRecover !== true || viewer.recoverSession === undefined) return CAPABILITY_UNSUPPORTED;
		const ticket = new RequestTicket<PeerRecoverResult>();
		const options = ticket.submit({ current: () => lease.holds(), answers: () => lease.holds() });
		return ticket.settle(await viewer.recoverSession({ hostRunId, rowId }, options));
	}

	// ------------------------------------------------------------------ creates

	async #spawn(target: PeerSpawnTarget, options: PeerCreateOptions): Promise<PeerCreateResult> {
		// A prompted request is captured before anything else, closing included.
		const lane = promptedSpawn(target);
		return lane === null ? INVALID_REQUEST : this.#create(() => lane, options);
	}

	/**
	 * Create one child in one exact owner run on one lane. All lanes share the viewer's
	 * one in-flight create, and nothing is created, selected, or focused locally.
	 */
	async #create(readLane: () => CreateLane | null, options: PeerCreateOptions): Promise<PeerCreateResult> {
		if (this.#isClosed()) return NOT_READY;
		const lane = readLane();
		if (lane === null) return INVALID_REQUEST;
		const controls: unknown = options;
		if (!isRecord(controls) || typeof controls.stillCurrent !== "function") return INVALID_REQUEST;
		const callerHolds = provenBy(controls.stillCurrent);
		const { hostId, hostRunId } = lane;
		// A native catalog refresh is retiring and replacing this destination's
		// subscription right now: nothing is submitted beside it or queued behind it.
		// It is checked first, so a connection lost during a refresh still answers `busy`.
		if (this.#destinations.ownerView(hostId)?.refreshing) return BUSY;
		const lease = this.#destinations.borrow(hostId);
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null || !holdsRun(lease, hostRunId)) return TARGET_UNAVAILABLE;
		if (!lane.supported(viewer) || !this.#supportsCreation(lease.view(), lane.creation)) {
			return CAPABILITY_UNSUPPORTED;
		}
		const refusal = lane.refusal(lease.observation());
		if (refusal !== null) return { kind: "not-sent", reason: refusal };
		const ticket = new RequestTicket<PeerCreateResult>();
		return ticket.settle(await lane.submit(viewer, ticket.submit({
			callerHolds,
			current: () => holdsRun(lease, hostRunId) && lane.refusal(lease.observation()) === null,
			answers: () => lane.answerNeedsRun ? holdsRun(lease, hostRunId) : lease.holds(),
		})));
	}

	#supportsCreation(view: DestinationView, creation: WorkspaceCreation | undefined): boolean {
		if (!creation) return true;
		return creation === true ? this.#createsWorkspace(view) : this.#clonesWorkspace(view);
	}

	// ------------------------------------------------------------------ renames

	/** Rename ONE exact observed native conversation of one row. */
	#rename(target: PeerRenameTarget, options?: PeerRenameOptions): Promise<PeerRenameResult> {
		return contained<PeerRenameResult>(async (ticket) => {
			if (this.#isClosed()) return NOT_READY;
			const request = readRenameTarget(target);
			const callerHolds = request === null ? null : readCallerProof(options);
			if (request === null || callerHolds === null) return INVALID_REQUEST;
			const { hostId, ...wire } = request;
			const lease = this.#destinations.borrow(hostId);
			const viewer = lease?.viewer ?? null;
			if (lease === null || viewer === null) return TARGET_UNAVAILABLE;
			const current = (): boolean => holdsConversation(lease, request);
			if (!current()) return TARGET_UNAVAILABLE;
			if (!supports(viewer, "supportsRename")) return CAPABILITY_UNSUPPORTED;
			if (!callerHolds() || !current()) return TARGET_UNAVAILABLE;
			const sendOptions = ticket.submit({ callerHolds, current, answers: current });
			return ticket.settle(await viewer.renameSession(wire, sendOptions));
		});
	}

	/** Rename ONE exact observed Codex selection. An unsupported owner is told apart first. */
	#renameCodex(target: PeerCodexRenameTarget, options?: PeerRenameOptions): Promise<PeerCodexRenameResult> {
		return contained<PeerCodexRenameResult>(async (ticket) => {
			if (this.#isClosed()) return NOT_READY;
			const request = readCodexRenameTarget(target);
			const callerHolds = request === null ? null : readCallerProof(options);
			if (request === null || callerHolds === null) return INVALID_REQUEST;
			const { hostId, ...wire } = request;
			const lease = this.#destinations.borrow(hostId);
			const viewer = lease?.viewer ?? null;
			if (lease === null || viewer === null) return TARGET_UNAVAILABLE;
			// An ordinary native channel can still read labels, but cannot rename.
			if (!supports(viewer, "supportsNativeName")) return CAPABILITY_UNSUPPORTED;
			const current = (): boolean => holdsCodexSelection(lease, request);
			if (!current() || !callerHolds() || !current()) return TARGET_UNAVAILABLE;
			const sendOptions = ticket.submit({ callerHolds, current, answers: current });
			return ticket.settle(await viewer.renameCodexSession(wire, sendOptions));
		});
	}

	// -------------------------------------------------------------------- Saved

	/**
	 * Ask one owner for one Saved operation. An empty owner roster is a valid target, and
	 * a roster publication never invalidates a catalog, a result, or an accepted mutation.
	 * A delete also needs the owner's current positive description at admission and at the
	 * write; the owner decides its own policy once when it admits the request.
	 */
	#saved<Request extends { readonly hostRunId: string }, Facts>(
		operation: SavedOperation<Request, Facts>,
		target: unknown,
		options: unknown,
	): Promise<PeerSavedResult<Facts>> {
		return contained<PeerSavedResult<Facts>>(async (ticket) => {
			if (this.#isClosed()) return NOT_READY;
			const addressed = readSavedTarget(operation, target);
			const callerHolds = addressed === null ? null : readCallerProof(options);
			if (addressed === null || callerHolds === null) return INVALID_REQUEST;
			if (!this.#savedViewer) return CAPABILITY_UNSUPPORTED;
			const { hostId, request } = addressed;
			const lease = this.#destinations.borrow(hostId);
			const viewer = lease?.viewer ?? null;
			if (lease === null || viewer === null) return TARGET_UNAVAILABLE;
			const bound = (): boolean => holdsRun(lease, request.hostRunId);
			if (!bound()) return TARGET_UNAVAILABLE;
			const { saved } = viewer;
			if (saved === undefined || saved.supported !== true) return CAPABILITY_UNSUPPORTED;
			const current = (): boolean => bound() && (operation.kind !== "remove"
				|| (this.#savedFacts(lease.view())?.deleteExposed === true && bound()));
			if (!callerHolds() || !current()) return TARGET_UNAVAILABLE;
			const sendOptions = ticket.submit({
				callerHolds,
				current,
				answers: (result) => result.kind === "owner-result"
					&& isRecord(result.outcome) && operation.answers(request, result.outcome)
					&& (operation.kind !== "read" || bound()),
			});
			return ticket.settle(await operation.submit(saved, request, sendOptions));
		});
	}

	// ---------------------------------------------------- remote Review settings

	/** Load one owner's persisted Review configuration, which nothing here interprets. */
	loadRemoteReviewSettings(
		target: PeerRemoteReviewSettingsTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsLoadResult> {
		return this.#reviewSettings(REVIEW_SETTINGS_LOAD, target, options);
	}

	/** Hand one owner one opaque envelope. One that may have reached it is never sent again. */
	saveRemoteReviewSettings(
		target: PeerRemoteReviewSettingsSaveTarget,
		options: PeerRemoteReviewSettingsOptions,
	): Promise<PeerRemoteReviewSettingsSaveResult> {
		return this.#reviewSettings(REVIEW_SETTINGS_SAVE, target, options);
	}

	async #reviewSettings<Request extends { readonly hostRunId: string }, Outcome>(
		operation: ReviewSettingsOperation<Request, Outcome>,
		target: unknown,
		options: unknown,
	): Promise<PeerReviewSettingsResult<Outcome>> {
		if (this.#isClosed()) return NOT_READY;
		const addressed = readReviewSettingsTarget(operation, target);
		const caller = addressed === null ? null : readReviewSettingsCaller(options);
		if (addressed === null || caller === null) return INVALID_REQUEST;
		if (caller.aborted()) return NOT_READY;
		if (caller.waitMs === null) return INVALID_REQUEST;
		const { hostId, request } = addressed;
		const { hostRunId } = request;
		// Bind the EXACT connection this request may write on, before anything is
		// awaited. No later attempt, schedule, or replacement channel may answer for it.
		let lease = this.#destinations.borrow(hostId);
		let lane = this.#reviewSettingsLane(lease, hostRunId);
		// The ONLY thing a wait is for: the binding itself is what is missing, and an
		// automatic reconnect that may restore it is already running. A bound and
		// connected destination is never held, not even for its owner's opt-in.
		if (lane === "target-unavailable" && caller.waitMs > 0
			&& (lease === null || !holdsCurrentRun(lease, hostRunId))) {
			// The one attempt worth waiting for is captured here and nowhere later.
			const watch = this.#destinations.watchReconnect(hostId);
			if (watch !== null) {
				const outcome = await this.#reconnectWaits.wait({
					watch, hostRunId, waitMs: caller.waitMs, caller,
					judge: (restored) => this.#judgeRestored(restored, hostRunId),
				});
				if (typeof outcome === "string") return { kind: "not-sent", reason: outcome };
				lease = outcome;
				lane = this.#reviewSettingsLane(lease, hostRunId);
			}
		}
		if (typeof lane === "string") return { kind: "not-sent", reason: lane };
		if (lease === null) return TARGET_UNAVAILABLE;
		const bound = lease;
		if (!caller.holds()) return TARGET_UNAVAILABLE;
		if (caller.aborted()) return NOT_READY;
		const moved = this.#reviewSettingsLane(bound, hostRunId);
		if (typeof moved === "string") return { kind: "not-sent", reason: moved };
		const ticket = new RequestTicket<PeerReviewSettingsResult<Outcome>>();
		const sendOptions = ticket.submit({
			callerHolds: () => caller.holds(),
			current: () => !caller.aborted() && typeof this.#reviewSettingsLane(bound, hostRunId) !== "string",
			// The owner's opt-in is NOT part of this late check: a definite answer from the
			// still-current binding, `refused/policy` included, survives a newer Off
			// description that arrived first.
			answers: (result) => result.kind === "owner-result"
				&& (!operation.answerNeedsBinding || holdsCurrentRun(bound, hostRunId)),
		});
		let result: PeerReviewSettingsResult<Outcome>;
		try {
			result = await operation.submit(lane, request, sendOptions);
		} catch {
			// The raw lane never throws. Anything that escapes it establishes nothing.
			return ticket.fault();
		}
		return ticket.settle(result);
	}

	/**
	 * The lane one Review-settings request could be written on right now, or why there is
	 * none. The owner's last description for that exact run must be a positive On; absent,
	 * unknown, and Off are never eligible, and the owner re-reads its own opt-in anyway.
	 */
	#reviewSettingsLane(
		lease: DestinationLease | null,
		hostRunId: string,
	): RosterBridgeReviewSettingsViewer | PeerReviewSettingsNotSentReason {
		if (this.#isClosed()) return "not-ready";
		const viewer = lease?.viewer ?? null;
		if (lease === null || viewer === null || !lease.addressed() || !lease.connected()) return "target-unavailable";
		let lane: RosterBridgeReviewSettingsViewer | undefined;
		try {
			lane = viewer.reviewSettings;
		} catch {
			return "target-unavailable";
		}
		if (lane === undefined || lane.supported !== true) return "capability-unsupported";
		if (!holdsCurrentRun(lease, hostRunId)) return "target-unavailable";
		const facts = this.#reviewSettingsFacts(lease.view());
		return facts.supported && facts.enabled === true ? lane : "target-unavailable";
	}

	/**
	 * A restored connection without the lane, or whose owner already described itself Off,
	 * is an honest end, not something to sit open for. One that is not described yet is one
	 * publication short inside the very attempt being waited for.
	 */
	#judgeRestored(
		lease: DestinationLease,
		hostRunId: string,
	): "ready" | "pending" | PeerReviewSettingsNotSentReason {
		const lane = this.#reviewSettingsLane(lease, hostRunId);
		if (typeof lane !== "string") return "ready";
		const definite = lane === "capability-unsupported"
			|| this.#reviewSettingsFacts(lease.view()).enabled === false;
		return definite && holdsCurrentRun(lease, hostRunId) ? lane : "pending";
	}

	/**
	 * Recheck every reconnect wait. The coordinator calls this after each publication,
	 * which is the only signal a wait watches, and once when it closes.
	 */
	recheckReconnectWaits(): void {
		this.#reconnectWaits.recheck();
	}

	// ------------------------------------------------------- descriptive facts

	/**
	 * What one destination can be asked for right now, read live from its one metadata
	 * viewer: no capability list, name, catalog, or per-destination state is mirrored here.
	 * Each fact states what that owner acknowledged on this channel. Every request re-proves
	 * its own facts, and the owner decides.
	 */
	describe(view: DestinationView): PeerRequesterFacts {
		return Object.freeze({
			...(this.#savedViewer ? { saved: this.#savedFacts(view) } : {}),
			reviewSettings: this.#reviewSettingsFacts(view),
			renameSupported: this.#liveSupport(view, "supportsRename"),
			createSupported: this.#liveSupport(view, "supportsCreate"),
			createWorkspaceSupported: this.#createsWorkspace(view),
			cloneWorkspaceSupported: this.#clonesWorkspace(view),
			nativeCli: this.#nativeFacts(view),
			nativeNameSupported: this.#liveSupport(view, "supportsNativeName"),
		});
	}

	/** The viewer of a connected destination while this requester is open. */
	#liveViewer(view: DestinationView | null): RosterBridgeViewer | null {
		return view === null || this.#isClosed() || !view.connected ? null : view.viewer;
	}

	/** Support needs no current row or run: description and per-request fencing are separate. */
	#liveSupport(view: DestinationView | null, capability: Parameters<typeof supports>[1]): boolean {
		const viewer = this.#liveViewer(view);
		return viewer !== null && supports(viewer, capability);
	}

	#createsWorkspace(view: DestinationView | null): boolean {
		return this.#liveSupport(view, "supportsCreateWorkspace");
	}

	#clonesWorkspace(view: DestinationView | null): boolean {
		return this.#createsWorkspace(view) && this.#liveSupport(view, "supportsCloneWorkspace");
	}

	/**
	 * The live viewer and the run its CURRENT complete roster names, while the pin that
	 * vouches for the owner equals the key the channel proved. An empty roster is fine.
	 */
	#describedOwner(view: DestinationView): { readonly viewer: RosterBridgeViewer; readonly hostRunId: string } | null {
		const viewer = this.#liveViewer(view);
		const { roster, key, peerKey } = view;
		const { hostRunId } = roster;
		if (viewer === null || roster.state !== "current" || roster.rows === null || hostRunId === null) return null;
		return key !== null && peerKey !== null && peerKeysEqual(key, peerKey) ? { viewer, hostRunId } : null;
	}

	/** `deleteExposed` is the OWNER's described policy for the observed run; null is unknown. */
	#savedFacts(view: DestinationView): NonNullable<PeerUiHost["saved"]> {
		const unavailable = Object.freeze({ supported: false, deleteExposed: null });
		const owner = this.#describedOwner(view);
		if (owner === null) return unavailable;
		let policy: RosterBridgeSavedViewer["policy"];
		try {
			const { saved } = owner.viewer;
			if (saved === undefined || saved.supported !== true) return unavailable;
			policy = saved.policy;
		} catch {
			return unavailable;
		}
		const deleteExposed = policy !== undefined && policy.hostRunId === owner.hostRunId
			&& typeof policy.deleteExposed === "boolean" ? policy.deleteExposed : null;
		return Object.freeze({ supported: true, deleteExposed });
	}

	/** `enabled` is the OWNER's described opt-in for the observed run; null is unknown, never On. */
	#reviewSettingsFacts(view: DestinationView): PeerUiHostReviewSettings {
		const unavailable = Object.freeze({ supported: false, enabled: null });
		const owner = this.#describedOwner(view);
		if (owner === null) return unavailable;
		let policy: OwnerReviewSettingsPolicyState | undefined;
		try {
			const { reviewSettings } = owner.viewer;
			if (reviewSettings === undefined || reviewSettings.supported !== true) return unavailable;
			policy = reviewSettings.policy;
		} catch {
			return unavailable;
		}
		const enabled = policy !== undefined && policy.hostRunId === owner.hostRunId
			&& typeof policy.enabled === "boolean" ? policy.enabled : null;
		return Object.freeze({ supported: true, enabled });
	}

	/**
	 * Native targets mean something only beside the complete CURRENT observation that
	 * published them, so a reconnect, run replacement, or lost channel offers nothing. A
	 * catalog is `probed` only when this owner negotiated availability on THIS channel.
	 */
	#nativeFacts(view: DestinationView): NonNullable<PeerUiHost["nativeCli"]> {
		const unavailable = Object.freeze({
			supported: false,
			targets: Object.freeze<RemoteNativeCliTarget[]>([]),
			availability: "unknown" as const,
		});
		const viewer = this.#liveViewer(view);
		if (viewer === null || !supports(viewer, "supportsNative")) return unavailable;
		const { roster } = view;
		if (roster.state !== "current" || roster.rows === null || roster.hostRunId === null) return unavailable;
		const targets = copyNativeTargets(roster.nativeCliTargets);
		if (targets === null) return unavailable;
		return Object.freeze({
			supported: true,
			targets,
			availability: supports(viewer, "supportsNativeAvailability") ? "probed" as const : "unknown" as const,
		});
	}
}
