package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientEvent
import io.github.rfairburn.pireviewgate.core.client.roster.RosterOperationKind
import io.github.rfairburn.pireviewgate.core.client.roster.RosterOwnerOutcome
import io.github.rfairburn.pireviewgate.core.client.roster.RosterPendingOperation
import io.github.rfairburn.pireviewgate.core.client.roster.RosterRequestResult
import io.github.rfairburn.pireviewgate.core.client.ui.ClientRoute
import io.github.rfairburn.pireviewgate.core.client.ui.CreateSessionDialog
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.MutableUiActionProof
import io.github.rfairburn.pireviewgate.core.client.ui.OwnerChoice
import io.github.rfairburn.pireviewgate.core.client.ui.UiActionProof
import io.github.rfairburn.pireviewgate.core.client.ui.UiActionTargetToken
import io.github.rfairburn.pireviewgate.core.client.ui.UiProofInvalidationReason
import io.github.rfairburn.pireviewgate.core.client.ui.UiProofScreen
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerCreateFacts
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * The default-visible missing-destination notice on the still-open Create form
 * (#919). The specific result reaches the form through
 * [AcceptedCreateActivation.settledCreateNotice] only for the matching submit and
 * only while the form is still the exact submitted form; every other settled
 * answer for that submit clears it, and no late result labels or clears a
 * replacement form. The notice is display state only — the activation's own
 * navigation state is untouched. Synthetic fixtures only.
 */
class AcceptedCreateNoticeTest {

    private val host = HostId.parse("owner-a")
    private val run = "run-1"
    private val workspace = "/srv/owner/new"
    private val request = "request-1"
    private val sequence = AtomicLong(0L)

    private fun newProof(): MutableUiActionProof {
        val token = UiActionTargetToken(
            UiProofScreen.SESSION_CREATE, host, hostRunId = run, generation = sequence.incrementAndGet(),
        )
        return MutableUiActionProof(token).also {
            val epoch = it.beginDraw()
            it.setCriticalIdentityReadable(true)
            it.markCommitted(epoch)
        }
    }

    private fun dialog(proof: UiActionProof = newProof()): CreateSessionDialog = CreateSessionDialog(
        owners = listOf(OwnerChoice(host, "Owner A", "10.0.0.1:8443", HostConnectionState.CONNECTED, createEligible = true)),
        selectedHostId = host,
        workspaceDraft = workspace,
        proof = proof,
    )

    private fun captured(form: CreateSessionDialog = dialog()): Pair<AcceptedCreateActivation, CreateSessionDialog> {
        val frozen = assertNotNull(FrozenAction.capture(form.proof))
        val activation = assertNotNull(
            AcceptedCreateActivation.capture(host, 9, run, workspace, form, frozen, ClientRoute.Sessions),
        )
        activation.admitted(RosterPendingOperation(RosterOperationKind.CREATE, request, run, sequence = 1, deadlineAtMs = 100))
        return activation to form
    }

    private fun settled(
        facts: OwnerCreateFacts,
        requestId: String = request,
        kind: RosterOperationKind = RosterOperationKind.CREATE,
    ) = RosterClientEvent.OperationSettled(
        kind, requestId, run, RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(facts)),
    )

    @Test
    fun `the specific result notices the exact still-open submitted form`() {
        val (activation, form) = captured()
        val noticed = activation.settledCreateNotice(settled(OwnerCreateFacts.WorkspaceMissing), form)
        assertEquals(form, noticed?.copy(missingWorkspaceNotice = false), "only the notice differs")
        assertTrue(requireNotNull(noticed).missingWorkspaceNotice)
        assertFalse(form.missingWorkspaceNotice, "the notice is applied as a new form value, not in place")
        assertSame(noticed, activation.settledCreateNotice(settled(OwnerCreateFacts.WorkspaceMissing), noticed),
            "the already-noticed exact form is returned unchanged")
    }

    @Test
    fun `every other settled answer for the same submit clears an earlier notice`() {
        for (facts in listOf<OwnerCreateFacts>(
            OwnerCreateFacts.Refused,
            OwnerCreateFacts.Unconfirmed,
            OwnerCreateFacts.Unknown,
            OwnerCreateFacts.Started(run, "row-new"),
        )) {
            val (activation, form) = captured()
            val noticed = requireNotNull(activation.settledCreateNotice(settled(OwnerCreateFacts.WorkspaceMissing), form))
            assertTrue(noticed.missingWorkspaceNotice)
            val cleared = activation.settledCreateNotice(settled(facts), noticed)
            assertEquals(noticed.copy(missingWorkspaceNotice = false), cleared, "a $facts answer clears the label")
            assertFalse(requireNotNull(cleared).missingWorkspaceNotice)
        }
    }

    @Test
    fun `a late specific result never labels a replacement form`() {
        val (activation, form) = captured()
        val event = settled(OwnerCreateFacts.WorkspaceMissing)
        val replacements = listOf(
            dialog(proof = newProof()), // a newer receipt: the form was replaced
            form.copy(workspaceDraft = "/srv/owner/other"), // the draft was edited
            form.copy(selectedHostId = null), // the destination was cleared
            form.copy(provider = null), // the provider must be chosen again
            form.copy(createWorkspace = true), // the create-workspace choice was edited
        )
        for (replacement in replacements) {
            assertSame(replacement, activation.settledCreateNotice(event, replacement),
                "a replacement form is returned untouched")
        }
        // A result for another request, or for another operation, settles nothing here.
        assertSame(form, activation.settledCreateNotice(settled(OwnerCreateFacts.WorkspaceMissing, requestId = "req-2"), form))
        assertSame(form, activation.settledCreateNotice(
            settled(OwnerCreateFacts.WorkspaceMissing, kind = RosterOperationKind.CLOSE), form,
        ))
        assertNull(activation.settledCreateNotice(event, null))
    }

    @Test
    fun `a submit that was never admitted notices nothing`() {
        val form = dialog()
        val frozen = assertNotNull(FrozenAction.capture(form.proof))
        val activation = assertNotNull(
            AcceptedCreateActivation.capture(host, 9, run, workspace, form, frozen, ClientRoute.Sessions),
        )
        // Nothing was admitted: no request was accepted, so no settled answer is this submit's.
        assertSame(form, activation.settledCreateNotice(settled(OwnerCreateFacts.WorkspaceMissing), form))
    }

    @Test
    fun `the notice is display state only and never touches activation state`() {
        val (activation, form) = captured()
        val before = activation.mayActivate
        activation.settledCreateNotice(settled(OwnerCreateFacts.WorkspaceMissing), form)
        assertEquals(before, activation.mayActivate)
        assertNull(activation.returnedRow)
        assertFalse(activation.claim(io.github.rfairburn.pireviewgate.core.client.runtime.TerminalTarget(host, run, "row-x"), 9))
        // A non-success settled answer also never starts navigation: only a `started`
        // answer on the exact form does, and that path is unchanged here.
        assertNull(activation.returnedRow)
    }
}
