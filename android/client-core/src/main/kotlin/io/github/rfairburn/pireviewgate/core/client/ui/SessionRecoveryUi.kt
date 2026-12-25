package io.github.rfairburn.pireviewgate.core.client.ui

import io.github.rfairburn.pireviewgate.core.client.roster.RosterNotSentReason
import io.github.rfairburn.pireviewgate.core.client.roster.RosterOwnerOutcome
import io.github.rfairburn.pireviewgate.core.client.roster.RosterRequestResult
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerRecoverFacts
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteRecovery
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire

/** How one Resume/Retry tap ended (#922). None of these changes a row. */
public enum class SessionRecoveryOutcome {
    /** The owner opened the exact conversation again. */
    REOPENED,

    /** The owner tried and it did not reopen; the row was kept. */
    FAILED,

    /** The owner attempted nothing. */
    REFUSED,

    /** An attempt for this row was already running. */
    BUSY,

    /** The request may have been written and no result is established. Never re-sent. */
    UNKNOWN,

    /** The tapped row is no longer the one offered, so nothing was sent. */
    STALE,

    /** The request could not be sent for another local reason. */
    NOT_SENT,
    ;

    public companion object {
        /** The outcome of one settled `recover` request. */
        public fun of(result: RosterRequestResult): SessionRecoveryOutcome = when (result) {
            RosterRequestResult.Unknown -> UNKNOWN
            is RosterRequestResult.NotSent -> of(result.reason)
            is RosterRequestResult.OwnerResult -> when ((result.outcome as? RosterOwnerOutcome.Recover)?.facts) {
                is OwnerRecoverFacts.Reopened -> REOPENED
                OwnerRecoverFacts.Failed -> FAILED
                OwnerRecoverFacts.Refused -> REFUSED
                OwnerRecoverFacts.Busy -> BUSY
                OwnerRecoverFacts.Unknown, null -> UNKNOWN
            }
        }

        /** The outcome of a request refused before any write. */
        public fun of(reason: RosterNotSentReason): SessionRecoveryOutcome = when (reason) {
            RosterNotSentReason.TARGET_UNAVAILABLE -> STALE
            RosterNotSentReason.BUSY -> BUSY
            else -> NOT_SENT
        }
    }
}

/** The last recovery outcome, with the title the tapped card drew. */
public data class SessionRecoveryNotice(
    public val title: String,
    public val outcome: SessionRecoveryOutcome,
)

/**
 * What the session list shows about Resume/Retry beyond the owner's rows.
 *
 * [pending] names the rows whose request has not settled, with the action that was
 * tapped. It disables and labels that action only; it never adds, removes, or edits a row.
 */
public data class SessionRecoveryUiState(
    public val pending: Map<SessionRowKey, RemoteRecovery> = emptyMap(),
    public val notice: SessionRecoveryNotice? = null,
) {
    public companion object {
        public val NONE: SessionRecoveryUiState = SessionRecoveryUiState()
    }
}

/** The one recovery action a card draws. */
public data class SessionCardRecovery(
    public val recovery: RemoteRecovery,
    public val inProgress: Boolean,
)

/**
 * The recovery action [row]'s card draws, or `null` for none.
 *
 * It needs a current row on a connected host that acknowledged the capability, and
 * either the owner's own `recovery` word or this row's unsettled request. Nothing is
 * inferred from a lifecycle, label, backend, or error text.
 */
public fun sessionCardRecovery(
    row: SessionUiState,
    host: HostUiState?,
    state: SessionRecoveryUiState,
): SessionCardRecovery? {
    if (host == null || row.stale || host.connection != HostConnectionState.CONNECTED ||
        host.roster?.freshness != RosterFreshness.CURRENT ||
        !host.capabilities.supports(RosterWire.RECOVER_CAPABILITY)
    ) {
        return null
    }
    state.pending[SessionRowKey.of(row)]?.let { return SessionCardRecovery(it, inProgress = true) }
    return row.metadata.recovery?.let { SessionCardRecovery(it, inProgress = false) }
}
