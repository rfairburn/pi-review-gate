package io.github.rfairburn.pireviewgate.ui

import io.github.rfairburn.pireviewgate.core.client.roster.NativeCatalogScope
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterLifecycle
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire

/** The owners the New Session workspace tests (create and clone) observe. */
internal object WorkspaceObservedState {
    /** An owner that acknowledged mkdir and clone (#857) beside both create lanes. */
    val hostA = HostId.parse("workspace-controller-a")
    /** A legacy Pi-only owner that never heard of the create-workspace flag. */
    val hostC = HostId.parse("workspace-controller-c")
    /** A native-only owner that acknowledged the flag and clone. */
    val hostE = HostId.parse("workspace-controller-e")
    val runA = "11111111-1111-4111-8111-111111111111"
    val runC = "33333333-3333-4333-8333-333333333333"
    val runE = "55555555-5555-4555-8555-555555555555"
    val target = NativeCliTarget("claude", NativeCliBackend.CLAUDE, "Claude default")
    val codex = NativeCliTarget("codex", NativeCliBackend.CODEX, "Codex default")
    val scopeA = NativeCatalogScope(runA, 1L, 1L)
    val scopeE = NativeCatalogScope(runE, 1L, 1L)
    /** The route generation every attached lane carries. */
    val generation = ControllerObservations.DIRECT_GENERATION
    val supporting = listOf(
        RosterWire.CLOSE_CAPABILITY,
        RosterWire.CREATE_CAPABILITY,
        RosterWire.NATIVE_CAPABILITY,
        RosterWire.NATIVE_NAME_CAPABILITY,
        RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
        RosterWire.CREATE_WORKSPACE_CAPABILITY,
        RosterWire.CLONE_WORKSPACE_CAPABILITY,
    )
    val legacyPi = listOf(RosterWire.CLOSE_CAPABILITY, RosterWire.CREATE_CAPABILITY)
    val nativeOnly = supporting - RosterWire.CREATE_CAPABILITY

    fun registry() = ControllerObservations.registry(
        listOf(hostA, hostC, hostE), endpointPrefix = "workspace-controller", labelPrefix = "Workspace owner",
    )

    val row = RemoteSessionMetadata(
        id = "workspace-row",
        label = "Synthetic row",
        workspace = "/synthetic/existing",
        lifecycle = RosterLifecycle.ALIVE,
        hasLiveProcess = true,
        inputSurface = false,
    )

    /** [mkdirOnC] lets the older owner C acknowledge mkdir (still never clone). */
    fun runtime(staleRosterOnA: Boolean = false, catalogEpochA: Long = 1L, mkdirOnC: Boolean = false) =
        ControllerObservations.runtime(listOf(
            owner(hostA, runA, NativeCatalogScope(runA, 1L, catalogEpochA), listOf(target), supporting,
                stale = staleRosterOnA),
            owner(hostC, runC, null, emptyList(),
                if (mkdirOnC) legacyPi + RosterWire.CREATE_WORKSPACE_CAPABILITY else legacyPi),
            owner(hostE, runE, scopeE, listOf(target, codex), nativeOnly),
        ))

    private fun owner(
        hostId: HostId,
        run: String,
        scope: NativeCatalogScope?,
        targets: List<NativeCliTarget>,
        capabilities: List<String>,
        stale: Boolean = false,
    ) = ControllerObservations.attachedOwner(hostId, run, scope, targets, capabilities, row,
        subscriptionPrefix = "synthetic-workspace", stale = stale)
}
