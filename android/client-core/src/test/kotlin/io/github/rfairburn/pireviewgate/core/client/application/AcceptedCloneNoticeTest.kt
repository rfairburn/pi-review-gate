package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientEvent
import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientPhase
import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientState
import io.github.rfairburn.pireviewgate.core.client.roster.RosterNotSentReason
import io.github.rfairburn.pireviewgate.core.client.roster.RosterOperationKind
import io.github.rfairburn.pireviewgate.core.client.roster.RosterOwnerOutcome
import io.github.rfairburn.pireviewgate.core.client.roster.RosterPendingOperation
import io.github.rfairburn.pireviewgate.core.client.roster.RosterProjection
import io.github.rfairburn.pireviewgate.core.client.roster.RosterProjectionState
import io.github.rfairburn.pireviewgate.core.client.roster.RosterRequestResult
import io.github.rfairburn.pireviewgate.core.client.runtime.HostLanePhase
import io.github.rfairburn.pireviewgate.core.client.runtime.HostRuntimeState
import io.github.rfairburn.pireviewgate.core.client.ui.ClientRoute
import io.github.rfairburn.pireviewgate.core.client.ui.CloneCreateNotice
import io.github.rfairburn.pireviewgate.core.client.ui.CreateSessionDialog
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.MutableUiActionProof
import io.github.rfairburn.pireviewgate.core.client.ui.OwnerChoice
import io.github.rfairburn.pireviewgate.core.client.ui.UiActionTargetToken
import io.github.rfairburn.pireviewgate.core.client.ui.UiProofScreen
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneFailureReason
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneWorkspaceRequest
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerCreateFacts
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame

/**
 * The clone result on the still-open New Session form (#857). Only the exact
 * submitted clone form gets a notice: the owner's fixed failure reason, or — for
 * any other sent-and-not-started answer, including an unknown outcome — the advice
 * to inspect the destination before retrying. A never-sent request and a started
 * session leave no clone notice, an edited clone choice is never labeled, and the
 * accepted activation is captured only for the exact clone choice. Synthetic only.
 */
class AcceptedCloneNoticeTest {

    private val host = HostId.parse("owner-a")
    private val run = "run-1"
    private val workspace = "/srv/owner/new-clone"
    private val request = "request-1"
    private val sequence = AtomicLong(0L)
    private val clone = CloneWorkspaceRequest("https://git.example.test/team/repo.git", "main")

    private fun dialog(cloneWorkspace: Boolean = true): CreateSessionDialog {
        val proof = MutableUiActionProof(
            UiActionTargetToken(UiProofScreen.SESSION_CREATE, host, hostRunId = run, generation = sequence.incrementAndGet()),
        ).also {
            val epoch = it.beginDraw()
            it.setCriticalIdentityReadable(true)
            it.markCommitted(epoch)
        }
        return CreateSessionDialog(
            owners = listOf(OwnerChoice(host, "Owner A", "10.0.0.1:8443", HostConnectionState.CONNECTED,
                createEligible = true, createWorkspaceEligible = true, cloneWorkspaceEligible = true)),
            selectedHostId = host,
            workspaceDraft = workspace,
            proof = proof,
            cloneWorkspace = cloneWorkspace,
            cloneUrlDraft = clone.url,
            cloneBranchDraft = clone.branch.orEmpty(),
        )
    }

    private fun captured(form: CreateSessionDialog = dialog()): AcceptedCreateActivation {
        val frozen = assertNotNull(FrozenAction.capture(form.proof))
        val activation = assertNotNull(
            AcceptedCreateActivation.capture(host, 9, run, workspace, form, frozen, ClientRoute.Sessions,
                clone = form.cloneRequest),
        )
        activation.admitted(RosterPendingOperation(RosterOperationKind.CREATE, request, run, sequence = 1, deadlineAtMs = 100))
        return activation
    }

    private fun settled(result: RosterRequestResult) =
        RosterClientEvent.OperationSettled(RosterOperationKind.CREATE, request, run, result)

