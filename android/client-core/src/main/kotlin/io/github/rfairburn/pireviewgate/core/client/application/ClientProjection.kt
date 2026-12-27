package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.connection.*
import io.github.rfairburn.pireviewgate.core.client.roster.*
import io.github.rfairburn.pireviewgate.core.client.runtime.*
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.*
import io.github.rfairburn.pireviewgate.core.presentation.RemotePresentationObservedRow

/** Retains the last COMPLETE observation across channel replacement, not partial transfers. */
class ClientProjection {
    private val retained = mutableMapOf<HostId, Observation>()

    /** One complete projection with whether ITS channel could report a row's backend. */
    private class Observation(val projection: RosterProjection, val backendReported: Boolean)

    /**
     * [hosts], split by ownership: saved aliases of an origin another saved alias
     * owns are [OwnedHosts.secondary], kept for Hosts-screen address management
     * only and never presented as session, Saved, create, or terminal owners.
     */
    fun ownedHosts(registry: ConnectionRegistrySnapshot, runtime: ClientRuntimeState): OwnedHosts {
        val projected = hosts(registry, runtime)
        val secondaryIds = registry.hosts.filterNot { it.preferredOwner }.mapTo(HashSet()) { it.hostId }
        val (secondary, owners) = projected.partition { it.host.id in secondaryIds }
        return OwnedHosts(owners, secondary, projected)
    }

    fun hosts(registry: ConnectionRegistrySnapshot, runtime: ClientRuntimeState): List<HostUiState> {
        retained.keys.retainAll(registry.hosts.map { it.hostId }.toSet())
        return registry.hosts.map { connection ->
            val lane = runtime.hosts.firstOrNull {
                it.hostId == connection.hostId && it.connectionGeneration == connection.generation
            }
            val roster = lane?.roster
            val received = roster?.projection?.takeIf { it.state != RosterProjectionState.EMPTY }
            if (roster != null && received != null) {
                retained[connection.hostId] = Observation(received, roster.supportsNative)
            }
            val observation = retained[connection.hostId]
            val complete = observation?.projection
            val current = received?.state == RosterProjectionState.CURRENT &&
                lane?.lane == HostLanePhase.ATTACHED && connection.phase == HostConnectionPhase.CONNECTED
            val snapshot = observation?.let { observed ->
                val projection = observed.projection
                val run = projection.hostRunId ?: return@let null
                val revision = projection.revision ?: return@let null
                RosterSnapshot(
                    if (current) RosterFreshness.CURRENT else RosterFreshness.STALE,
                    run, revision,
                    projection.rows.map { metadata ->
                        SessionUiState(connection.hostId, connection.label, run, !current, revision, metadata,
                            backendReported = observed.backendReported)
                    },
                    hostObservation = projection.hostObservation,
                )
            }
            fun state(phase: HostConnectionPhase) = when (phase) {
                HostConnectionPhase.NEVER, HostConnectionPhase.DISCONNECTED -> HostConnectionState.DISCONNECTED
                HostConnectionPhase.CONNECTING -> HostConnectionState.CONNECTING
                HostConnectionPhase.PAIRING -> HostConnectionState.PAIRING
                HostConnectionPhase.RETRYING -> HostConnectionState.RETRYING
                HostConnectionPhase.CONNECTED -> HostConnectionState.CONNECTED
                HostConnectionPhase.ERROR -> HostConnectionState.ERROR
            }
            HostUiState(
                host = HostEntryIdentity(connection.hostId, HostLabel.parse(connection.label), connection.endpoint,
                    connection.previouslyConnected, connection.reconnectSuppressed),
                relay = connection.relay?.let { HostRelayUi(it.viaLabel, it.originFingerprint) },
                directConnection = connection.directPhase?.let(::state),
                connection = when (connection.phase) {
                    HostConnectionPhase.NEVER, HostConnectionPhase.DISCONNECTED -> HostConnectionState.DISCONNECTED
                    HostConnectionPhase.CONNECTING -> HostConnectionState.CONNECTING
                    HostConnectionPhase.PAIRING -> HostConnectionState.PAIRING
                    HostConnectionPhase.RETRYING -> HostConnectionState.RETRYING
                    HostConnectionPhase.CONNECTED -> HostConnectionState.CONNECTED
                    HostConnectionPhase.ERROR -> HostConnectionState.ERROR
                },
                roster = snapshot,
                capabilities = HostCapabilities(
                    negotiated = roster != null && roster.phase != RosterClientPhase.AWAITING_ACK &&
                        roster.phase != RosterClientPhase.FAILED && roster.phase != RosterClientPhase.DETACHED,
                    minor = roster?.takeIf {
                        it.phase != RosterClientPhase.AWAITING_ACK && it.phase != RosterClientPhase.FAILED &&
                            it.phase != RosterClientPhase.DETACHED
                    }?.minor,
                    close = capability(roster, roster?.supportsClose),
                    create = capability(roster, roster?.supportsCreate),
                    saved = capability(roster, roster?.supportsSaved),
                    rename = capability(roster, roster?.supportsRename),
                    rosterSlot = capability(roster, roster?.supportsRosterSlot),
                    native = capability(roster, roster?.supportsNative),
                    nativeName = capability(roster, roster?.supportsNativeName),
                    nativeAvailability = capability(roster, roster?.supportsNativeAvailability),
                    createWorkspace = capability(roster, roster?.supportsCreateWorkspace),
                    cloneWorkspace = capability(roster, roster?.supportsCloneWorkspace),
                    recover = capability(roster, roster?.supportsRecover),
                    hostObservation = capability(roster, roster?.supportsHostObservation),
                ),
                // A catalog is offered only with the CURRENT snapshot it committed
                // with. Retained/STALE rows never carry a selectable provider.
                nativeCliTargets = complete?.nativeCliTargets?.takeIf { current },
                nativeCatalogScope = complete?.nativeCatalogScope?.takeIf { current },
                savedPolicy = when (roster?.savedPolicy?.deleteExposed) {
                    true -> SavedPolicyStatus.EXPOSED
                    false -> SavedPolicyStatus.OFF
                    null -> SavedPolicyStatus.UNKNOWN
                },
                serverFingerprint = connection.peerFingerprint,
                noticeText = listOfNotNull(
                    connection.reason.takeUnless { it == HostConnectionReason.NONE }?.name,
                    registry.notice?.takeIf { it.hostId == null || it.hostId == connection.hostId }?.reason?.name,
                ).joinToString(" · ").takeIf { it.isNotEmpty() },
            )
        }
    }

