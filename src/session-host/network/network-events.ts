/**
 * Closed-vocabulary classification for the network lane's application events.
 *
 * Every function here maps a fixed code this lane already produces onto the
 * shared event reasons. Nothing accepts a message, label, address, or row, so
 * free-form peer text can never reach the log through this lane.
 */
import type { ApplicationEvent, ApplicationLevel } from "../application-events";
import type { SessionPeerResponse } from "../session-peer";
import type { PeerChannelClose } from "./channel";
import { isPeerTransportError, type PeerTransportErrorCode } from "./protocol";
import type { RosterBridgeStalenessReason, RosterBridgeViewerErrorCode } from "./roster-bridge-client";
import type { RosterBridgeErrorCode } from "./roster-bridge-protocol";

export type NetworkEventReason = NonNullable<ApplicationEvent["reason"]>;
export type NetworkEventOutcome = NonNullable<ApplicationEvent["outcome"]>;

const TRANSPORT_REASONS: Record<PeerTransportErrorCode, NetworkEventReason> = {
	ABORTED: "cancelled",
	APP_REFUSED: "rejected",
	APP_TIMEOUT: "timeout",
	CALLER_HANDLER_FAILED: "error",
	CHANNEL_CLOSED: "closed",
	CHANNEL_NOT_OPEN: "not-ready",
	CLIENT_LIMIT_REACHED: "entry-limit",
	CONSENT_LIMIT_REACHED: "entry-limit",
	HOST_CLOSED: "closed",
	IDENTITY_ENCODING_INVALID: "invalid",
	IDENTITY_KEY_MISMATCH: "invalid",
	INVALID_ARGUMENT: "invalid",
	LISTENER_BIND_FAILED: "unavailable",
	MESSAGE_TOO_LARGE: "oversized",
	OUTBOUND_QUEUE_FULL: "backpressure",
	PAIRING_DENIED: "rejected",
	PAIRING_FAILED: "failure",
	PAIRING_HANDSHAKE_COUNT_MISMATCH: "invalid",
	PAIRING_KEY_ECHO_MISMATCH: "invalid",
	PAIRING_RESPONSE_INVALID: "invalid",
	PAIRING_RESPONSE_TOO_LARGE: "oversized",
	PAIRING_TIMEOUT: "timeout",
	PEER_CERTIFICATE_INVALID: "invalid",
	PEER_CERTIFICATE_MISSING: "missing",
	PEER_KEY_APPROVER_FAILED: "error",
	PEER_KEY_CANCELLED: "cancelled",
	PEER_KEY_CHANGED: "identity-change",
	PEER_KEY_DECISION_INVALID: "invalid",
	PEER_KEY_MISMATCH: "identity-change",
	PEER_KEY_PROMPT_TIMEOUT: "timeout",
	PEER_KEY_REJECTED: "rejected",
	SEND_FAILED: "write-failed",
	TLS_CONNECTION_CLOSED: "transport",
	TLS_HANDSHAKE_FAILED: "transport",
	TLS_HANDSHAKE_TIMEOUT: "timeout",
	TLS_SESSION_RESUMED: "invalid",
	TRUST_STORE_FAILED: "storage",
	UNSUPPORTED_KEY_TYPE: "unsupported",
};

export function transportFailureReason(error: unknown): NetworkEventReason {
	return isPeerTransportError(error) ? TRANSPORT_REASONS[error.code] : "error";
}

/** Only the numeric close code is read; the remote's reason text is ignored. */
export function channelCloseReason(info: PeerChannelClose | undefined): NetworkEventReason {
	switch (info?.code) {
		case 1000: return "closed";
		case 1001:
		case 1005: return "peer-closed";
		case 1006: return "transport";
		case 1008: return "rejected";
		case 1009: return "oversized";
		case 1011: return "error";
		default: return "other";
	}
}

const STALENESS_REASONS: Record<RosterBridgeStalenessReason, NetworkEventReason> = {
	subscribing: "not-ready",
	"handshake-refused": "rejected",
	"handshake-timeout": "timeout",
	"source-unavailable": "unavailable",
	"authorization-refused": "rejected",
	"run-changed": "replaced",
	"transfer-failed": "incomplete",
	"revision-regression": "superseded",
	"protocol-violation": "invalid",
	"channel-closed": "disconnected",
	// While its channel is live, this side stops a subscription only to refresh it.
	stopped: "refresh",
	"owner-error": "error",
};

export function stalenessReason(reason: RosterBridgeStalenessReason | null): NetworkEventReason {
	return reason === null ? "other" : STALENESS_REASONS[reason];
}

const VIEWER_REASONS: Record<RosterBridgeViewerErrorCode, NetworkEventReason> = {
	stopped: "closed",
	refused: "rejected",
	timeout: "timeout",
	"send-failed": "write-failed",
	"transfer-failed": "incomplete",
	"protocol-violation": "invalid",
	"channel-closed": "disconnected",
	"already-subscribed": "not-ready",
	"not-ready": "not-ready",
};

export function viewerFailureReason(code: RosterBridgeViewerErrorCode): NetworkEventReason {
	return VIEWER_REASONS[code];
}

const OWNER_REASONS: Record<RosterBridgeErrorCode, NetworkEventReason> = {
	bad_frame: "invalid",
	unsupported_version: "unsupported",
	missing_capability: "unsupported",
	not_authorized: "rejected",
	unavailable: "unavailable",
	row_unrepresentable: "invalid",
	snapshot_too_large: "oversized",
	run_changed: "replaced",
	protocol_violation: "invalid",
	too_many_subscriptions: "entry-limit",
	send_failed: "write-failed",
};

export function ownerFailureReason(code: RosterBridgeErrorCode): NetworkEventReason {
	return OWNER_REASONS[code];
}

/**
 * Both ends classify one snapshot by the same facts: the first one of a
 * subscription and any change in the number of sessions are lifecycle evidence;
 * an ordinary status refresh is debug detail. The host promotes slow events.
 */
export function propagationLevel(first: boolean, countChanged: boolean): {
	readonly level: ApplicationLevel;
	readonly reason: NetworkEventReason;
} {
	return {
		level: first || countChanged ? "info" : "debug",
		reason: first ? "snapshot" : "propagation",
	};
}

/** What a hub returned to the sender of one relayed session message. */
export function relayedSendOutcome(response: SessionPeerResponse): NetworkEventOutcome {
	if (response.type !== "send" && response.type !== "error") return "unknown";
	switch (response.result) {
		case "accepted": return "accepted";
		case "claude_inbox_delivered": return "delivered";
		case "unavailable": return "unavailable";
		case "refused": return "rejected";
		case "unknown": return "unknown";
	}
}
