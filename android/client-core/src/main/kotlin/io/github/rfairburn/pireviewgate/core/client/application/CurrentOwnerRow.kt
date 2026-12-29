package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.HostUiState
import io.github.rfairburn.pireviewgate.core.client.ui.RosterFreshness
import io.github.rfairburn.pireviewgate.core.client.ui.SessionActionTarget
import io.github.rfairburn.pireviewgate.core.client.ui.SessionUiState

/** The first shared owner-row check that failed, in the order [currentOwnerRow] runs them. */
internal enum class OwnerRowRefusal {
    HOST_ABSENT,
    DISCONNECTED,
    CAPABILITY_UNSUPPORTED,
    ROSTER_NOT_CURRENT,
    RUN_CHANGED,
    ROW_MISSING,
    STALE,
}

/**
 * The ordered owner-row proof shared by the row fences.
 *
 * It returns the first row with [target]'s stable (host, owner run, row) triple, or
 * hands only the first failed check to [refuse], which must leave the caller. The
 * order is part of the contract: a disconnected host with a stale row refuses as
 * disconnected. [SessionActionTarget.rosterRevision] and
 * [SessionActionTarget.drawnTitle] are never consulted. Every one of [capabilities]
 * is required, and checks specific to one operation stay in that operation's fence.
 */
internal inline fun currentOwnerRow(
    host: HostUiState?,
    target: SessionActionTarget,
    vararg capabilities: String,
    refuse: (OwnerRowRefusal) -> Nothing,
): SessionUiState {
    if (host == null || host.host.id != target.hostId) refuse(OwnerRowRefusal.HOST_ABSENT)
    if (host.connection != HostConnectionState.CONNECTED) refuse(OwnerRowRefusal.DISCONNECTED)
    if (!capabilities.all { host.capabilities.supports(it) }) refuse(OwnerRowRefusal.CAPABILITY_UNSUPPORTED)
    val roster = host.roster
    if (roster == null || roster.freshness != RosterFreshness.CURRENT) refuse(OwnerRowRefusal.ROSTER_NOT_CURRENT)
    if (roster.hostRunId != target.hostRunId) refuse(OwnerRowRefusal.RUN_CHANGED)
    val row = roster.rows.firstOrNull {
        it.hostId == target.hostId && it.hostRunId == target.hostRunId && it.rowId == target.rowId
    } ?: refuse(OwnerRowRefusal.ROW_MISSING)
    if (row.stale) refuse(OwnerRowRefusal.STALE)
    return row
}
