package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.HostUiState
import io.github.rfairburn.pireviewgate.core.client.ui.RosterFreshness
import io.github.rfairburn.pireviewgate.core.client.ui.SessionActionTarget
import io.github.rfairburn.pireviewgate.core.client.ui.SessionRecoveryNotice
import io.github.rfairburn.pireviewgate.core.client.ui.SessionRecoveryOutcome
import io.github.rfairburn.pireviewgate.core.client.ui.SessionRecoveryUiState
import io.github.rfairburn.pireviewgate.core.client.ui.SessionRowKey
import io.github.rfairburn.pireviewgate.core.client.ui.SessionUiState
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteRecovery
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire

/** Why one Resume/Retry target is not admissible against the current owner view. */
enum class RecoverRowRefusal {
    HOST_ABSENT,
    DISCONNECTED,
    CAPABILITY_UNSUPPORTED,
    ROSTER_NOT_CURRENT,
    RUN_CHANGED,
    ROW_MISSING,
    STALE,

    /** The row is current, but its owner no longer offers recovery on it. */
    NOT_OFFERED,
}

/** Recover-specific admission of one exact owner row. */
sealed interface RecoverRowAdmission {
    data class Admitted(val row: SessionUiState, val recovery: RemoteRecovery) : RecoverRowAdmission

    data class Refused(val reason: RecoverRowRefusal) : RecoverRowAdmission
}

/**
 * Recover-only row admission (#922).
 *
 * Like [CloseRowFence], the identity is the stable (host, owner run, row) triple, so
 * an ordinary revision or title refresh does not make a tap stale. Unlike Close, the
 * row must also still carry the owner's own offer.
 */
object RecoverRowFence {
    fun current(host: HostUiState?, target: SessionActionTarget): RecoverRowAdmission {
        if (host == null || host.host.id != target.hostId) return refused(RecoverRowRefusal.HOST_ABSENT)
        if (host.connection != HostConnectionState.CONNECTED) return refused(RecoverRowRefusal.DISCONNECTED)
        if (!host.capabilities.supports(RosterWire.RECOVER_CAPABILITY)) {
            return refused(RecoverRowRefusal.CAPABILITY_UNSUPPORTED)
        }
        val roster = host.roster
        if (roster == null || roster.freshness != RosterFreshness.CURRENT) {
            return refused(RecoverRowRefusal.ROSTER_NOT_CURRENT)
        }
        if (roster.hostRunId != target.hostRunId) return refused(RecoverRowRefusal.RUN_CHANGED)
        val row = roster.rows.firstOrNull {
            it.hostId == target.hostId && it.hostRunId == target.hostRunId && it.rowId == target.rowId
        } ?: return refused(RecoverRowRefusal.ROW_MISSING)
        if (row.stale) return refused(RecoverRowRefusal.STALE)
        val recovery = row.metadata.recovery ?: return refused(RecoverRowRefusal.NOT_OFFERED)
        return RecoverRowAdmission.Admitted(row, recovery)
    }

    private fun refused(reason: RecoverRowRefusal) = RecoverRowAdmission.Refused(reason)
}

/**
 * The viewer's own record of Resume/Retry taps: which rows are unsettled, and how the
 * last one ended. It holds no row and sends nothing. Confined to its caller's thread.
 */
class SessionRecoveryTracker {
    var state: SessionRecoveryUiState = SessionRecoveryUiState.NONE
        private set

    /** Claim one row's single in-flight request, or `false` when it already has one. */
    fun begin(key: SessionRowKey, recovery: RemoteRecovery): Boolean {
        if (key in state.pending) return false
        state = SessionRecoveryUiState(state.pending + (key to recovery), notice = null)
        return true
    }

    /** End one row's request with exactly one outcome. An unknown or repeated end is ignored. */
    fun settle(key: SessionRowKey, title: String, outcome: SessionRecoveryOutcome) {
        if (key !in state.pending) return
        state = SessionRecoveryUiState(state.pending - key, SessionRecoveryNotice(title, outcome))
    }

    /** Say that a stale tap sent nothing. */
    fun stale(title: String) {
        state = state.copy(notice = SessionRecoveryNotice(title, SessionRecoveryOutcome.STALE))
    }

    fun dismissNotice() {
        if (state.notice != null) state = state.copy(notice = null)
    }
}
