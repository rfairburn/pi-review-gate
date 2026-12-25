/**
 * Owner-side recovery of one saved session row (#922).
 *
 * A viewer names one row of one exact owner run. The owner alone decides whether
 * that row's own saved conversation can be reopened in its own roster slot, and
 * does it. The wire never carries a conversation id, path, reason, or error.
 */

/**
 * What the owner confirms a row can do now: `resume` a session that stopped, or
 * `retry` one whose exact saved conversation was not restored.
 */
export type SavedRowRecovery = "resume" | "retry";

export function isSavedRowRecovery(value: unknown): value is SavedRowRecovery {
	return value === "resume" || value === "retry";
}

export interface OwnerRecoverRequest {
	/** Exact owner run id the request was authorized against. */
	readonly hostRunId: string;
	/** Exact row id within that run's current inventory. */
	readonly rowId: string;
}

/**
 * The fixed facts one recovery established. Every kind but `reopened` and
 * `unknown` means the slot and its saved identity were kept.
 */
export type OwnerRecoverFacts
	/** The exact saved conversation is open again in the same slot, as this row. */
	= { readonly kind: "reopened"; readonly rowId: string }
	/** An attempt ran, but the saved conversation was not reopened. */
	| { readonly kind: "failed" }
	/** Nothing was started: the row or its saved conversation did not qualify. */
	| { readonly kind: "refused" }
	/** This row already has a recovery or a stop in flight. */
	| { readonly kind: "busy" }
	/** The outcome could not be observed. It is never repeated automatically. */
	| { readonly kind: "unknown" };

/**
 * The one owner-side provider. `stillAuthorized` is the transport's re-proof of
 * the requester's identity and grant, checked again just before anything changes.
 */
export type OwnerRecoverHandler = (
	request: OwnerRecoverRequest,
	stillAuthorized: () => boolean,
) => Promise<OwnerRecoverFacts>;

/** Runtime guard for one reported fact: exactly the fixed fields, nothing else. */
export function isOwnerRecoverFacts(value: unknown): value is OwnerRecoverFacts {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	if (record.kind === "reopened") {
		return keys.length === 2 && typeof record.rowId === "string" && record.rowId.length > 0;
	}
	return keys.length === 1
		&& (record.kind === "failed" || record.kind === "refused" || record.kind === "busy" || record.kind === "unknown");
}

/** One deliberate Resume or Retry of one row a saved destination last reported. */
export interface PeerRecoverTarget extends OwnerRecoverRequest {
	/** Local saved-destination handle; never sent on the wire. */
	readonly hostId: string;
}

/** Fixed reasons a request was positively never handed to the transport. */
export type PeerRecoverNotSentReason =
	| "capability-unsupported"
	| "not-ready"
	| "invalid-request"
	| "target-unavailable"
	| "busy"
	| "row-limit";

/**
 * `unknown` covers a timeout, a lost channel, and a replaced destination: the
 * owner may have reopened the row, so the request is never replayed.
 */
export type PeerRecoverResult =
	| { readonly kind: "owner-result"; readonly facts: OwnerRecoverFacts }
	| { readonly kind: "not-sent"; readonly reason: PeerRecoverNotSentReason }
	| { readonly kind: "unknown" };

export interface PeerRecoverController {
	recoverSession(target: PeerRecoverTarget): Promise<PeerRecoverResult>;
}
