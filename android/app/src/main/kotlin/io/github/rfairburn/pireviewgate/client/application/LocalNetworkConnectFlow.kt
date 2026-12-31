package io.github.rfairburn.pireviewgate.client.application

import io.github.rfairburn.pireviewgate.ClientActivity
import io.github.rfairburn.pireviewgate.core.client.application.AcceptedAddressEdit
import io.github.rfairburn.pireviewgate.core.client.application.HostCommandSequencer
import io.github.rfairburn.pireviewgate.core.client.connection.*
import io.github.rfairburn.pireviewgate.core.client.roster.RosterUiProof
import io.github.rfairburn.pireviewgate.core.hosts.Endpoint
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.permissions.*
import io.github.rfairburn.pireviewgate.permissions.AndroidLocalNetworkPermissionProbe
import kotlinx.coroutines.flow.*
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * One window's explicit connect gesture, from tap through permission to dispatch.
 *
 * The window keeps ownership of [windowEpoch], its closed/attached state and its lifecycle
 * binding; the callbacks read those live, on Main only. The dispatch proof runs on IO and
 * reads only the atomic publication, the atomic epoch and immutable registry snapshots.
 */
internal class LocalNetworkConnectFlow(
    private val activity: ClientActivity,
    private val app: ClientApplicationController,
    private val windowEpoch: AtomicLong,
    private val isWindowCurrent: () -> Boolean,
    private val refreshBinding: () -> Unit,
    private val retireTerminal: () -> Unit,
) {
    private val gate = LocalNetworkPermissionGate(AndroidLocalNetworkPermissionProbe(activity))
    private var connectToken: LocalNetworkRequestToken? = null
    // A launched system prompt outlives cancelConnect; only a permission result clears these.
    private var requestId: Long? = null
    private var launchedToken: LocalNetworkRequestToken? = null
    private var connectGeneration = 0L
    private var connectEpoch = 0L
    private var editedConnectGeneration: Long? = null
    private val rationale = MutableStateFlow<LocalNetworkRequestToken?>(null)
    val permissionRationale = rationale.asStateFlow()

    fun enterForeground() { gate.enterForeground() }
    fun leaveForeground() { gate.leaveForeground() }

    fun permissionObservation(): LocalNetworkPermissionObservation = gate.refresh()
    fun catalogChanged(snapshot: ConnectionRegistrySnapshot) {
        val token = connectToken ?: return
        val host = snapshot.hosts.firstOrNull { it.hostId == token.hostId }
        if (host == null || host.endpoint != token.endpoint || !snapshot.foreground ||
            (editedConnectGeneration != null && host.generation != editedConnectGeneration)) cancelConnect()
    }
    fun connect(hostId: HostId) {
        if (!isWindowCurrent() || !app.platform.registry.snapshot.value.foreground || !activity.hasWindowFocus()) return
        val host = app.platform.registry.snapshot.value.hosts.firstOrNull { it.hostId == hostId } ?: return
        // A relay-only origin has no address to dial.
        val endpoint = host.endpoint ?: return
        beginConnect(hostId, endpoint)
    }
    /**
     * Only the controller's still-drawn accepted combined gesture can call this.
     * A Material dialog, unlike a host-row tap, owns focus itself; do not pretend
     * the Activity has focus or mint a host-row proof after closing that dialog.
     */
    fun connectEditedAddress(target: AcceptedAddressEdit.Reconnect): Boolean {
        val snapshot = app.platform.registry.snapshot.value
        val host = snapshot.hosts.firstOrNull { it.hostId == target.hostId }
        if (!isWindowCurrent() || !snapshot.foreground || host == null || host.endpoint != target.endpoint ||
            host.generation != target.connectionGeneration || !target.consume()) return false
        beginConnect(target.hostId, target.endpoint, target.connectionGeneration)
        return true
    }
    private fun beginConnect(hostId: HostId, endpoint: Endpoint, generation: Long? = null) {
        cancelConnect()
        editedConnectGeneration = generation
        val token = LocalNetworkRequestToken(hostId, endpoint, ++connectGeneration)
        connectToken = token
        connectEpoch = windowEpoch.get()
        val observation = gate.refresh()
        if (!app.platform.requiresLocalNetworkGrant(endpoint) || !observation.needsPermission) {
            continueConnect(token)
        } else if (observation.shouldShowRationale) {
            rationale.value = token
            retireTerminal()
            app.runtime.setTerminalInputCoverage(false)
        } else launchPermission(token)
        app.refreshPermission()
    }
    fun continueRationale(token: LocalNetworkRequestToken) {
        if (rationale.value != token || !isConnectCurrent(token)) return
        rationale.value = null
        launchPermission(token)
    }
    private fun launchPermission(token: LocalNetworkRequestToken) {
        if (!isConnectCurrent(token)) return
        if (requestId != null) { app.report("A system permission request is still pending"); cancelConnect(); return }
        when (val start = gate.prepareRequest(token)) {
            is LocalNetworkRequestStart.Accepted -> {
                requestId = start.request.requestId
                launchedToken = start.request.token
                activity.launchLocalNetworkPermission()
            }
            is LocalNetworkRequestStart.Rejected -> {
                if (start.reason == LocalNetworkRequestRejectionReason.PERMISSION_ALREADY_GRANTED ||
                    start.reason == LocalNetworkRequestRejectionReason.PERMISSION_NOT_REQUIRED) continueConnect(token)
                else { cancelConnect(); app.report("Local network permission request not started: ${start.reason.name}") }
            }
        }
    }
    fun permissionResult(granted: Boolean) {
        val id = requestId
        val launched = launchedToken
        requestId = null
        launchedToken = null
        refreshBinding()
        val result = id?.let { gate.resolve(it, granted, connectToken) }
        when (result) {
            is LocalNetworkRequestResolution.Granted -> {
                // Same accepted gesture, request, endpoint and window only; never a new Connect.
                if (isConnectCurrent(result.token)) continueConnect(result.token)
            }
            is LocalNetworkRequestResolution.Denied -> {
                if (connectToken == result.token) cancelConnect()
                app.report("Local network permission denied; connection not started")
            }
            else -> {
                if (launched != null && connectToken == launched) cancelConnect()
                app.report("Local network permission result is no longer current")
            }
        }
        app.refreshPermission()
    }
    private fun isConnectCurrent(token: LocalNetworkRequestToken): Boolean {
        val host = app.platform.registry.snapshot.value.hosts.firstOrNull { it.hostId == token.hostId }
        return isWindowCurrent() && connectToken == token && connectEpoch == windowEpoch.get() &&
            app.platform.registry.snapshot.value.foreground && host != null && host.endpoint == token.endpoint &&
            (editedConnectGeneration == null || host.generation == editedConnectGeneration)
    }
    private fun continueConnect(token: LocalNetworkRequestToken) {
        if (!isConnectCurrent(token)) return
        val publication = ConnectPublication(token, connectEpoch, editedConnectGeneration)
        connectPublication.set(publication)
        // The shared per-host boundary covers validation AND registry.connect. A newer
        // Disconnect/Remove is reserved synchronously after this ticket and cannot be
        // overtaken by this IO task after it passed validation.
        app.hostCommand(token.hostId, RosterUiProof {
            val host = app.platform.registry.snapshot.value.hosts.firstOrNull { it.hostId == token.hostId }
            connectPublication.get() === publication && windowEpoch.get() == publication.epoch &&
                host != null && host.endpoint == token.endpoint &&
                (publication.generation == null || host.generation == publication.generation) &&
                app.platform.registry.snapshot.value.foreground
        }, { app.platform.registry.connect(token.hostId) }, { dispatch ->
            if (connectToken == token) cancelConnect(token.hostId)
            app.report(when (dispatch) {
                HostCommandSequencer.Dispatch.Retired -> "Connect not started: request changed"
                is HostCommandSequencer.Dispatch.Executed -> when (val result = dispatch.value) {
                    HostCommandResult.Accepted -> "Connect accepted locally"
                    is HostCommandResult.Refused -> "Connect refused: ${result.reason.name}"
                }
            })
        })
    }
    // Connect creates a NEW registry attempt. Ordinary Connect can follow prior FIFO
    // generation changes; an edited-address handoff additionally requires its exact
    // post-save generation until dispatch. Channel guards stay in the registry/runtime.
    private data class ConnectPublication(val token: LocalNetworkRequestToken, val epoch: Long, val generation: Long?)
    private val connectPublication = AtomicReference<ConnectPublication?>()
    fun cancelConnect(hostId: HostId? = null) {
        if (hostId != null && connectToken?.hostId != hostId) return
        connectPublication.set(null)
        connectToken = null
        editedConnectGeneration = null
        gate.retirePending()
        rationale.value = null
    }
}
