package io.github.rfairburn.pireviewgate.ui

import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.rfairburn.pireviewgate.client.application.ClientApplicationController
import io.github.rfairburn.pireviewgate.core.client.roster.NativeCatalogScope
import io.github.rfairburn.pireviewgate.core.client.runtime.ClientRuntime
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterLifecycle
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The production controller's owner-change rule for the additive native provider
 * choice. Synthetic registry/runtime observations only: no host, transport, or owner
 * operation is installed.
 */
@RunWith(AndroidJUnit4::class)
class NativeCreateControllerComponentTest : WorkspaceControllerHarness() {
    override fun registryObservation() = ObservedState.registry()
    override fun runtimeObservation() = ObservedState.runtime()

    override suspend fun closeRuntime(runtime: ClientRuntime) {
        // Native-create previously awaited runtime close without the other suites' timeout.
        runtime.close()
    }

    @Test fun ownerChangesPreserveSameOwnerAndInvalidateNativeToNoProvider() {
        val start = start()
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        assertEquals("a fresh form defaults to Pi", CreateProviderChoice.Pi,
            start.ui.value.dialogs.createSession?.provider)

        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        val form = requireNotNull(start.ui.value.dialogs.createSession)
        val native = form.providerOptions.filterIsInstance<CreateProviderChoice.Native>().single()
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(native)) }
        assertEquals(native, start.ui.value.dialogs.createSession?.provider)

        // Reselecting the same owner preserves the exact native choice.
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        assertEquals(native, start.ui.value.dialogs.createSession?.provider)

        // A Pi-only destination invalidates the native choice to "choose again" and
        // keeps the provider control representable rather than silently restoring Pi.
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostC)) }
        assertNull(start.ui.value.dialogs.createSession?.provider)
        assertEquals(listOf(CreateProviderChoice.Pi), start.ui.value.dialogs.createSession?.providerOptions)

        // Returning to a native owner while no provider is chosen stays "choose again"
        // (never an automatic Pi), and the operator can explicitly choose native again.
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        assertNull(start.ui.value.dialogs.createSession?.provider)
        val nativeAgain = requireNotNull(start.ui.value.dialogs.createSession)
            .providerOptions.filterIsInstance<CreateProviderChoice.Native>().single()
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(nativeAgain)) }
        assertEquals(nativeAgain, start.ui.value.dialogs.createSession?.provider)

        // Another native-capable destination invalidates to "choose again", never Pi.
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostB)) }
        assertNull(start.ui.value.dialogs.createSession?.provider)
        assertTrue(start.ui.value.dialogs.createSession?.providerOptions
            ?.any { it is CreateProviderChoice.Native } == true)

        // An already-chosen Pi provider remains Pi on a destination change.
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostC)) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(CreateProviderChoice.Pi)) }
        assertEquals(CreateProviderChoice.Pi, start.ui.value.dialogs.createSession?.provider)
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostB)) }
        assertEquals(CreateProviderChoice.Pi, start.ui.value.dialogs.createSession?.provider)
    }

    @Test fun legacyOwnerUnknownAvailabilityOffersNoNativeChoiceAndUnadoptedChannelIsNeverRefreshed() {
        val start = start()
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostD)) }
        val legacyForm = requireNotNull(start.ui.value.dialogs.createSession)
        // Its catalog is configuration-only (availability unknown), so only Pi is offered,
        // and Pi stays the fresh-form default on the owner's own create capability.
        assertEquals(listOf(CreateProviderChoice.Pi), legacyForm.providerOptions)
        assertEquals(CreateProviderChoice.Pi, legacyForm.provider)
        assertTrue(legacyForm.selectedOwner?.createEligible == true)
        assertFalse(legacyForm.selectedOwner?.nativeCreateEligible == true)

        // A described-availability owner offers its native kind; leaving it for the
        // legacy owner invalidates that choice to "choose again", never Pi.
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        val native = requireNotNull(start.ui.value.dialogs.createSession)
            .providerOptions.filterIsInstance<CreateProviderChoice.Native>().single()
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(native)) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostD)) }
        assertNull(start.ui.value.dialogs.createSession?.provider)
        assertEquals(listOf(CreateProviderChoice.Pi), start.ui.value.dialogs.createSession?.providerOptions)

        // This scenario adopted no channel, so the refresh fence never reaches a lane:
        // selecting owners neither connects nor retires anything.
        val field = ClientApplicationController::class.java.getDeclaredField("createRefresh")
        field.isAccessible = true
        val refresh = field.get(start) as io.github.rfairburn.pireviewgate.core.client.application.CreateOwnerRefresh
        assertFalse(refresh.isRefreshing(ObservedState.hostA))
        assertFalse(refresh.isRefreshing(ObservedState.hostD))
    }

    @Test fun nativeOnlyOwnerOffersNoPiAndPiCapableOwnersKeepThePiDefault() {
        val start = start()
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostE)) }
        val form = requireNotNull(start.ui.value.dialogs.createSession)
        assertFalse(form.selectedOwner?.createEligible == true)
        assertTrue(form.selectedOwner?.nativeCreateEligible == true)
        val claude = CreateProviderSelection.choiceOf(ObservedState.target, ObservedState.scopeE)
        val codex = CreateProviderSelection.choiceOf(ObservedState.codex, ObservedState.scopeE)
        // Only the owner's advertised native kinds; the unsupported Pi default is drawn
        // as "no provider chosen" and nothing is selected on the operator's behalf.
        assertEquals(listOf(claude, codex), form.providerOptions)
        assertNull(form.shownProvider)

        // Neither an explicit Pi selection nor a submit of the held default is admitted.
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(CreateProviderChoice.Pi)) }
        assertEquals(CreateProviderChoice.Pi, start.ui.value.dialogs.createSession?.provider)
        assertNull(start.ui.value.dialogs.createSession?.shownProvider)
        val held = requireNotNull(start.ui.value.dialogs.createSession)
        compose.runOnIdle {
            start.intent(ClientIntent.SubmitSessionCreate(ObservedState.hostE, held.workspaceDraft, held.proof,
                CreateProviderChoice.Pi))
        }
        assertNull(submitted(start))

        // The operator explicitly chooses one offered native kind.
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(codex)) }
        assertEquals(codex, start.ui.value.dialogs.createSession?.provider)
        assertEquals(codex, start.ui.value.dialogs.createSession?.shownProvider)

        // A fresh form still defaults to Pi on Pi-capable owners, including after
        // passing through the native-only owner.
        compose.runOnIdle { start.intent(ClientIntent.DismissDialog(ClientDialogKind.CREATE_SESSION)) }
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostE)) }
        assertNull(start.ui.value.dialogs.createSession?.shownProvider)
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        assertEquals(CreateProviderChoice.Pi, start.ui.value.dialogs.createSession?.provider)
        assertEquals(CreateProviderChoice.Pi, start.ui.value.dialogs.createSession?.shownProvider)
        assertEquals(CreateProviderChoice.Pi, start.ui.value.dialogs.createSession?.providerOptions?.first())
    }

    private object ObservedState {
        val hostA = HostId.parse("native-controller-a")
        val hostB = HostId.parse("native-controller-b")
        val hostC = HostId.parse("native-controller-c")
        /** A legacy owner: native lane and catalog, but no described availability (#493). */
        val hostD = HostId.parse("native-controller-d")
        /** A native-only owner: described native catalog, but no Pi create capability. */
        val hostE = HostId.parse("native-controller-e")
        val runA = "11111111-1111-4111-8111-111111111111"
        val runB = "22222222-2222-4222-8222-222222222222"
        val runC = "33333333-3333-4333-8333-333333333333"
        val runD = "44444444-4444-4444-8444-444444444444"
        val runE = "55555555-5555-4555-8555-555555555555"
        val target = NativeCliTarget("claude", NativeCliBackend.CLAUDE, "Claude default")
        val codex = NativeCliTarget("codex", NativeCliBackend.CODEX, "Codex default")
        val scopeA = NativeCatalogScope(runA, 1L, 1L)
        val scopeB = NativeCatalogScope(runB, 1L, 1L)
        val scopeD = NativeCatalogScope(runD, 1L, 1L)
        val scopeE = NativeCatalogScope(runE, 1L, 1L)
        val availability = listOf(
            RosterWire.CLOSE_CAPABILITY,
            RosterWire.CREATE_CAPABILITY,
            RosterWire.NATIVE_CAPABILITY,
            RosterWire.NATIVE_NAME_CAPABILITY,
            RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
        )
        val legacy = availability - RosterWire.NATIVE_AVAILABILITY_CAPABILITY
        val nativeOnly = availability - RosterWire.CREATE_CAPABILITY

        fun registry() = ControllerObservations.registry(
            listOf(hostA, hostB, hostC, hostD, hostE),
            endpointPrefix = "native-controller", labelPrefix = "Native owner",
        )

        val row = RemoteSessionMetadata(
            id = "native-row",
            label = "Synthetic native row",
            workspace = "/synthetic/native",
            lifecycle = RosterLifecycle.ALIVE,
            hasLiveProcess = true,
            inputSurface = false,
        )

        fun runtime() = ControllerObservations.runtime(listOf(
            owner(hostA, runA, scopeA, listOf(target)),
            owner(hostB, runB, scopeB, listOf(target)),
            // Pi-only: it holds create but advertises no native catalog.
            owner(hostC, runC, null, emptyList()),
            owner(hostD, runD, scopeD, listOf(target), capabilities = legacy),
            owner(hostE, runE, scopeE, listOf(target, codex), capabilities = nativeOnly),
        ))

        private fun owner(
            hostId: HostId,
            run: String,
            scope: NativeCatalogScope?,
            targets: List<NativeCliTarget>,
            capabilities: List<String> = availability,
        ) = ControllerObservations.attachedOwner(hostId, run, scope, targets, capabilities, row,
            subscriptionPrefix = "synthetic-native")
    }
}
