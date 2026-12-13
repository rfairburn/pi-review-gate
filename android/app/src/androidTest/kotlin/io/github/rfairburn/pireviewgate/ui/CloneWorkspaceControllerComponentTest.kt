package io.github.rfairburn.pireviewgate.ui

import android.os.Build
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.rfairburn.pireviewgate.client.application.ClientApplicationController
import io.github.rfairburn.pireviewgate.client.platform.AndroidClientPlatform
import io.github.rfairburn.pireviewgate.core.client.application.AcceptedCreateActivation
import io.github.rfairburn.pireviewgate.core.client.application.FrozenAction
import io.github.rfairburn.pireviewgate.core.client.connection.*
import io.github.rfairburn.pireviewgate.core.client.platform.CachedLocalNetworkAdmission
import io.github.rfairburn.pireviewgate.core.client.roster.*
import io.github.rfairburn.pireviewgate.core.client.runtime.*
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.*
import io.github.rfairburn.pireviewgate.core.presentation.RemotePresentationOrderCoordinator
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneFailureReason
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneWorkspaceRequest
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerCreateFacts
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterLifecycle
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterFrame
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterProtocol
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWireErrorCode
import io.github.rfairburn.pireviewgate.core.transport.PeerAppLane
import io.github.rfairburn.pireviewgate.core.transport.PeerByteChannel
import io.github.rfairburn.pireviewgate.core.transport.PeerChannelClose
import io.github.rfairburn.pireviewgate.core.transport.PeerKey
import io.github.rfairburn.pireviewgate.core.transport.PeerSendGuard
import io.github.rfairburn.pireviewgate.core.transport.PeerSendReceipt
import io.github.rfairburn.pireviewgate.storage.AndroidClientStorage
import io.github.rfairburn.pireviewgate.ui.client.RootUIScreen
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.channels.Channel as KChannel
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.security.KeyPairGenerator
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference

/**
 * The registry snapshot below reports connection generation 1; the controller observes
 * hosts through the route directory, which publishes that direct generation as this
 * value, so attached lanes carry it.
 */
private val DIRECT_GENERATION: Long = HostRouteDirectory.directGeneration(1)

/**
 * The production controller's explicit New Session clone mode (#857): every mode
 * change and clone draft retires and rebinds the form receipt, the URL and branch
 * drafts are verbatim and survive mode changes, the existing checkbox intent still
 * switches modes, a held clone choice survives an owner change and blocks submit on
 * an owner that cannot honour it, an invalid or mismatched clone submit is refused,
 * and a reopened form starts at "Use existing" again. Synthetic registry/runtime
 * observations; the clone result cases also attach a real roster lane over a scripted
 * in-memory owner channel, so the owner run comes from the same live lane production
 * reads. No host, network transport, owner process, or Git is involved.
 */
@RunWith(AndroidJUnit4::class)
class CloneWorkspaceControllerComponentTest {
    @get:Rule val compose = createAndroidComposeRule<UiVerificationActivity>()

    private var controller: ClientApplicationController? = null
    private var platform: AndroidClientPlatform? = null
    /** The runtime flow the controller actually reads, kept for later observation changes. */
    private var observedRuntime: MutableStateFlow<ClientRuntimeState>? = null
    private val url = "https://git.example.test/team/repo.git"
    /** Scripted owner channels this test attached; each is closed at teardown. */
    private val scriptedOwners = CopyOnWriteArrayList<ScriptedOwner>()

    @After fun tearDown() {
        controller?.let { c ->
            runCatching {
                val field = ClientApplicationController::class.java.getDeclaredField("scope")
                field.isAccessible = true
                (field.get(c) as CoroutineScope).cancel()
            }
            runCatching { runBlocking { withTimeout(10_000) { c.runtime.close() } } }
        }
        scriptedOwners.forEach { it.lose() }
        platform?.let { p -> runCatching { compose.runOnIdle { p.close() } } }
    }

    private fun ClientApplicationController.form(): CreateSessionDialog =
        requireNotNull(ui.value.dialogs.createSession)

    private fun submitted(controller: ClientApplicationController): AcceptedCreateActivation? {
        val field = ClientApplicationController::class.java.getDeclaredField("submittedCreate")
        field.isAccessible = true
        return field.get(controller) as AcceptedCreateActivation?
    }

    private fun commit(proof: UiActionProof) {
        val mutable = proof as MutableUiActionProof
        val epoch = mutable.beginDraw()
        mutable.setCriticalIdentityReadable(true)
        assertTrue(mutable.markCommitted(epoch))
        assertTrue(proof.grantsAction())
    }

