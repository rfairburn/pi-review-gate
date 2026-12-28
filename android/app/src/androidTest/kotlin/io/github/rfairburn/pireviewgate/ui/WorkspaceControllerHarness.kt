package io.github.rfairburn.pireviewgate.ui

import android.os.Build
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import io.github.rfairburn.pireviewgate.client.application.ClientApplicationController
import io.github.rfairburn.pireviewgate.client.platform.AndroidClientPlatform
import io.github.rfairburn.pireviewgate.core.client.application.AcceptedCreateActivation
import io.github.rfairburn.pireviewgate.core.client.connection.*
import io.github.rfairburn.pireviewgate.core.client.content.ContentInputPolicy
import io.github.rfairburn.pireviewgate.core.client.platform.CachedLocalNetworkAdmission
import io.github.rfairburn.pireviewgate.core.client.roster.*
import io.github.rfairburn.pireviewgate.core.client.runtime.*
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.*
import io.github.rfairburn.pireviewgate.core.presentation.RemotePresentationOrderCoordinator
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
import io.github.rfairburn.pireviewgate.storage.AndroidClientStorage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Rule
import java.util.concurrent.atomic.AtomicReference

/**
 * The production controller over synthetic registry/runtime observations, shared by
 * the New Session controller tests ([CreateWorkspaceControllerComponentTest],
 * [CloneWorkspaceControllerComponentTest], [NativeCreateControllerComponentTest]).
 * Each test supplies its own owners. Nothing here installs a host, transport, or
 * owner operation; a subclass that attaches a lane closes it itself.
 */
abstract class WorkspaceControllerHarness {
    @get:Rule val compose = createAndroidComposeRule<UiVerificationActivity>()

    private var controller: ClientApplicationController? = null
    private var platform: AndroidClientPlatform? = null
    /** The runtime flow the controller actually reads, kept for later observation changes. */
    protected var observedRuntime: MutableStateFlow<ClientRuntimeState>? = null

    /** The registry snapshot this test's scenarios start from. */
    protected abstract fun registryObservation(): ConnectionRegistrySnapshot

    /** The attached owners this test's scenarios start from. */
    protected abstract fun runtimeObservation(): ClientRuntimeState

    @After fun tearDown() {
        controller?.let { c ->
            runCatching {
                val field = ClientApplicationController::class.java.getDeclaredField("scope")
                field.isAccessible = true
                (field.get(c) as CoroutineScope).cancel()
            }
            runCatching { runBlocking { closeRuntime(c.runtime) } }
        }
        platform?.let { p -> runCatching { compose.runOnIdle { p.close() } } }
    }

    /** Create and clone bound runtime close; native-create overrides this without the harness timeout. */
    protected open suspend fun closeRuntime(runtime: ClientRuntime) {
        withTimeout(10_000) { runtime.close() }
    }

    protected fun ClientApplicationController.form(): CreateSessionDialog =
        requireNotNull(ui.value.dialogs.createSession)

    protected fun submitted(controller: ClientApplicationController): AcceptedCreateActivation? {
        val field = ClientApplicationController::class.java.getDeclaredField("submittedCreate")
        field.isAccessible = true
        return field.get(controller) as AcceptedCreateActivation?
    }

    /** Stand in for the dialog's committed frame so a submit can freeze a receipt. */
    protected fun commit(proof: UiActionProof) {
        val mutable = proof as MutableUiActionProof
        val epoch = mutable.beginDraw()
        mutable.setCriticalIdentityReadable(true)
        assertTrue(mutable.markCommitted(epoch))
        assertTrue(proof.grantsAction())
    }

    @Suppress("UNCHECKED_CAST")
    protected fun busyForms(start: ClientApplicationController): MutableSet<UiActionProof> {
        val field = ClientApplicationController::class.java.getDeclaredField("busyForms")
        field.isAccessible = true
        return field.get(start) as MutableSet<UiActionProof>
    }

    /**
     * Build the production controller over the synthetic observations. With
     * [consumeRuntimeEvents] it is also started on the main thread, after those
     * observations are installed, so its own runtime-event consumer settles every
     * operation a real lane reports, exactly as in production.
     */
    protected fun start(consumeRuntimeEvents: Boolean = false): ClientApplicationController {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val settings = AndroidClientStorage.settingsStore(context)
        val pins = AndroidClientStorage.pinStore(context)
        val identity = AndroidClientStorage.identityStore(context)
        val presentation = AndroidClientStorage.presentationOrderStore(context)
        val registry = HostConnectionRegistry(settings, pins, identity, { false })
        runBlocking { withContext(Dispatchers.IO) { registry.start() } }
        val platformCtor = AndroidClientPlatform::class.java.declaredConstructors.single {
            it.parameterCount == 7 && !it.isSynthetic
        }
        platformCtor.isAccessible = true
        val builtPlatform = platformCtor.newInstance(
            context.applicationContext, settings, pins, identity, presentation,
            CachedLocalNetworkAdmission(Build.VERSION.SDK_INT), registry,
        ) as AndroidClientPlatform
        val controllerCtor = ClientApplicationController::class.java.declaredConstructors.single {
            it.parameterCount == 3 && !it.isSynthetic
        }
        controllerCtor.isAccessible = true
        val built = controllerCtor.newInstance(
            builtPlatform,
            RemotePresentationOrderCoordinator(),
            AtomicReference<ClientApplicationController.PromptStanding?>(null),
        ) as ClientApplicationController
        installRuntimeObservation(built.runtime, runtimeObservation())
        setRegistrySnapshot(registry, registryObservation())
        compose.runOnIdle { refresh(built) }
        if (consumeRuntimeEvents) compose.runOnIdle { built.start() }
        controller = built
        platform = builtPlatform
        return built
    }