    private fun capability(roster: RosterClientState?, supported: Boolean?): CapabilityStatus = when {
        roster == null || roster.phase == RosterClientPhase.AWAITING_ACK ||
            roster.phase == RosterClientPhase.FAILED || roster.phase == RosterClientPhase.DETACHED -> CapabilityStatus.UNKNOWN
        supported == true -> CapabilityStatus.SUPPORTED
        else -> CapabilityStatus.UNSUPPORTED
    }
}

fun List<HostUiState>.presentationRows(): List<RemotePresentationObservedRow> = flatMap { host ->
    host.rows.map { RemotePresentationObservedRow(it.hostId, it.hostRunId, it.rowId, it.metadata.rosterSlotId) }
}

/** Exact event key; a delayed old-channel settlement cannot settle a replacement operation. */
data class OperationKey(val hostId: HostId, val channelGeneration: Long, val kind: RosterOperationKind, val requestId: String)

/** Admission may return AFTER settlement. Keep only bounded, in-flight correlation. */
class OperationCorrelation<T : Any>(private val capacity: Int = 128) {
    private val accepted = LinkedHashMap<OperationKey, T>()
    private val early = LinkedHashMap<OperationKey, RosterClientEvent.OperationSettled>()
    private val admitting = mutableMapOf<Pair<HostId, Long>, Int>()
    fun begin(hostId: HostId, generation: Long) {
        val key = hostId to generation
        admitting[key] = (admitting[key] ?: 0) + 1
    }
    fun accept(key: OperationKey, value: T): Pair<T, RosterClientEvent.OperationSettled>? {
        val event = early.remove(key)
        if (event != null) return value to event
        check(accepted.size < capacity) { "operation correlation capacity exceeded" }
        accepted[key] = value
        return null
    }
    fun end(hostId: HostId, generation: Long) {
        val key = hostId to generation
        val left = (admitting[key] ?: 1) - 1
        if (left <= 0) {
            admitting.remove(key)
            early.keys.removeAll { it.hostId == hostId && it.channelGeneration == generation }
        } else admitting[key] = left
    }
    /** True while any operation on this exact host channel is admitting or awaiting settlement. */
    fun inFlight(hostId: HostId, generation: Long): Boolean =
        (admitting[hostId to generation] ?: 0) > 0 ||
            accepted.keys.any { it.hostId == hostId && it.channelGeneration == generation }
    fun settle(key: OperationKey, event: RosterClientEvent.OperationSettled): Pair<T, RosterClientEvent.OperationSettled>? {
        accepted.remove(key)?.let { return it to event }
        if ((admitting[key.hostId to key.channelGeneration] ?: 0) > 0) {
            check(early.size < capacity) { "early settlement capacity exceeded" }
            early[key] = event
        }
        return null
    }
}

/** Projected hosts split into origin owners and secondary saved aliases. */
data class OwnedHosts(
    val owners: List<HostUiState>,
    val secondary: List<HostUiState>,
    /** Every projected host in projection order: owners and secondary aliases. */
    val all: List<HostUiState>,
)