    private fun openOn(start: ClientApplicationController, host: HostId) {
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(host)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.Workspace("/synthetic/new-clone"))) }
    }

    @Test fun modeChangesAndDraftsRetireReceiptsAndKeepTheVerbatimDrafts() {
        val start = start()
        openOn(start, ObservedState.hostA)
        assertEquals(CreateWorkspaceMode.EXISTING, start.form().workspaceMode)
        assertTrue("a clone owner draws the three-way choice", start.form().showsCloneWorkspace)
        val existing = start.form().proof

        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        val cloning = start.form().proof
        assertEquals(CreateWorkspaceMode.CLONE, start.form().workspaceMode)
        assertFalse(start.form().createWorkspace)
        assertNotSame(existing, cloning)
        assertFalse("the previous receipt is retired", existing.isCurrent)
        // Re-choosing the same mode is not an edit.
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        assertSame(cloning, start.form().proof)

        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl(" $url"))) }
        val urlEdited = start.form().proof
        assertFalse(cloning.isCurrent)
        assertEquals("never trimmed", " $url", start.form().cloneUrlDraft)
        assertTrue(start.form().cloneUrlInvalid)
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl(url))) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneBranch("v1.2.0"))) }
        assertFalse(urlEdited.isCurrent)
        assertEquals(CloneWorkspaceRequest(url, "v1.2.0"), start.form().cloneRequest)
        assertFalse(start.form().workspaceModeBlocksSubmit)

        // The existing checkbox intent switches to "Create directory"; drafts are kept, not sent.
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(true)) }
        assertEquals(CreateWorkspaceMode.CREATE_DIRECTORY, start.form().workspaceMode)
        assertNull(start.form().cloneRequest)
        assertEquals(url, start.form().cloneUrlDraft)
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(false)) }
        assertEquals(CreateWorkspaceMode.EXISTING, start.form().workspaceMode)
        // Unchecking a form that is not in create-directory mode never touches a clone choice.
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        val back = start.form().proof
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(false)) }
        assertSame(back, start.form().proof)
        assertEquals(CloneWorkspaceRequest(url, "v1.2.0"), start.form().cloneRequest)

        // Nothing is persisted: a reopened form starts at "Use existing" with empty drafts.
        compose.runOnIdle { start.intent(ClientIntent.DismissDialog(ClientDialogKind.CREATE_SESSION)) }
        openOn(start, ObservedState.hostA)
        assertEquals(CreateWorkspaceMode.EXISTING, start.form().workspaceMode)
        assertEquals("", start.form().cloneUrlDraft)
        assertEquals("", start.form().cloneBranchDraft)
    }

    @Test fun heldCloneChoiceOnAnOlderOwnerIsRefusedNotDroppedOrDowngraded() {
        val start = start()
        openOn(start, ObservedState.hostA)
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl(url))) }

        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostC)) }
        val held = start.form()
        assertEquals(CreateWorkspaceMode.CLONE, held.workspaceMode)
        assertTrue(held.showsCloneWorkspace)
        assertTrue(held.cloneWorkspaceBlocked)
        assertTrue(held.workspaceModeBlocksSubmit)

        commit(held.proof)
        compose.runOnIdle {
            start.intent(ClientIntent.SubmitSessionCreate(ObservedState.hostC, held.workspaceDraft, held.proof,
                CreateProviderChoice.Pi, createWorkspace = false, clone = held.cloneRequest))
        }
        assertNull("nothing was submitted", submitted(start))
        assertEquals("Create not submitted: this host does not support cloning a Git repository", start.status.value)
        assertFalse("the diagnostic names no URL", start.status.value.orEmpty().contains("example.test"))
        assertEquals("the choice is never cleared on the operator's behalf",
            CreateWorkspaceMode.CLONE, start.form().workspaceMode)
    }

    @Test fun invalidOrMismatchedCloneSubmitsAreRefused() {
        val start = start()
        openOn(start, ObservedState.hostA)
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl("/srv/local/repo"))) }
        val invalid = start.form()
        commit(invalid.proof)
        compose.runOnIdle {
            start.intent(ClientIntent.SubmitSessionCreate(ObservedState.hostA, invalid.workspaceDraft, invalid.proof,
                CreateProviderChoice.Pi, clone = invalid.cloneRequest))
        }
        assertNull(submitted(start))
        assertEquals("Create not submitted: the Git repository URL or branch is not valid", start.status.value)

        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl(url))) }
        val valid = start.form()
        commit(valid.proof)
        // A submit whose clone choice disagrees with the form's own choice does nothing.
        for (mismatch in listOf(null, CloneWorkspaceRequest(url, "main"), CloneWorkspaceRequest("$url/other"))) {
            compose.runOnIdle {
                start.intent(ClientIntent.SubmitSessionCreate(ObservedState.hostA, valid.workspaceDraft, valid.proof,
                    CreateProviderChoice.Pi, clone = mismatch))
            }
            assertNull(submitted(start))
        }
        assertSame(valid.proof, start.form().proof)
    }

    @Test fun nativeOnlyOwnerOffersCloneWithItsNativeProvider() {
        val start = start()
        openOn(start, ObservedState.hostE)
        assertTrue(start.form().showsCloneWorkspace)
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl("git@git.example.test:team/repo.git"))) }
        val codex = CreateProviderSelection.choiceOf(ObservedState.codex, ObservedState.scopeE)
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(codex)) }
        assertEquals(codex, start.form().provider)
        assertEquals(CreateWorkspaceMode.CLONE, start.form().workspaceMode)
        assertFalse(start.form().workspaceModeBlocksSubmit)
    }

    @Test fun busyFormKeepsItsFrozenCloneChoice() {
        val start = start()
        openOn(start, ObservedState.hostA)
        val form = start.form()
        val field = ClientApplicationController::class.java.getDeclaredField("busyForms")
        field.isAccessible = true
        @Suppress("UNCHECKED_CAST")
        val busy = field.get(start) as MutableSet<UiActionProof>
        compose.runOnIdle { busy.add(form.proof) }
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl(url))) }
        assertEquals("an admitting form is never edited", CreateWorkspaceMode.EXISTING, start.form().workspaceMode)
        assertEquals("", start.form().cloneUrlDraft)
        assertSame(form.proof, start.form().proof)
        compose.runOnIdle { busy.remove(form.proof) }
    }

    /**
     * A clone submitted through the production intent on a real attached lane whose
     * owner run is CURRENT, so the form receipt names that run exactly as production
     * does (#857). After "pending owner outcome" is shown the channel is lost: the
     * lane settles the sent request as unknown on an unchanged route generation. With
     * diagnostic messaging off (the default) the dismiss-only result still shows the
     * destination and parent inspection advice; the form is not labeled, no row
     * activates, and the request is never resent. Covering New Session retires its
     * receipt, so dismissing the result keeps the owner and drafts but requires a
     * fresh receipt.
     */
    @Test fun aCloneLostAfterPendingTextShowsDefaultVisibleInspectionAdvice() {
        val start = start(consumeRuntimeEvents = true)
        val owner = attachOwner(start)
        val form = submitClone(start, owner)
        val activation = requireNotNull(submitted(start))

        owner.lose()
        awaitSettled(start, activation)

        assertEquals(CloneCreateNotice.NotStarted, start.ui.value.dialogs.cloneRouteResult)
        assertNoActivationOrResend(start, activation, owner)
        assertTrue(start.ui.value.dialogs.isCovered(ClientDialogKind.CREATE_SESSION))
        assertFalse("the covered form's receipt is retired", form.proof.isCurrent)
        assertNull(start.form().cloneNotice)
        // The diagnostic slot still replaces only its own pending text.
        assertTrue(start.status.value.orEmpty().contains(".pi-clone-"))

        render(start)
        compose.onAllNodesWithText("the request was not retried", substring = true).assertCountEquals(1)
        compose.onNodeWithText("in its parent", substring = true).assertIsDisplayed()
        compose.onNodeWithText(".pi-clone-", substring = true).assertIsDisplayed()
        // Only the editable URL field under the result keeps the operator's own draft.
        compose.onAllNodes(hasText("example.test", substring = true) and !hasSetTextAction())
            .assertCountEquals(0)

        compose.runOnIdle { start.intent(ClientIntent.DismissDialog(ClientDialogKind.CLONE_ROUTE_RESULT)) }
        compose.runOnIdle { refresh(start) }
        assertNull(start.ui.value.dialogs.cloneRouteResult)
        val reopened = start.form()
        assertNotSame("a fresh receipt is required", form.proof, reopened.proof)
        assertEquals("owner and drafts are kept", form.copy(proof = reopened.proof), reopened)
        assertNoActivationOrResend(start, activation, owner)
    }

    /**
     * The owner ends the roster subscription while a clone sent through the production
     * intent is pending, and the lane stays attached on the same route generation
     * (#857). The owner's later `clone-failed` answer still arrives on that lane, but
     * New Session drops an owner-bound notice once no CURRENT run backs it, so the
     * fixed failure reason and inspection advice are shown in the dismiss-only result,
     * visible with diagnostics off, without claiming the connection changed. Nothing
     * activates or is resent.
     */
    @Test fun aCloneSettledAfterItsRosterWentStaleOnAnAttachedLaneShowsItsResult() {
        val start = start(consumeRuntimeEvents = true)
        val owner = attachOwner(start)
        submitClone(start, owner)
        val activation = requireNotNull(submitted(start))
        val requestId = owner.createRequests().single().requestId

        owner.endSubscription()
        compose.waitUntil(10_000) {
            start.runtime.hostState(ObservedState.hostA)?.let {
                it.lane == HostLanePhase.ATTACHED && it.roster.projection.state == RosterProjectionState.STALE
            } == true
        }
        // The projection the controller reads follows the lane, as production publishes it.
        compose.runOnIdle {
            requireNotNull(observedRuntime).value = ObservedState.runtime(staleRosterOnA = true)
            refresh(start)
        }
        assertEquals(RosterFreshness.STALE, start.ui.value.hostState(ObservedState.hostA)?.roster?.freshness)
        // While the request is pending the busy form deliberately keeps its submitted
        // owner binding; it is reconciled only after settlement releases the receipt.
        assertEquals("the busy form keeps its submitted owner run", ObservedState.runA,
            start.form().selectedOwner?.hostRunId)

        owner.answerCreate(requestId, OwnerCreateFacts.CloneFailed(CloneFailureReason.CHECKOUT))
        awaitSettled(start, activation)

        assertNull("the settled form no longer has a CURRENT owner run", start.form().selectedOwner?.hostRunId)
        assertEquals(CloneCreateNotice.Failed(CloneFailureReason.CHECKOUT), start.ui.value.dialogs.cloneRouteResult)
        assertNoActivationOrResend(start, activation, owner)
        assertNull(start.form().cloneNotice)

        render(start)
        compose.onAllNodesWithText("Git could not prepare a usable checkout.", substring = true).assertCountEquals(1)
        compose.onNodeWithText("destination folder and its parent", substring = true).assertIsDisplayed()
        compose.onNodeWithText(".pi-clone-", substring = true).assertIsDisplayed()
        compose.onAllNodesWithText("connection changed", substring = true).assertCountEquals(0)
    }

    /**
     * A clone whose settlement reached the controller before its admission returned,
     * so no pending text was ever shown (#857). The receipt is minted against the real
     * attached lane's CURRENT owner run, as production does; the activation then takes
     * exactly the admitted state the admission step gives it, and the lane is lost.
     * Which of the admission continuation and the settlement runs first cannot be
     * forced on a real lane, so the buffered settlement is handed to the production
     * settlement entry directly, as the operation tracker does. The owner's fixed
     * failure reason and the inspection advice are rendered with diagnostics off,
     * while the diagnostic slot keeps the newer feedback it already showed.
     */
    @Test fun aCloneSettledBeforeAdmissionReturnedStillShowsItsResult() {
        val start = start(consumeRuntimeEvents = true)
        val owner = attachOwner(start)
        val (activation, context) = admittedClone(start)
        compose.runOnIdle { start.report("SAVED: earlier feedback") }
        owner.lose()
        compose.waitUntil(10_000) { start.runtime.hostState(ObservedState.hostA)?.lane != HostLanePhase.ATTACHED }

        compose.runOnIdle {
            finish(start, context, settled(RosterRequestResult.OwnerResult(
                RosterOwnerOutcome.Create(OwnerCreateFacts.CloneFailed(CloneFailureReason.GIT)))))
            refresh(start)
        }

        assertEquals(CloneCreateNotice.Failed(CloneFailureReason.GIT), start.ui.value.dialogs.cloneRouteResult)
        assertEquals("newer feedback is never overwritten", "SAVED: earlier feedback", start.status.value)
        assertNoActivationOrResend(start, activation, owner)
        assertNull(start.form().cloneNotice)

        render(start)
        compose.onAllNodesWithText("Git clone failed.", substring = true).assertCountEquals(1)
        compose.onNodeWithText("destination folder and its parent", substring = true).assertIsDisplayed()
        compose.onNodeWithText(".pi-clone-", substring = true).assertIsDisplayed()
    }

    /**
     * A clone submitted through the production intent settles with `clone-failed` on
     * a live, CURRENT owner run (#857). The in-form copy can sit below the form's
     * scroll viewport on a short screen, so the fixed reason and inspection advice are
     * also shown as the dismiss-only result outside that body, visible with
     * diagnostics off. The drafts stay on the form; nothing is retried or activated.
     */
    @Test fun aLiveRouteCloneFailureIsShownOutsideTheScrollingForm() {
        val start = start(consumeRuntimeEvents = true)
        val owner = attachOwner(start)
        val form = submitClone(start, owner)
        val activation = requireNotNull(submitted(start))

        owner.answerCreate(owner.createRequests().single().requestId,
            OwnerCreateFacts.CloneFailed(CloneFailureReason.GIT))
        awaitSettled(start, activation)

        val failed = CloneCreateNotice.Failed(CloneFailureReason.GIT)
        assertEquals(failed, start.ui.value.dialogs.cloneRouteResult)
        assertEquals("the exact submitted form keeps its copy", failed, start.form().cloneNotice)
        assertEquals(form.cloneRequest, start.form().cloneRequest)
        assertNoActivationOrResend(start, activation, owner)

        render(start)
        compose.onNode(hasText("Clone result") and hasAnyAncestor(isDialog())).assertIsDisplayed()
        assertSomeDisplayed(hasText("Git clone failed.", substring = true))
        assertSomeDisplayed(hasText("destination folder and its parent", substring = true))
    }

    /** At least one node matching [matcher] is on screen without any scrolling. */
    private fun assertSomeDisplayed(matcher: SemanticsMatcher) {
        val count = compose.onAllNodes(matcher).fetchSemanticsNodes().size
        assertTrue("no node matches", count > 0)
        val shown = (0 until count).any { index ->
            runCatching { compose.onAllNodes(matcher)[index].assertIsDisplayed() }.isSuccess
        }
        assertTrue("a matching node is displayed without scrolling", shown)
    }

    /**
     * The native catalog changes while a native clone is pending on a live, CURRENT
     * owner run (#857). The busy form keeps its exact receipt, so the settled
     * `clone-failed` labels it and is also shown as the dismiss-only result; the next
     * reconciliation then withdraws the native choice and with it the in-form copy,
     * while the dismiss-only result stays. Rendered with diagnostics off.
     */
    @Test fun aNativeCatalogChangeNeverHidesTheCloneResult() {
        val start = start(consumeRuntimeEvents = true)
        attachOwner(start)
        val native = CreateProviderSelection.choiceOf(ObservedState.target, ObservedState.scopeA)
        val (activation, context) = admittedClone(start, native)
        val busy = busyForms(start)
        compose.runOnIdle { busy.add(context.proof()) }
        compose.runOnIdle {
            requireNotNull(observedRuntime).value = ObservedState.runtime(catalogEpochA = 2L)
            refresh(start)
        }
        assertEquals("a busy form is never rebound", native, start.form().provider)

        compose.runOnIdle {
            finish(start, context, settled(RosterRequestResult.OwnerResult(
                RosterOwnerOutcome.Create(OwnerCreateFacts.CloneFailed(CloneFailureReason.GIT)))))
            refresh(start)
        }

        assertNull("the changed catalog withdraws the native choice", start.form().provider)
        assertNull(start.form().cloneNotice)
        assertEquals(CloneCreateNotice.Failed(CloneFailureReason.GIT), start.ui.value.dialogs.cloneRouteResult)
        assertNull(submitted(start))
        assertFalse(activation.mayActivate)

        render(start)
        compose.onAllNodesWithText("Git clone failed.", substring = true).assertCountEquals(1)
        compose.onNodeWithText("destination folder and its parent", substring = true).assertIsDisplayed()
    }

    private val request = "clone-request-1"

    private fun settled(result: RosterRequestResult) =
        RosterClientEvent.OperationSettled(RosterOperationKind.CREATE, request, ObservedState.runA, result)

    /** Attach the scripted owner's APP channel and wait for its CURRENT owner run. */
    private fun attachOwner(start: ClientApplicationController): ScriptedOwner {
        val owner = ScriptedOwner(ObservedState.runA, ObservedState.supporting).also { scriptedOwners += it }
        assertEquals(HostAttachResult.Accepted,
            start.runtime.attachHost(HostChannelBinding(ObservedState.hostA, owner, DIRECT_GENERATION)))
        compose.waitUntil(10_000) { start.runtime.hostState(ObservedState.hostA)?.roster?.phase == RosterClientPhase.READY }
        runBlocking { start.runtime.subscribeRoster(ObservedState.hostA) }
        compose.waitUntil(10_000) {
            start.runtime.hostState(ObservedState.hostA)?.roster?.projection?.let {
                it.state == RosterProjectionState.CURRENT && it.hostRunId == ObservedState.runA
            } == true
        }
        return owner
    }

    /** Open a clone form on owner A; its receipt must name the live CURRENT owner run. */
    private fun openClone(start: ClientApplicationController, provider: CreateProviderChoice? = null): CreateSessionDialog {
        openOn(start, ObservedState.hostA)
        provider?.let { compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(it)) } }
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl(url))) }
        val form = start.form()
        assertEquals("the receipt names the owner run production submits against",
            ObservedState.runA, form.proof.target.hostRunId)
        commit(form.proof)
        return form
    }

    /** Submit through the production intent and wait for the sent request and its pending text. */
    private fun submitClone(start: ClientApplicationController, owner: ScriptedOwner): CreateSessionDialog {
        val form = openClone(start)
        compose.runOnIdle {
            start.intent(ClientIntent.SubmitSessionCreate(ObservedState.hostA, form.workspaceDraft, form.proof,
                CreateProviderChoice.Pi, clone = form.cloneRequest))
        }
        compose.waitUntil(10_000) {
            owner.createRequests().size == 1 && start.status.value == "CREATE: pending owner outcome"
        }
        assertEquals(form.cloneRequest, owner.createRequests().single().clone)
        return form
    }

    /** Wait until the controller has settled and retired [activation], then project it. */
    private fun awaitSettled(start: ClientApplicationController, activation: AcceptedCreateActivation) {
        compose.waitUntil(10_000) { submitted(start) == null && !activation.mayActivate }
        compose.runOnIdle { refresh(start) }
    }

    /**
     * The exact state the admission step leaves for a clone form submitted against the
     * live CURRENT owner run: the captured activation, admitted with its pending
     * create, as the controller's current submit.
     */
    private fun admittedClone(
        start: ClientApplicationController,
        provider: CreateProviderChoice? = null,
    ): Pair<AcceptedCreateActivation, OperationContextHandle> {
        val form = openClone(start, provider)
        val activation = requireNotNull(AcceptedCreateActivation.capture(
            ObservedState.hostA, DIRECT_GENERATION, ObservedState.runA, form.workspaceDraft, form,
            requireNotNull(FrozenAction.capture(form.proof)), ClientRoute.Sessions, clone = form.cloneRequest,
        ))
        activation.admitted(RosterPendingOperation(RosterOperationKind.CREATE, request, ObservedState.runA,
            sequence = 1, deadlineAtMs = 100))
        compose.runOnIdle {
            val field = ClientApplicationController::class.java.getDeclaredField("submittedCreate")
            field.isAccessible = true
            field.set(start, activation)
        }
        return activation to OperationContextHandle(
            operationContext(ObservedState.hostA, DIRECT_GENERATION, form.proof, activation), form.proof)
    }

    /** The controller's private context, with the receipt it carries. */
    private class OperationContextHandle(val value: Any, private val receipt: UiActionProof) {
        fun proof(): UiActionProof = receipt
    }

    @Suppress("UNCHECKED_CAST")
    private fun busyForms(start: ClientApplicationController): MutableSet<UiActionProof> {
        val field = ClientApplicationController::class.java.getDeclaredField("busyForms")
        field.isAccessible = true
        return field.get(start) as MutableSet<UiActionProof>
    }

    private fun assertNoActivationOrResend(
        start: ClientApplicationController,
        activation: AcceptedCreateActivation,
        owner: ScriptedOwner,
    ) {
        assertNull("the submit is retired", submitted(start))
        assertFalse(activation.mayActivate)
        val field = ClientApplicationController::class.java.getDeclaredField("createdActivation")
        field.isAccessible = true
        assertNull("no row is activated", field.get(start))
        assertTrue(start.ui.value.dialogs.createSession != null)
        assertTrue("never resent", owner.createRequests().size <= 1)
    }

    /**
     * The controller's private per-operation context. [HostId] is an inline value
     * class, so its real (private, non-synthetic) constructor takes the id's string.
     */
    private fun operationContext(host: HostId, generation: Long, proof: UiActionProof,
                                 created: AcceptedCreateActivation): Any {
        val type = ClientApplicationController::class.java.declaredClasses.single { it.simpleName == "OperationContext" }
        val ctor = type.declaredConstructors.single { !it.isSynthetic }
        ctor.isAccessible = true
        val parameters = ctor.parameterTypes
        val args = arrayOfNulls<Any>(parameters.size)
        args[0] = host.value
        args[1] = generation
        args[2] = proof
        args[parameters.indexOfFirst { it == AcceptedCreateActivation::class.java }] = created
        return ctor.newInstance(*args)
    }

    /** The production settlement entry an accepted operation's result reaches. */
    private fun finish(
        controller: ClientApplicationController,
        context: OperationContextHandle,
        event: RosterClientEvent.OperationSettled,
    ) {
        val method = ClientApplicationController::class.java.declaredMethods.single {
            it.name == "finish" && it.parameterCount == 2
        }
        method.isAccessible = true
        method.invoke(controller, context.value, event)
    }

    /** The real root screen with diagnostic messaging off, as shipped by default. */
    private fun render(controller: ClientApplicationController) {
        compose.setContent {
            val state by controller.ui.collectAsState()
            val status by controller.status.collectAsState()
            RootUIScreen(
                state = state,
                onIntent = { intent -> if (intent !is ClientIntent.UiCoverageChanged) controller.intent(intent) },
                onTerminalKey = {},
                onTerminalPaste = {},
                terminalContent = {},
                status = status,
                debugInputMessagingEnabled = false,
            )
        }
        compose.waitForIdle()
    }

    /**
     * Build the production controller over the synthetic observations. With
     * [consumeRuntimeEvents] it is also started on the main thread, after those
     * observations are installed, so its own runtime-event consumer settles every
     * operation a real lane reports, exactly as in production.
     */
    private fun start(consumeRuntimeEvents: Boolean = false): ClientApplicationController {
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
        installRuntimeObservation(built.runtime, ObservedState.runtime())
        setRegistrySnapshot(registry, ObservedState.registry())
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

    private fun refresh(controller: ClientApplicationController) {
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
     * the next projection honestly sees three hosts with no roster, no acknowledged
     * capability, and no advertised catalog — the create form then offers only Pi and the
     * native choice can never be admitted or preserved.
     *
     * This scenario installs no lane by contract (no transport and no owner operation),
     * so the runtime's internal publication target is pointed at a separate flow nothing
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

    private object ObservedState {
        /** An owner that acknowledged clone beside mkdir and both create lanes. */
        val hostA = HostId.parse("clone-controller-a")
        /** An older owner: mkdir and Pi create, but it has never heard of clone. */
        val hostC = HostId.parse("clone-controller-c")
        /** A native-only owner that acknowledged clone. */
        val hostE = HostId.parse("clone-controller-e")
        val runA = "11111111-1111-4111-8111-111111111111"
        val runC = "33333333-3333-4333-8333-333333333333"
        val runE = "55555555-5555-4555-8555-555555555555"
        val target = NativeCliTarget("claude", NativeCliBackend.CLAUDE, "Claude default")
        val codex = NativeCliTarget("codex", NativeCliBackend.CODEX, "Codex default")
        val scopeA = NativeCatalogScope(runA, 1L, 1L)
        val scopeE = NativeCatalogScope(runE, 1L, 1L)
        val supporting = listOf(
            RosterWire.CLOSE_CAPABILITY,
            RosterWire.CREATE_CAPABILITY,
            RosterWire.NATIVE_CAPABILITY,
            RosterWire.NATIVE_NAME_CAPABILITY,
            RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
            RosterWire.CREATE_WORKSPACE_CAPABILITY,
            RosterWire.CLONE_WORKSPACE_CAPABILITY,
        )
        val legacyPi = listOf(
            RosterWire.CLOSE_CAPABILITY, RosterWire.CREATE_CAPABILITY, RosterWire.CREATE_WORKSPACE_CAPABILITY,
        )
        val nativeOnly = supporting - RosterWire.CREATE_CAPABILITY

        fun registry() = ConnectionRegistrySnapshot(
            generation = 1,
            settingsGeneration = 1,
            foreground = true,
            autoReconnectEnabled = false,
            viewerRemoteInputEnabled = false,
            identity = DeviceIdentityObservation.NeverInitialized,
            storage = StorageObservation(StorageHandleState(available = true), StorageHandleState(available = true)),
            hosts = listOf(hostA, hostC, hostE).mapIndexed { index, hostId ->
                HostConnectionSnapshot(
                    hostId, Endpoint("clone-controller-$index.invalid", 8443), "Clone owner $index",
                    HostConnectionPhase.CONNECTED, HostConnectionReason.NONE,
                    generation = 1, previouslyConnected = true, reconnectSuppressed = false,
                    autoEligible = false, peerFingerprint = null,
                )
            },
            pendingConsents = emptyList(),
            notice = null,
        )

        fun runtime(staleRosterOnA: Boolean = false, catalogEpochA: Long = 1L) = ClientRuntimeState(
            hosts = listOf(
                HostRuntimeState(hostA, DIRECT_GENERATION, HostLanePhase.ATTACHED,
                    roster(hostA, runA, NativeCatalogScope(runA, 1L, catalogEpochA), listOf(target), supporting,
                        stale = staleRosterOnA)),
                HostRuntimeState(hostC, DIRECT_GENERATION, HostLanePhase.ATTACHED, roster(hostC, runC, null, emptyList(), legacyPi)),
                HostRuntimeState(hostE, DIRECT_GENERATION, HostLanePhase.ATTACHED, roster(
                    hostE, runE, scopeE, listOf(target, codex), nativeOnly,
                )),
            ),
            selection = null,
            pendingSelection = null,
            rememberedTarget = null,
            restoreArmed = false,
            visibility = VisibilitySnapshot(appForeground = true, terminalInputCovered = true),
            viewport = null,
            inputPolicy = io.github.rfairburn.pireviewgate.core.client.content.ContentInputPolicy(false, 0),
            terminalInputAdmissionOpen = false,
            closed = false,
        )

        private fun roster(
            hostId: HostId,
            run: String,
            scope: NativeCatalogScope?,
            targets: List<NativeCliTarget>,
            capabilities: List<String>,
            stale: Boolean = false,
        ): RosterClientState = RosterClientState(
            hostId = hostId.value,
            generation = 1,
            // A stale roster is an ended subscription on a still-negotiated lane.
            phase = if (stale) RosterClientPhase.READY else RosterClientPhase.SUBSCRIBED,
            projection = RosterProjection(
                state = if (stale) RosterProjectionState.STALE else RosterProjectionState.CURRENT,
                rows = listOf(RemoteSessionMetadata(
                    id = "workspace-row",
                    label = "Synthetic row",
                    workspace = "/synthetic/existing",
                    lifecycle = RosterLifecycle.ALIVE,
                    hasLiveProcess = true,
                    inputSurface = false,
                )),
                hostRunId = run,
                revision = 1L,
                subscriptionId = if (stale) null else "synthetic-clone-$run",
                reason = if (stale) RosterStalenessReason.SOURCE_UNAVAILABLE else null,
                nativeCliTargets = targets,
                nativeCatalogScope = scope,
            ),
            subscriptionId = if (stale) null else "synthetic-clone-$run",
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
        )
    }
}

/**
 * A scripted owner on one in-memory APP-lane channel: it acknowledges the offered
 * capabilities it supports, publishes one CURRENT snapshot for [run] on subscribe,
 * confirms an unsubscribe, records every frame it is sent, and answers a create only
 * when the test says so. [lose] ends the channel the way a lost route does.
 */
private class ScriptedOwner(private val run: String, private val supported: List<String>) : PeerByteChannel {
    override val peerKey: PeerKey = PeerKey.fromSpkiDer(
        KeyPairGenerator.getInstance("EC").apply { initialize(256) }.generateKeyPair().public.encoded,
    )
    override val lane: PeerAppLane = PeerAppLane.APP
    override val label: String? = null
    override val bufferedAmount: Int = 0
    override val closed: Deferred<PeerChannelClose> = CompletableDeferred()
    private val inbound = KChannel<ByteArray>(KChannel.UNLIMITED)
    private val received = CopyOnWriteArrayList<RosterFrame>()
    @Volatile private var subscription: String? = null

    override suspend fun send(bytes: ByteArray, writeGuard: PeerSendGuard, receipt: PeerSendReceipt) {
        val frame = RosterProtocol.decode(bytes)
        received += frame
        when (frame) {
            is RosterFrame.Hello -> deliver(RosterFrame.HelloAck(RosterWire.SERVICE, RosterWire.MAJOR, RosterWire.MINOR,
                frame.capabilities.filter { it == RosterWire.REQUIRED_CAPABILITY || it in supported }))
            is RosterFrame.Subscribe -> {
                subscription = frame.subscriptionId
                snapshot(frame.subscriptionId)
            }
            is RosterFrame.Unsubscribe -> deliver(RosterFrame.Unsubscribed(frame.subscriptionId))
            else -> Unit // A create request is recorded and left pending for the test to answer.
        }
    }

    override suspend fun receive(): ByteArray? = inbound.receiveCatching().getOrNull()

    override suspend fun close() {
        inbound.close()
    }

    fun createRequests(): List<RosterFrame.CreateRequest> = received.filterIsInstance<RosterFrame.CreateRequest>()

    fun answerCreate(requestId: String, outcome: OwnerCreateFacts) = deliver(RosterFrame.CreateResult(requestId, outcome))

    /** The owner ends the subscription on its own side; the channel stays open. */
    fun endSubscription() = deliver(RosterFrame.Failure(RosterWireErrorCode.UNAVAILABLE, subscription))

    fun lose() {
        inbound.close()
    }

    private fun deliver(frame: RosterFrame) {
        inbound.trySend(RosterProtocol.encode(frame))
    }

    private fun snapshot(id: String) {
        val row = RemoteSessionMetadata(
            id = "workspace-row",
            label = "Synthetic row",
            workspace = "/synthetic/existing",
            lifecycle = RosterLifecycle.ALIVE,
            hasLiveProcess = true,
            inputSurface = false,
        )
        deliver(RosterFrame.SnapshotBegin(subscriptionId = id, transferId = "transfer-1", hostRunId = run,
            revision = 1L, totalRows = 1L, pageCount = 1L))
        deliver(RosterFrame.SnapshotPage(subscriptionId = id, transferId = "transfer-1", pageIndex = 0L, rows = listOf(row)))
        deliver(RosterFrame.SnapshotEnd(subscriptionId = id, transferId = "transfer-1", revision = 1L, totalRows = 1L))
    }
}