    private fun owner(facts: OwnerCreateFacts) =
        settled(RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(facts)))

    @Test
    fun `each owner clone failure notices the exact submitted form with its fixed reason`() {
        for (reason in CloneFailureReason.entries) {
            val form = dialog()
            val noticed = captured(form).settledCreateNotice(owner(OwnerCreateFacts.CloneFailed(reason)), form)
            assertEquals(CloneCreateNotice.Failed(reason), noticed?.cloneNotice)
            assertEquals(form, noticed?.copy(cloneNotice = null), "only the notice differs")
        }
    }

    @Test
    fun `any other sent-and-not-started answer advises inspection before retrying`() {
        for (event in listOf(
            owner(OwnerCreateFacts.Refused),
            owner(OwnerCreateFacts.Unconfirmed),
            owner(OwnerCreateFacts.Unknown),
            settled(RosterRequestResult.Unknown),
        )) {
            val form = dialog()
            assertEquals(CloneCreateNotice.NotStarted, captured(form).settledCreateNotice(event, form)?.cloneNotice)
        }
    }

    @Test
    fun `a never-sent clone or a started session leaves no clone notice`() {
        for (event in listOf(
            settled(RosterRequestResult.NotSent(RosterNotSentReason.CAPABILITY_UNSUPPORTED)),
            owner(OwnerCreateFacts.Started(run, "row-cloned")),
        )) {
            val form = dialog()
            val noticed = requireNotNull(captured(form).settledCreateNotice(owner(OwnerCreateFacts.CloneFailed(CloneFailureReason.GIT)), form))
            assertNull(captured(noticed).settledCreateNotice(event, noticed)?.cloneNotice)
        }
    }

    @Test
    fun `a plain create never gains a clone notice`() {
        val form = dialog(cloneWorkspace = false)
        val activation = captured(form)
        assertNull(activation.clone)
        assertSame(form, activation.settledCreateNotice(owner(OwnerCreateFacts.Refused), form))
    }

    @Test
    fun `an edited clone choice is never labeled by a late result`() {
        val form = dialog()
        val activation = captured(form)
        val edited = form.copy(cloneUrlDraft = "https://git.example.test/team/other.git")
        assertSame(edited, activation.settledCreateNotice(owner(OwnerCreateFacts.CloneFailed(CloneFailureReason.GIT)), edited))
        val switched = form.copy(cloneWorkspace = false)
        assertSame(switched, activation.settledCreateNotice(owner(OwnerCreateFacts.Refused), switched))
    }

    @Test
    fun `the activation is captured only for the exact clone choice of the form`() {
        val form = dialog()
        val frozen = assertNotNull(FrozenAction.capture(form.proof))
        assertNull(AcceptedCreateActivation.capture(host, 9, run, workspace, form, frozen, ClientRoute.Sessions))
        assertNull(AcceptedCreateActivation.capture(host, 9, run, workspace, form, frozen, ClientRoute.Sessions,
            clone = CloneWorkspaceRequest(clone.url)))
        assertEquals(clone, AcceptedCreateActivation.capture(host, 9, run, workspace, form, frozen, ClientRoute.Sessions,
            clone = clone)?.clone)
    }

    @Test
    fun `a clone whose route was lost after the write gets fixed advice and nothing else`() {
        val form = dialog()
        val activation = captured(form)
        assertEquals(CloneCreateNotice.NotStarted, activation.routeLostCloneNotice(settled(RosterRequestResult.Unknown)))
        for (facts in listOf<OwnerCreateFacts>(OwnerCreateFacts.Refused, OwnerCreateFacts.Unconfirmed, OwnerCreateFacts.Unknown)) {
            assertEquals(CloneCreateNotice.NotStarted, activation.routeLostCloneNotice(owner(facts)))
        }
        assertEquals(
            CloneCreateNotice.Failed(CloneFailureReason.TIMEOUT),
            activation.routeLostCloneNotice(owner(OwnerCreateFacts.CloneFailed(CloneFailureReason.TIMEOUT))),
        )
        // The decision mints no row, activation, or form change.
        assertNull(activation.returnedRow)
        assertEquals(false, activation.mayActivate)
    }

    @Test
    fun `route-lost advice is never given for an unsent, started, foreign, plain, or cancelled create`() {
        val activation = captured(dialog())
        assertNull(activation.routeLostCloneNotice(settled(RosterRequestResult.NotSent(RosterNotSentReason.NOT_READY))))
        assertNull(activation.routeLostCloneNotice(owner(OwnerCreateFacts.Started(run, "row-cloned"))))
        assertNull(activation.routeLostCloneNotice(
            RosterClientEvent.OperationSettled(RosterOperationKind.CREATE, "request-other", run, RosterRequestResult.Unknown),
        ))
        assertNull(activation.routeLostCloneNotice(
            RosterClientEvent.OperationSettled(RosterOperationKind.CREATE, request, "run-other", RosterRequestResult.Unknown),
        ))
        assertNull(captured(dialog(cloneWorkspace = false)).routeLostCloneNotice(settled(RosterRequestResult.Unknown)))
        activation.cancel()
        assertNull(activation.routeLostCloneNotice(settled(RosterRequestResult.Unknown)))
    }

    @Test
    fun `the route-lost status replaces only this current submit's own pending text`() {
        val pending = "CREATE: pending owner outcome"
        val lost = settled(RosterRequestResult.Unknown)
        val activation = captured(dialog())
        assertEquals(
            CloneCreateNotice.NotStarted,
            AcceptedCreateActivation.routeLostCloneStatus(activation, activation, lost, pending, pending),
        )
        // A newer operation's feedback is never overwritten.
        assertNull(AcceptedCreateActivation.routeLostCloneStatus(activation, activation, lost, "RENAME: renamed", pending))
        // A newer create submit owns the status now.
        val newer = captured(dialog())
        assertNull(AcceptedCreateActivation.routeLostCloneStatus(activation, newer, lost, pending, pending))
        assertNull(AcceptedCreateActivation.routeLostCloneStatus(activation, null, lost, pending, pending))
        // No create at all.
        assertNull(AcceptedCreateActivation.routeLostCloneStatus(null, null, lost, pending, pending))
        // A plain create keeps the existing silent fence.
        val plain = captured(dialog(cloneWorkspace = false))
        assertNull(AcceptedCreateActivation.routeLostCloneStatus(plain, plain, lost, pending, pending))
    }

    @Test
    fun `the route-lost result needs no pending text and covers a lane lost on the same generation`() {
        val lost = settled(RosterRequestResult.Unknown)
        val activation = captured(dialog())
        // Diagnostic text plays no part: a settlement processed before admission
        // returned (no pending text ever shown) still gets the default-visible result.
        assertEquals(
            CloneCreateNotice.NotStarted,
            AcceptedCreateActivation.routeLostCloneResult(activation, activation, lost, routeLost = true),
        )
        assertNull(AcceptedCreateActivation.routeLostCloneStatus(activation, activation, lost, null, "CREATE: pending owner outcome"))
        assertEquals(
            CloneCreateNotice.Failed(CloneFailureReason.GIT),
            AcceptedCreateActivation.routeLostCloneResult(activation, activation,
                owner(OwnerCreateFacts.CloneFailed(CloneFailureReason.GIT)), routeLost = true),
        )
        // A live route keeps the ordinary in-form path.
        assertNull(AcceptedCreateActivation.routeLostCloneResult(activation, activation, lost, routeLost = false))
        // Never for a retired or foreign submit, a plain create, an unsent or started
        // answer, or a cancelled activation; nothing is resent or activated.
        assertNull(AcceptedCreateActivation.routeLostCloneResult(activation, captured(dialog()), lost, routeLost = true))
        assertNull(AcceptedCreateActivation.routeLostCloneResult(activation, null, lost, routeLost = true))
        assertNull(AcceptedCreateActivation.routeLostCloneResult(null, null, lost, routeLost = true))
        val plain = captured(dialog(cloneWorkspace = false))
        assertNull(AcceptedCreateActivation.routeLostCloneResult(plain, plain, lost, routeLost = true))
        assertNull(AcceptedCreateActivation.routeLostCloneResult(activation, activation,
            settled(RosterRequestResult.NotSent(RosterNotSentReason.NOT_READY)), routeLost = true))
        assertNull(AcceptedCreateActivation.routeLostCloneResult(activation, activation,
            owner(OwnerCreateFacts.Started(run, "row-cloned")), routeLost = true))
        assertEquals(false, activation.mayActivate)
        activation.cancel()
        assertNull(AcceptedCreateActivation.routeLostCloneResult(activation, activation, lost, routeLost = true))
    }

    private fun lane(
        state: RosterProjectionState = RosterProjectionState.CURRENT,
        projectionRun: String? = run,
        phase: RosterClientPhase = RosterClientPhase.SUBSCRIBED,
        lanePhase: HostLanePhase = HostLanePhase.ATTACHED,
        generation: Long = 9,
        stopRequested: Boolean = false,
        laneHost: HostId = host,
    ) = HostRuntimeState(laneHost, generation, lanePhase, RosterClientState(
        hostId = laneHost.value,
        generation = 1,
        phase = phase,
        projection = RosterProjection(
            state = state, rows = emptyList(), hostRunId = projectionRun, revision = 1L,
            subscriptionId = if (state == RosterProjectionState.CURRENT) "sub-1" else null, reason = null,
            nativeCliTargets = emptyList(), nativeCatalogScope = null,
        ),
        subscriptionId = if (state == RosterProjectionState.CURRENT) "sub-1" else null,
        subscriptionRunId = projectionRun,
        capabilities = emptyList(),
        savedPolicy = null,
        savedOwnership = null,
        pending = emptyList(),
        inFlightTransfer = null,
        retiringSubscriptionId = null,
        stopRequested = stopRequested,
        createSequence = 0,
        renameSequence = 0,
        savedSequence = 0,
        armedCloseConfirmationRows = emptyList(),
    ))

    @Test
    fun `the form keeps an owner-bound result only on the submitted route with a CURRENT submitted run`() {
        val activation = captured(dialog())
        assertTrue(activation.ownerBindingHolds(9, true, lane()))
        // The roster subscription ended while the lane stays attached on the same
        // generation: the lane may still deliver the result, but the form cannot hold it.
        assertFalse(activation.ownerBindingHolds(9, true, lane(state = RosterProjectionState.STALE)))
        assertFalse(activation.ownerBindingHolds(9, true,
            lane(state = RosterProjectionState.STALE, phase = RosterClientPhase.READY)))
        assertFalse(activation.ownerBindingHolds(9, true, lane(state = RosterProjectionState.EMPTY, projectionRun = null)))
        assertFalse(activation.ownerBindingHolds(9, true, lane(projectionRun = "run-2")), "another owner run")
        assertFalse(activation.ownerBindingHolds(9, true, lane(stopRequested = true)))
        assertFalse(activation.ownerBindingHolds(9, true, lane(phase = RosterClientPhase.DETACHED)))
        assertFalse(activation.ownerBindingHolds(9, true, lane(lanePhase = HostLanePhase.RETIRING)))
        assertFalse(activation.ownerBindingHolds(9, true, lane(lanePhase = HostLanePhase.DETACHED)))
        assertFalse(activation.ownerBindingHolds(9, true, lane(generation = 10)), "another lane generation")
        assertFalse(activation.ownerBindingHolds(10, true, lane()), "another route generation")
        assertFalse(activation.ownerBindingHolds(null, true, lane()))
        assertFalse(activation.ownerBindingHolds(9, false, lane()), "route not connected")
        assertFalse(activation.ownerBindingHolds(9, true, null), "no lane")
        assertFalse(activation.ownerBindingHolds(9, true, lane(laneHost = HostId.parse("owner-b"))), "another host")
    }
}
