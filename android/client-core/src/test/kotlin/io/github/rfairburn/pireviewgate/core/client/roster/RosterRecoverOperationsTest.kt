package io.github.rfairburn.pireviewgate.core.client.roster

import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerRecoverFacts
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteRecovery
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterFrame
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Resume/Retry (#922) through the roster client endpoint: one request, one settlement, no replay. */
internal class RosterRecoverOperationsTest {
    private val run = RosterClientHarness.RUN_ID

    private fun offered(id: String, recovery: RemoteRecovery? = RemoteRecovery.RETRY) =
        RosterClientHarness.row(id).copy(recovery = recovery)

    private fun harness(): RosterClientHarness = RosterClientHarness().apply {
        start()
        acknowledgeHandshake(RosterClientHarness.ALL_CAPABILITIES + RosterWire.RECOVER_CAPABILITY)
        push(endpoint.subscribe())
        publishSnapshot(rows = listOf(offered("row-1"), offered("row-2", RemoteRecovery.RESUME), offered("row-3", null)))
    }

    private fun RosterClientHarness.recover(
        rowId: String = "row-1",
        runId: String = run,
        proof: RosterSendProof.RowAction? = RosterClientHarness.rowProof(generation, runId, rowId),
    ) = push(endpoint.recoverSession(RosterRecoverCommand(runId, rowId, proof)))

    private fun RosterClientHarness.results() = settled().map { (kind, _, result) ->
        assertEquals(RosterOperationKind.RECOVER, kind)
        result
    }

    private fun recoverRefusal(reason: RosterNotSentReason) = listOf(RosterOperationKind.RECOVER to reason)

    @Test
    fun `one recover names the run and row and every owner answer settles it without changing a row`() {
        for (facts in listOf(OwnerRecoverFacts.Reopened("row-new"), OwnerRecoverFacts.Failed,
            OwnerRecoverFacts.Refused, OwnerRecoverFacts.Busy, OwnerRecoverFacts.Unknown)) {
            val harness = harness()
            assertTrue(harness.endpoint.state().supportsRecover)
            val before = harness.endpoint.state().projection
            harness.recover()
            val frame = harness.sends.last().frame as RosterFrame.RecoverRequest
            assertEquals(run to "row-1", frame.hostRunId to frame.rowId)
            assertEquals(harness.now + 90_000L, harness.endpoint.state().pending.single().deadlineAtMs)
            assertEquals(RosterDispatchDecision.Allow, harness.decide(harness.sends.lastIndex))

            harness.reportLast(RosterSendDisposition.Completed)
            harness.deliver(RosterFrame.RecoverResult(frame.requestId, facts))
            // A duplicate answer resolves nothing further.
            harness.deliver(RosterFrame.RecoverResult(frame.requestId, OwnerRecoverFacts.Unknown))

            assertEquals(listOf<RosterRequestResult>(RosterRequestResult.OwnerResult(RosterOwnerOutcome.Recover(facts))),
                harness.results())
            assertTrue(harness.endpoint.state().pending.isEmpty())
            assertNull(harness.armed.keys.firstOrNull { it.kind == RosterDeadlineKind.RECOVER_RESULT })
            assertEquals(before, harness.endpoint.state().projection)
            assertEquals(1, harness.countOfType("recover_request"))
            assertEquals(0, harness.countOfType("create_request"))
            assertEquals(0, harness.closeChannelCount)
        }
    }

    @Test
    fun `one recover is in flight per row and a duplicate is refused before any write`() {
        val harness = harness()
        harness.recover("row-1")
        harness.recover("row-1")
        harness.recover("row-2")
        assertEquals(recoverRefusal(RosterNotSentReason.BUSY), harness.refusals())
        assertEquals(2, harness.countOfType("recover_request"))
        harness.drain()

        harness.deliver(RosterFrame.RecoverResult(harness.lastRequestOf("recover_request"), OwnerRecoverFacts.Failed))
        harness.recover("row-2")
        assertEquals(3, harness.countOfType("recover_request"), "a settled row may be asked again")
    }

    @Test
    fun `a row that is gone in another run or offers nothing sends nothing`() {
        val stale = listOf<(RosterClientHarness) -> Unit>(
            { it.recover("row-9") },
            { it.recover("row-3") },
            { it.recover("row-1", runId = "run-0002") },
            { it.recover(proof = RosterClientHarness.rowProof(it.generation, run, "row-1", RosterClientHarness.FALSE_PROOF)) },
            { it.recover(proof = RosterClientHarness.rowProof(it.generation, run, "row-1", RosterClientHarness.THROWING_PROOF)) },
            { it.publishSnapshot(revision = 2L, rows = listOf(offered("row-1", null))); it.recover("row-1") },
        )
        for (tap in stale) {
            val harness = harness()
            tap(harness)
            assertEquals(recoverRefusal(RosterNotSentReason.TARGET_UNAVAILABLE), harness.refusals())
            assertEquals(0, harness.countOfType("recover_request"))
            assertTrue(harness.settled().isEmpty())
        }
    }

    @Test
    fun `a missing or mismatched proof is an invalid request`() {
        for (proof in listOf(null, RosterClientHarness.rowProof(8L, run, "row-1"),
            RosterClientHarness.rowProof(7L, run, "row-2"), RosterClientHarness.rowProof(7L, "run-0002", "row-1"))) {
            val harness = harness()
            harness.recover(proof = proof)
            assertEquals(recoverRefusal(RosterNotSentReason.INVALID_REQUEST), harness.refusals())
            assertEquals(0, harness.countOfType("recover_request"))
        }
    }

    @Test
    fun `an offer withdrawn while the write is queued is refused at dispatch as never sent`() {
        val harness = harness()
        harness.recover()
        val index = harness.sends.lastIndex
        harness.publishSnapshot(revision = 2L, rows = listOf(offered("row-1", null)))
        assertEquals(RosterDispatchDecision.Refuse(RosterSendRefusal.PROOF_UNAVAILABLE), harness.decide(index))
        harness.report(index, RosterSendDisposition.NotDispatched(RosterSendRefusal.PROOF_UNAVAILABLE))
        assertEquals(listOf<RosterRequestResult>(RosterRequestResult.NotSent(RosterNotSentReason.TARGET_UNAVAILABLE)),
            harness.results())
    }

    @Test
    fun `a timeout is unknown never replayed and a late answer changes nothing`() {
        val harness = harness()
        harness.recover()
        harness.reportLast(RosterSendDisposition.Completed)
        val requestId = harness.lastRequestOf("recover_request")
        harness.advance(90_000L)
        harness.fireDeadline(RosterDeadlineKind.RECOVER_RESULT)
        harness.deliver(RosterFrame.RecoverResult(requestId, OwnerRecoverFacts.Reopened("row-new")))

        assertEquals(listOf<RosterRequestResult>(RosterRequestResult.Unknown), harness.results())
        assertEquals(1, harness.countOfType("recover_request"))
        assertEquals(0, harness.closeChannelCount)
        assertEquals(listOf("row-1", "row-2", "row-3"), harness.endpoint.state().projection.rows.map { it.id })
    }

    @Test
    fun `a failed write channel loss or stop settles as unknown exactly once`() {
        val losses = listOf<(RosterClientHarness) -> Unit>(
            { it.reportLast(RosterSendDisposition.FailedAfterInvoke) },
            { it.push(it.endpoint.onChannelClosed()) },
            { it.push(it.endpoint.stop()) },
        )
        for (loss in losses) {
            val harness = harness()
            harness.recover()
            loss(harness)
            harness.push(harness.endpoint.onChannelClosed())
            assertEquals(listOf<RosterRequestResult>(RosterRequestResult.Unknown), harness.results())
            assertEquals(1, harness.countOfType("recover_request"))
        }
    }

    @Test
    fun `an unconfirmed retirement settles a pending recover as unknown`() {
        val harness = harness()
        harness.recover()
        harness.reportLast(RosterSendDisposition.Completed)
        // A changed owner run ends the subscription, and its owner never confirms that.
        harness.deliver(RosterFrame.SnapshotBegin(harness.subscriptionId(), "t-2", "run-0002", 2L, 1L, 1L))
        harness.fireDeadline(RosterDeadlineKind.RETIREMENT_ACK)

        assertEquals(RosterClientPhase.DETACHED, harness.endpoint.state().phase)
        assertEquals(listOf<RosterRequestResult>(RosterRequestResult.Unknown), harness.results())
        harness.push(harness.endpoint.onChannelClosed())
        assertEquals(1, harness.results().size)
    }

    @Test
    fun `an owner that never acknowledged recover is asked nothing and keeps working`() {
        val harness = RosterClientHarness()
        harness.subscribed()
        harness.publishSnapshot()
        assertFalse(harness.endpoint.state().supportsRecover)
        harness.recover()
        assertEquals(recoverRefusal(RosterNotSentReason.CAPABILITY_UNSUPPORTED), harness.refusals())
        assertEquals(0, harness.countOfType("recover_request"))
        assertEquals(RosterProjectionState.CURRENT, harness.endpoint.state().projection.state)
    }

    @Test
    fun `recovery on a channel that never negotiated it fails the page before staging any row`() {
        val harness = RosterClientHarness()
        harness.subscribed()
        harness.publishSnapshot()
        val subscription = harness.subscriptionId()
        harness.deliver(RosterFrame.SnapshotBegin(subscription, "t-2", run, 2L, 2L, 1L))
        harness.deliver(RosterFrame.SnapshotPage(subscription, "t-2", 0L, listOf(offered("row-8", null), offered("row-9"))))

        assertEquals(1, harness.closeChannelCount)
        val state = harness.endpoint.state()
        assertNull(state.inFlightTransfer)
        assertEquals(RosterStalenessReason.PROTOCOL_VIOLATION, state.projection.reason)
        assertEquals(listOf("row-1", "row-2"), state.projection.rows.map { it.id })
    }

    @Test
    fun `a recover answer on a channel that never negotiated it is a protocol violation`() {
        val harness = RosterClientHarness()
        harness.subscribed()
        harness.publishSnapshot()
        harness.deliver(RosterFrame.RecoverResult("req-1", OwnerRecoverFacts.Failed))
        assertEquals(1, harness.closeChannelCount)
        assertEquals(RosterStalenessReason.PROTOCOL_VIOLATION, harness.endpoint.state().projection.reason)
    }
}
