package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientEvent
import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientPhase
import io.github.rfairburn.pireviewgate.core.client.runtime.ClientRuntime
import io.github.rfairburn.pireviewgate.core.client.runtime.ClientRuntimeEvent
import io.github.rfairburn.pireviewgate.core.client.runtime.HostLanePhase
import io.github.rfairburn.pireviewgate.core.client.runtime.RosterSubscriptionAdmission
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.HostUiState
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * One explicit resync of a host's existing observation lane.
 *
 * The runtime deliberately does not resubscribe after a resync. This helper finishes
 * only the retirement it requested, on the same channel generation, and then hands
 * control back to the ordinary snapshot projection. There is no timer, retry, poll,
 * or independent observation store.
 */
class HostObservationRefresh(
    private val runtime: ClientRuntime,
    private val scope: CoroutineScope,
) {
    enum class Outcome { STARTED, NOT_ELIGIBLE, BUSY, ALREADY_REFRESHING }

    private class Pending(val generation: Long) {
        var retiringId: String? = null
        var observed: Pair<String, Boolean>? = null
    }

    private val pending = mutableMapOf<HostId, Pending>()

    @Synchronized
    fun request(host: HostUiState?, connectionGeneration: Long?, callerBusy: Boolean): Outcome {
        if (host == null || connectionGeneration == null) return Outcome.NOT_ELIGIBLE
        val hostId = host.host.id
        if (host.connection != HostConnectionState.CONNECTED ||
            !host.capabilities.supports(RosterWire.HOST_OBSERVATION_CAPABILITY)
        ) return Outcome.NOT_ELIGIBLE
        val lane = runtime.hostState(hostId) ?: return Outcome.NOT_ELIGIBLE
        val roster = lane.roster
        if (lane.connectionGeneration != connectionGeneration || lane.lane != HostLanePhase.ATTACHED ||
            roster.phase != RosterClientPhase.SUBSCRIBED || roster.subscriptionId == null ||
            !roster.supportsHostObservation
        ) return Outcome.NOT_ELIGIBLE
        val outstanding = pending[hostId]
        if (outstanding != null) {
            if (outstanding.generation == connectionGeneration) return Outcome.ALREADY_REFRESHING
            pending.remove(hostId)
        }
        if (callerBusy || roster.pending.isNotEmpty() || roster.inFlightTransfer != null ||
            roster.retiringSubscriptionId != null || roster.stopRequested ||
            roster.savedOwnership != null || roster.armedCloseConfirmationRows.isNotEmpty()
        ) return Outcome.BUSY
        val record = Pending(connectionGeneration)
        pending[hostId] = record
        scope.launch { admitted(hostId, record, runtime.resyncRoster(hostId)) }
        return Outcome.STARTED
    }

    @Synchronized
    fun observe(event: ClientRuntimeEvent) {
        when (event) {
            is ClientRuntimeEvent.Roster -> {
                val record = pending[event.hostId] ?: return
                if (record.generation != event.connectionGeneration) {
                    if (event.connectionGeneration > record.generation) pending.remove(event.hostId)
                    return
                }
                val retired = event.event as? RosterClientEvent.SubscriptionRetired ?: return
                when (record.retiringId) {
                    retired.subscriptionId -> finish(event.hostId, record, retired.acknowledged)
                    null -> record.observed = retired.subscriptionId to retired.acknowledged
                    else -> Unit
                }
            }
            is ClientRuntimeEvent.HostDetached -> {
                if (pending[event.hostId]?.generation == event.connectionGeneration) pending.remove(event.hostId)
            }
            is ClientRuntimeEvent.HostAttached -> {
                val record = pending[event.hostId] ?: return
                if (event.connectionGeneration != record.generation) pending.remove(event.hostId)
            }
            else -> Unit
        }
    }

    @Synchronized
    fun isRefreshing(hostId: HostId): Boolean = pending.containsKey(hostId)

    @Synchronized
    private fun admitted(hostId: HostId, record: Pending, admission: RosterSubscriptionAdmission) {
        if (pending[hostId] !== record) return
        val retiring = when (admission) {
            is RosterSubscriptionAdmission.RetirementRequested -> admission.subscriptionId
            is RosterSubscriptionAdmission.RetirementJoined -> admission.subscriptionId
            else -> null
        }
        if (retiring == null) {
            pending.remove(hostId)
            return
        }
        record.retiringId = retiring
        val observed = record.observed
        if (observed != null && observed.first == retiring) finish(hostId, record, observed.second)
    }

    private fun finish(hostId: HostId, record: Pending, acknowledged: Boolean) {
        if (pending[hostId] !== record) return
        pending.remove(hostId)
        if (!acknowledged) return
        scope.launch {
            if (runtime.hostState(hostId)?.connectionGeneration == record.generation) {
                runtime.subscribeRoster(hostId)
            }
        }
    }
}
