package io.github.rfairburn.pireviewgate.ui

import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.rfairburn.pireviewgate.client.application.ClientApplicationController
import io.github.rfairburn.pireviewgate.core.client.application.AcceptedCreateActivation
import io.github.rfairburn.pireviewgate.core.client.application.FrozenAction
import io.github.rfairburn.pireviewgate.core.client.roster.*
import io.github.rfairburn.pireviewgate.core.client.runtime.*
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneFailureReason
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneWorkspaceRequest
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerCreateFacts
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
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
import io.github.rfairburn.pireviewgate.ui.client.RootUIScreen
import io.github.rfairburn.pireviewgate.ui.WorkspaceObservedState as ObservedState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.channels.Channel as KChannel
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.security.KeyPairGenerator
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The production controller's explicit New Session clone mode (#857): every mode
 * change and clone draft retires and rebinds the form receipt, the URL and branch
 * drafts are verbatim and survive mode changes, the existing checkbox intent still
 * switches modes, a held clone choice survives an owner change and blocks submit on
 * an owner that cannot honour it, an invalid or mismatched clone submit is refused,
 * and a reopened form starts at "Use existing" again. The clone result cases also
 * attach a real roster lane over a scripted in-memory owner channel, so the owner run
 * comes from the same live lane production reads, and render the real root screen
 * with diagnostic messaging off. No host, network transport, owner process, or Git
 * is involved.
 */
@RunWith(AndroidJUnit4::class)
class CloneWorkspaceControllerComponentTest : WorkspaceControllerHarness() {
    override fun registryObservation() = ObservedState.registry()
    override fun runtimeObservation() = ObservedState.runtime()

    private val url = "https://git.example.test/team/repo.git"
    private val request = "clone-request-1"
    /** Scripted owner channels this test attached; each is lost before the harness teardown. */
    private val scriptedOwners = CopyOnWriteArrayList<ScriptedOwner>()