    private fun setRegistrySnapshot(registry: HostConnectionRegistry, snapshot: ConnectionRegistrySnapshot) {
        val field = HostConnectionRegistry::class.java.getDeclaredField("_snapshot")
        field.isAccessible = true
        @Suppress("UNCHECKED_CAST")
        (field.get(registry) as MutableStateFlow<ConnectionRegistrySnapshot>).value = snapshot
    }

    protected fun refresh(controller: ClientApplicationController) {
        val method = ClientApplicationController::class.java.getDeclaredMethod("refresh")
        method.isAccessible = true
        method.invoke(controller)
    }

    /**
     * Publish the synthetic lane observation on the flow the controller reads, and keep it
     * there for the whole scenario.
     *
     * `ClientRuntime.publishState()` rebuilds the published state from the host lanes that
     * are actually attached, and both [ClientApplicationController.intent] and
     * `refresh()` report terminal coverage through
     * [ClientRuntime.setTerminalInputCoverage], which republishes on every call. So one
     * write to the runtime's own flow is rebuilt away during the very first refresh, and
     * the next projection honestly sees every host with no roster, no acknowledged
     * capability, and no advertised catalog — the create form then offers only Pi and the
     * native choice can never be admitted or preserved.
     *
     * The harness installs no lane by contract (no transport and no owner operation), so
     * the runtime's internal publication target is pointed at a separate flow nothing
     * reads, and the observation above stays the only thing the controller projects. Only
     * where the observation comes from changes: the controller still projects, mints and
     * invalidates proofs, admits, and reconciles the provider choice through production
     * code, and no owner, catalog, capability, proof, or timing rule is relaxed.
     */
    private fun installRuntimeObservation(runtime: ClientRuntime, state: ClientRuntimeState) {
        val field = ClientRuntime::class.java.getDeclaredField("stateFlow")
        field.isAccessible = true
        @Suppress("UNCHECKED_CAST")
        val published = field.get(runtime) as MutableStateFlow<ClientRuntimeState>
        // `ClientRuntime.state` is this same object, and it is what the controller reads.
        published.value = state
        observedRuntime = published
        // Production republishes land here instead, and nothing reads this one.
        field.set(runtime, MutableStateFlow(state))
    }
}

/** The registry and runtime shapes the New Session controller tests build their own owners from. */
internal object ControllerObservations {
    /**
     * [registry] reports connection generation 1; the controller observes hosts through
     * the route directory, which publishes that direct generation as this value, so
     * attached lanes carry it.
     */
    val DIRECT_GENERATION: Long = HostRouteDirectory.directGeneration(1)

    /** Every host connected; [endpointPrefix] and [labelPrefix] are completed with its position. */
    fun registry(hosts: List<HostId>, endpointPrefix: String, labelPrefix: String) = ConnectionRegistrySnapshot(
        generation = 1,
        settingsGeneration = 1,
        foreground = true,
        autoReconnectEnabled = false,
        viewerRemoteInputEnabled = false,
        identity = DeviceIdentityObservation.NeverInitialized,
        storage = StorageObservation(StorageHandleState(available = true), StorageHandleState(available = true)),
        hosts = hosts.mapIndexed { index, hostId ->
            HostConnectionSnapshot(
                hostId, Endpoint("$endpointPrefix-$index.invalid", 8443), "$labelPrefix $index",
                HostConnectionPhase.CONNECTED, HostConnectionReason.NONE,
                generation = 1, previouslyConnected = true, reconnectSuppressed = false,
                autoEligible = false, peerFingerprint = null,
            )
        },
        pendingConsents = emptyList(),
        notice = null,
    )

    fun runtime(hosts: List<HostRuntimeState>) = ClientRuntimeState(
        hosts = hosts,
        selection = null,
        pendingSelection = null,
        rememberedTarget = null,
        restoreArmed = false,
        visibility = VisibilitySnapshot(appForeground = true, terminalInputCovered = true),
        viewport = null,
        inputPolicy = ContentInputPolicy(false, 0),
        terminalInputAdmissionOpen = false,
        closed = false,
    )

    /** An attached owner publishing [row] for [run]; its subscription is [subscriptionPrefix]-[run]. */
    fun attachedOwner(
        hostId: HostId,
        run: String,
        scope: NativeCatalogScope?,
        targets: List<NativeCliTarget>,
        capabilities: List<String>,
        row: RemoteSessionMetadata,
        subscriptionPrefix: String,
        stale: Boolean = false,
    ) = HostRuntimeState(hostId, DIRECT_GENERATION, HostLanePhase.ATTACHED, RosterClientState(
        hostId = hostId.value,
        generation = 1,
        // A stale roster is an ended subscription on a still-negotiated lane.
        phase = if (stale) RosterClientPhase.READY else RosterClientPhase.SUBSCRIBED,
        projection = RosterProjection(
            state = if (stale) RosterProjectionState.STALE else RosterProjectionState.CURRENT,
            rows = listOf(row),
            hostRunId = run,
            revision = 1L,
            subscriptionId = if (stale) null else "$subscriptionPrefix-$run",
            reason = if (stale) RosterStalenessReason.SOURCE_UNAVAILABLE else null,
            nativeCliTargets = targets,
            nativeCatalogScope = scope,
        ),
        subscriptionId = if (stale) null else "$subscriptionPrefix-$run",
        subscriptionRunId = if (stale) null else run,
        capabilities = capabilities,
        savedPolicy = null,
        savedOwnership = null,
        pending = emptyList(),
        inFlightTransfer = null,
        retiringSubscriptionId = null,
        stopRequested = false,
        createSequence = 0,
        renameSequence = 0,
        savedSequence = 0,
        armedCloseConfirmationRows = emptyList(),
    ))
}