    @After fun loseOwners() {
        scriptedOwners.forEach { it.lose() }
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
        // The older owner supports mkdir, so a silent downgrade to it would be possible.
        observe(start, ObservedState.runtime(mkdirOnC = true))
        openOn(start, ObservedState.hostA)
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl(url))) }

        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostC)) }
        val held = start.form()
        assertEquals(true, held.selectedOwner?.createWorkspaceEligible)
        assertEquals(false, held.selectedOwner?.cloneWorkspaceEligible)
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
        val busy = busyForms(start)
        compose.runOnIdle { busy.add(form.proof) }
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.CloneUrl(url))) }
        assertEquals("an admitting form is never edited", CreateWorkspaceMode.EXISTING, start.form().workspaceMode)
        assertEquals("", start.form().cloneUrlDraft)
        assertSame(form.proof, start.form().proof)
        compose.runOnIdle { busy.remove(form.proof) }
    }

    /**
     * After "pending owner outcome" is shown the channel is lost, so the lane settles
     * the sent request as unknown on an unchanged route generation. The dismiss-only
     * result shows the destination inspection advice; the diagnostic slot replaces
     * only its own pending text. Covering New Session retires its receipt, so
     * dismissing the result keeps the owner and drafts but requires a fresh receipt.
     */
    @Test fun aCloneLostAfterPendingTextShowsDefaultVisibleInspectionAdvice() {
        val start = start(consumeRuntimeEvents = true)
        val owner = attachOwner(start)
        val form = submitClone(start, owner)
        val activation = requireNotNull(submitted(start))

        owner.lose()
        awaitSettled(start, activation)

        assertDismissOnlyResult(start, activation, owner, CloneCreateNotice.NotStarted)
        assertTrue(start.ui.value.dialogs.isCovered(ClientDialogKind.CREATE_SESSION))
        assertFalse("the covered form's receipt is retired", form.proof.isCurrent)
        assertTrue(start.status.value.orEmpty().contains("check the destination on the host before retrying"))

        assertRendered(start, "the request was not retried", "finished or partial clone in the destination")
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
     * The owner ends the roster subscription while the clone is pending and the lane
     * stays attached on the same route generation. Its later `clone-failed` still
     * arrives, but New Session drops an owner-bound notice once no CURRENT run backs
     * it, so the dismiss-only result shows it without claiming the connection changed.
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
        observe(start, ObservedState.runtime(staleRosterOnA = true))
        assertEquals(RosterFreshness.STALE, start.ui.value.hostState(ObservedState.hostA)?.roster?.freshness)
        // The busy form keeps its submitted owner binding until settlement releases the receipt.
        assertEquals("the busy form keeps its submitted owner run", ObservedState.runA,
            start.form().selectedOwner?.hostRunId)

        owner.answerCreate(requestId, OwnerCreateFacts.CloneFailed(CloneFailureReason.TIMEOUT))
        awaitSettled(start, activation)

        assertNull("the settled form no longer has a CURRENT owner run", start.form().selectedOwner?.hostRunId)
        assertDismissOnlyResult(start, activation, owner, CloneCreateNotice.Failed(CloneFailureReason.TIMEOUT))
        assertRendered(start, "Git clone timed out.")
        compose.onAllNodesWithText("connection changed", substring = true).assertCountEquals(0)
    }

    /**
     * The settlement reaches the controller before its admission returned, so no
     * pending text was ever shown. Which of the two runs first cannot be forced on a
     * real lane, so the activation takes exactly the admitted state the admission step
     * gives it and the buffered settlement enters the production settlement entry
     * directly, as the operation tracker does. The diagnostic slot keeps its newer
     * feedback.
     */
    @Test fun aCloneSettledBeforeAdmissionReturnedStillShowsItsResult() {
        val start = start(consumeRuntimeEvents = true)
        val owner = attachOwner(start)
        val admitted = admittedClone(start)
        compose.runOnIdle { start.report("SAVED: earlier feedback") }
        owner.lose()
        compose.waitUntil(10_000) { start.runtime.hostState(ObservedState.hostA)?.lane != HostLanePhase.ATTACHED }

        settleCloneFailed(start, admitted, CloneFailureReason.GIT)

        assertEquals("newer feedback is never overwritten", "SAVED: earlier feedback", start.status.value)
        assertDismissOnlyResult(start, admitted.activation, owner, CloneCreateNotice.Failed(CloneFailureReason.GIT))
        assertRendered(start, "Git clone failed.")
    }

    /**
     * `clone-failed` on a live, CURRENT owner run. The in-form copy can sit below the
     * form's scroll viewport on a short screen, so the result is also shown outside
     * that body. The drafts stay on the form.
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
        assertDismissOnlyResult(start, activation, owner, failed, inForm = failed)
        assertEquals(form.cloneRequest, start.form().cloneRequest)

        render(start)
        compose.onNode(hasText("Clone result") and hasAnyAncestor(isDialog())).assertIsDisplayed()
        assertSomeDisplayed(hasText("Git clone failed.", substring = true))
        assertSomeDisplayed(hasText("partial files stay in the destination", substring = true))
    }

    /**
     * The native catalog changes while a native clone is pending. The busy form keeps
     * its exact receipt; the next reconciliation after the settled `clone-failed`
     * withdraws the native choice and with it the in-form copy, while the dismiss-only
     * result stays.
     */
    @Test fun aNativeCatalogChangeNeverHidesTheCloneResult() {
        val start = start(consumeRuntimeEvents = true)
        val owner = attachOwner(start)
        val native = CreateProviderSelection.choiceOf(ObservedState.target, ObservedState.scopeA)
        val admitted = admittedClone(start, native)
        val busy = busyForms(start)
        compose.runOnIdle { busy.add(admitted.proof) }
        observe(start, ObservedState.runtime(catalogEpochA = 2L))
        assertEquals("a busy form is never rebound", native, start.form().provider)

        settleCloneFailed(start, admitted, CloneFailureReason.GIT)

        assertNull("the changed catalog withdraws the native choice", start.form().provider)
        assertDismissOnlyResult(start, admitted.activation, owner, CloneCreateNotice.Failed(CloneFailureReason.GIT))
        assertRendered(start, "Git clone failed.")
    }

    /** Change the runtime projection the controller reads, as production publishes it, and project it. */
    private fun observe(start: ClientApplicationController, state: ClientRuntimeState) = compose.runOnIdle {
        requireNotNull(observedRuntime).value = state
        refresh(start)
    }

    /** Attach the scripted owner's APP channel and wait for its CURRENT owner run. */
    private fun attachOwner(start: ClientApplicationController): ScriptedOwner {
        val owner = ScriptedOwner(ObservedState.runA, ObservedState.supporting, ObservedState.row)
            .also { scriptedOwners += it }
        assertEquals(HostAttachResult.Accepted,
            start.runtime.attachHost(HostChannelBinding(ObservedState.hostA, owner, ObservedState.generation)))
        compose.waitUntil(10_000) { start.runtime.hostState(ObservedState.hostA)?.roster?.phase == RosterClientPhase.READY }
        runBlocking { start.runtime.subscribeRoster(ObservedState.hostA) }
        compose.waitUntil(10_000) {
            start.runtime.hostState(ObservedState.hostA)?.roster?.projection?.let {
                it.state == RosterProjectionState.CURRENT && it.hostRunId == ObservedState.runA
            } == true
        }
        return owner
    }

    /** Open a committed clone form on owner A; its receipt must name the live CURRENT owner run. */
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

    /** A captured clone activation, its committed receipt, and the controller's private operation context. */
    private class Admitted(val activation: AcceptedCreateActivation, val proof: UiActionProof, val context: Any)

    /**
     * The exact state the admission step leaves for a clone form submitted against the
     * live CURRENT owner run: the captured activation, admitted with its pending
     * create, as the controller's current submit.
     */
    private fun admittedClone(start: ClientApplicationController, provider: CreateProviderChoice? = null): Admitted {
        val form = openClone(start, provider)
        val activation = requireNotNull(AcceptedCreateActivation.capture(
            ObservedState.hostA, ObservedState.generation, ObservedState.runA, form.workspaceDraft, form,
            requireNotNull(FrozenAction.capture(form.proof)), ClientRoute.Sessions, clone = form.cloneRequest,
        ))
        activation.admitted(RosterPendingOperation(RosterOperationKind.CREATE, request, ObservedState.runA,
            sequence = 1, deadlineAtMs = 100))
        compose.runOnIdle {
            val field = ClientApplicationController::class.java.getDeclaredField("submittedCreate")
            field.isAccessible = true
            field.set(start, activation)
        }
        // The private OperationContext. HostId is an inline value class, so its real
        // (private, non-synthetic) constructor takes the id's string.
        val type = ClientApplicationController::class.java.declaredClasses.single { it.simpleName == "OperationContext" }
        val ctor = type.declaredConstructors.single { !it.isSynthetic }
        ctor.isAccessible = true
        val args = arrayOfNulls<Any>(ctor.parameterTypes.size)
        args[0] = ObservedState.hostA.value
        args[1] = ObservedState.generation
        args[2] = form.proof
        args[ctor.parameterTypes.indexOfFirst { it == AcceptedCreateActivation::class.java }] = activation
        return Admitted(activation, form.proof, ctor.newInstance(*args))
    }

    /** Hand an owner `clone-failed` for [admitted] to the production settlement entry, then project it. */
    private fun settleCloneFailed(start: ClientApplicationController, admitted: Admitted, reason: CloneFailureReason) {
        val event = RosterClientEvent.OperationSettled(RosterOperationKind.CREATE, request, ObservedState.runA,
            RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(OwnerCreateFacts.CloneFailed(reason))))
        val finish = ClientApplicationController::class.java.declaredMethods.single {
            it.name == "finish" && it.parameterCount == 2
        }
        finish.isAccessible = true
        compose.runOnIdle {
            finish.invoke(start, admitted.context, event)
            refresh(start)
        }
    }

    /**
     * [expected] is the dismiss-only result and [inForm] the form's own copy; the
     * submit is retired, no row is activated, the form stays open, and nothing is resent.
     */
    private fun assertDismissOnlyResult(
        start: ClientApplicationController,
        activation: AcceptedCreateActivation,
        owner: ScriptedOwner,
        expected: CloneCreateNotice,
        inForm: CloneCreateNotice? = null,
    ) {
        assertEquals(expected, start.ui.value.dialogs.cloneRouteResult)
        assertEquals(inForm, start.form().cloneNotice)
        assertNoActivationOrResend(start, activation, owner)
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

    /** Render with diagnostics off: [reason] is on screen exactly once and [advice] is displayed. */
    private fun assertRendered(
        start: ClientApplicationController,
        reason: String,
        advice: String = "partial files stay in the destination",
    ) {
        render(start)
        compose.onAllNodesWithText(reason, substring = true).assertCountEquals(1)
        compose.onNodeWithText(advice, substring = true).assertIsDisplayed()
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
}

/**
 * A scripted owner on one in-memory APP-lane channel: it acknowledges the offered
 * capabilities it supports, publishes one CURRENT snapshot of [row] for [run] on
 * subscribe, confirms an unsubscribe, records every frame it is sent, and answers a
 * create only when the test says so. [lose] ends the channel the way a lost route does.
 */
internal class ScriptedOwner(
    private val run: String,
    private val supported: List<String>,
    private val row: RemoteSessionMetadata,
) : PeerByteChannel {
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

    fun nativeRenameRequests(): List<RosterFrame.NativeRenameRequest> =
        received.filterIsInstance<RosterFrame.NativeRenameRequest>()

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
        deliver(RosterFrame.SnapshotBegin(subscriptionId = id, transferId = "transfer-1", hostRunId = run,
            revision = 1L, totalRows = 1L, pageCount = 1L))
        deliver(RosterFrame.SnapshotPage(subscriptionId = id, transferId = "transfer-1", pageIndex = 0L, rows = listOf(row)))
        deliver(RosterFrame.SnapshotEnd(subscriptionId = id, transferId = "transfer-1", revision = 1L, totalRows = 1L))
    }
}
