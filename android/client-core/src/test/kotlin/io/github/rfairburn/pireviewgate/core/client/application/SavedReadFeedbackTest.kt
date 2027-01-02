package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.application.SavedPickerFixture.Companion.assertStatusOnly
import io.github.rfairburn.pireviewgate.core.client.application.SavedPickerFixture.Companion.settledIn
import io.github.rfairburn.pireviewgate.core.client.roster.*
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.*
import kotlin.test.*

/**
 * Saved read feedback and settlement order, decided by the production [SavedPickerSession]
 * against the actual endpoint, correlation and committed proofs. Rendered bounds are
 * covered by the separate instrumented SavedRequestingFeedback test.
 */
class SavedReadFeedbackTest {
    @Test fun acceptedPendingSearchShowsRequestingUntilItsOwnActualOutcome() {
        // null = a complete owner transfer; otherwise the owner's fixed non-data answer.
        val outcomes = listOf<Pair<OwnerSavedWindowOutcome?, SavedRequestStatus>>(
            null to SavedRequestStatus.Ready,
            OwnerSavedWindowOutcome.Unavailable to SavedRequestStatus.Unavailable,
            OwnerSavedWindowOutcome.Refused(SavedWindowRefusalReason.BUSY) to SavedRequestStatus.Refused(SavedWindowRefusalReason.BUSY),
            OwnerSavedWindowOutcome.Unknown to SavedRequestStatus.Unknown,
        )
        for ((outcome, expected) in outcomes) {
            val f = SavedPickerFixture()
            val drawn = f.display
            val search = assertNotNull(drawn.listProof)
            val click = assertNotNull(FrozenAction.capture(search))
            val read = f.admitList(click)
            assertNotNull(read.sequence)
            assertNull(f.accept(read), "nothing settled inside admission")
            val pending = f.display
            assertEquals(SavedRequestStatus.Requesting, pending.status)
            assertEquals(SavedRequestStatus.Idle, pending.readFeedbackBaseStatus)
            assertStatusOnly(drawn, pending)
            assertEquals(drawn.moreDecision() == SavedMoreDecision.MAY_REQUEST,
                pending.moreDecision() == SavedMoreDecision.MAY_REQUEST, "no Load More button appears or vanishes")
            // Repeated controller refreshes keep pending; nothing but its outcome settles it.
            repeat(3) { f.refresh(); assertSame(pending, f.display) }
            // The queued writer still holds the actual committed Search proof and may submit.
            assertTrue(search.isCurrent && click.isStillCurrent())
            assertEquals(RosterDispatchDecision.Allow, f.h.decide(read.sendIndex))
            assertTrue(f.settle(read, outcome?.let { f.answer(read.requestId, it) } ?: f.complete(read.requestId)))
            assertEquals(expected, f.display.status)
            assertNull(f.display.readFeedbackBaseStatus, "the drawn presentation follows the actual outcome again")
            assertSame(search, f.display.listProof)
        }
    }

    @Test fun populatedPickerShowsRequestingWhileItsControlsKeepTheirDrawnPresentation() {
        val f = SavedPickerFixture()
        // A drawn result with entry controls and a live Load More button.
        val drawn = f.showResult()
        assertEquals(SavedMoreDecision.MAY_REQUEST, drawn.moreDecision())
        val click = assertNotNull(FrozenAction.capture(assertNotNull(drawn.listProof)))
        val read = f.admitList(click)
        assertNull(f.accept(read))
        val pending = f.display
        assertEquals(SavedRequestStatus.Requesting, pending.status)
        assertEquals(SavedRequestStatus.Ready, pending.readFeedbackBaseStatus)
        assertStatusOnly(drawn, pending)
        // Load More stays the same live button: presentation follows the drawn base status.
        assertEquals(SavedMoreDecision.MAY_REQUEST, pending.moreDecision())
        assertTrue(click.isStillCurrent() && assertNotNull(drawn.windowProof).isCurrent)
        assertTrue(drawn.entryProofs.values.all { it.resume?.isCurrent == true && it.deletePrepare?.isCurrent == true })
        // The queued writer's actual committed Search proof still dispatches.
        assertEquals(RosterDispatchDecision.Allow, f.h.decide(read.sendIndex))
        f.settle(read, f.answer(read.requestId, OwnerSavedWindowOutcome.Unavailable))
        assertEquals(SavedRequestStatus.Unavailable, f.display.status)
        assertNull(f.display.readFeedbackBaseStatus)
        // A display that was already in flight (the post-delete continuation) keeps blocking.
        val inFlight = drawn.copy(status = SavedRequestStatus.Requesting)
        assertEquals(SavedMoreDecision.REQUEST_IN_FLIGHT, inFlight.moreDecision())
        assertEquals(SavedMoreDecision.REQUEST_IN_FLIGHT,
            inFlight.copy(readFeedbackBaseStatus = SavedRequestStatus.Requesting).moreDecision())
    }

    @Test fun delayedOlderSettlementCannotReplaceANewerAdoptedResult() {
        val f = SavedPickerFixture()
        // A is admitted by the endpoint, but its admission continuation is held off Main.
        val a = f.admitList()
        f.h.drain()
        // Newer B (a replacement proof in the same picker epoch) supersedes A at the endpoint.
        f.drawControls()
        val b = f.admitList()
        assertTrue(assertNotNull(b.sequence) > assertNotNull(a.sequence))
        // A's supersession settlement is buffered: its admission has not returned yet.
        assertNull(f.correlation.settle(a.key, f.superseded(a)))
        assertNull(f.accept(b))
        f.settle(b, f.complete(b.requestId))
        val adopted = f.display
        assertEquals(SavedRequestStatus.Ready, adopted.status)
        assertEquals(b.sequence, adopted.sequence)
        // A's held admission finally returns and finds its buffered Unknown.
        val late = assertNotNull(f.accept(a))
        assertSame(adopted, f.display, "a settled admission shows no pending")
        assertTrue(f.project(a, late), "its result is still reported")
        assertSame(adopted, f.display, "B keeps its status, result identity, entries and proofs")
        // Nor can A's own complete data, had the owner answered it before B.
        f.project(a, f.superseded(a).copy(result = RosterRequestResult.OwnerResult(RosterOwnerOutcome.SavedWindow(
            RosterSavedWindowFacts.Complete(RosterClientHarness.RUN_ID, "older", "older", 0L, 0L, 0L, emptyList())))))
        assertSame(adopted, f.display)
    }

    @Test fun delayedOlderSettlementCannotReplaceANewerNonDataOutcome() {
        val outcomes = listOf(
            OwnerSavedWindowOutcome.Unavailable to SavedRequestStatus.Unavailable,
            OwnerSavedWindowOutcome.Refused(SavedWindowRefusalReason.BUSY) to
                SavedRequestStatus.Refused(SavedWindowRefusalReason.BUSY),
        )
        for ((outcome, expected) in outcomes) {
            val f = SavedPickerFixture()
            // A is admitted, but its admission continuation is held off Main.
            val a = f.admitList()
            f.h.drain()
            // Newer B (a replacement proof in the same picker epoch) supersedes A at the endpoint.
            f.drawControls()
            val drawn = f.display
            val b = f.admitList()
            assertTrue(assertNotNull(b.sequence) > assertNotNull(a.sequence))
            assertNull(f.correlation.settle(a.key, f.superseded(a)), "buffered: A's admission has not returned")
            assertNull(f.accept(b))
            f.settle(b, f.answer(b.requestId, outcome))
            val shown = f.display
            assertEquals(expected, shown.status)
            // A non-data answer adopts nothing: the displayed sequence, handles and proofs stay,
            // so the adopted-result fence alone cannot see it.
            assertEquals(0L, shown.sequence)
            assertStatusOnly(drawn, shown)
            // A's held admission returns and finds its buffered supersession Unknown.
            val late = assertNotNull(f.accept(a))
            assertSame(shown, f.display)
            f.project(a, late)
            assertSame(shown, f.display)
        }
    }

    @Test fun orderingFencesCompareOnlySequencedReadsOfTheSameChannel() {
        val host = HostId.parse("host-1")
        val adopted = SavedUiState(host, SavedRequestStatus.Ready, RosterClientHarness.RUN_ID, sequence = 5L)
        assertTrue(SavedReadFeedback.olderThanAdopted(4L, 7L, adopted, 7L))
        assertFalse(SavedReadFeedback.olderThanAdopted(6L, 7L, adopted, 7L))
        // Sequences restart per channel: a fresh first read after reconnect is never fenced.
        assertFalse(SavedReadFeedback.olderThanAdopted(1L, 8L, adopted, 7L))
        assertFalse(SavedReadFeedback.olderThanAdopted(null, 7L, adopted, 7L))
        assertFalse(SavedReadFeedback.olderThanAdopted(4L, 7L, adopted, null))

        val fence = SavedReadSettlementFence()
        val key = OperationKey(host, 7L, RosterOperationKind.SAVED_LIST, "newer")
        assertTrue(fence.projects(key, 5L))
        assertFalse(fence.projects(key.copy(requestId = "older"), 4L))
        assertTrue(fence.projects(key.copy(requestId = "unsequenced"), null))
        assertTrue(fence.projects(key.copy(channelGeneration = 8L, requestId = "next"), 1L))
    }

    @Test fun immediateSameStepSettlementIsNeverOverwrittenByPending() {
        val f = SavedPickerFixture()
        val drawn = f.display
        val read = f.admitList()
        // The owner's answer reaches correlation before the admission returns to Main.
        assertNull(f.correlation.settle(read.key, f.answer(read.requestId, OwnerSavedWindowOutcome.Unavailable)))
        val early = assertNotNull(f.accept(read), "same-step settlement found")
        assertSame(drawn, f.display, "no pending flash for an already settled read")
        f.project(read, early)
        val shown = f.display
        assertEquals(SavedRequestStatus.Unavailable, shown.status)
        repeat(3) { f.refresh(); assertSame(shown, f.display) }
    }

    @Test fun notSubmittedReadIsNeverPresentedAsPending() {
        val f = SavedPickerFixture()
        // Endpoint refusal: no acceptance exists, so the controller never reaches pending.
        val stale = f.display.listProof as MutableUiActionProof
        val retired = assertNotNull(FrozenAction.capture(stale))
        stale.invalidate(UiProofInvalidationReason.TARGET_CHANGE)
        val refused = f.h.push(f.h.endpoint.savedList(RosterSavedListCommand(RosterClientHarness.RUN_ID, "needle", 0, 50,
            RosterClientHarness.readProof(f.h.generation, RosterClientHarness.RUN_ID, ui = retired))))
        assertTrue(refused.events.none { it is RosterClientEvent.OperationAccepted })
        f.refresh()
        assertEquals(SavedRequestStatus.Idle, f.display.status)

        // Accepted, then positively never dispatched: pending ends as the actual NotSent.
        f.drawControls()
        val read = f.admitList()
        assertNull(f.accept(read))
        assertEquals(SavedRequestStatus.Requesting, f.display.status)
        val event = settledIn(f.h.report(read.sendIndex, RosterSendDisposition.NotDispatched(RosterSendRefusal.PROOF_UNAVAILABLE)))
        assertEquals(RosterRequestResult.NotSent(RosterNotSentReason.TARGET_UNAVAILABLE), event.result)
        f.settle(read, event)
        assertEquals(SavedRequestStatus.Refused(), f.display.status)
    }

    @Test fun replacedPickerViewsRetirePendingAndLateOutcomesCannotWriteIntoThem() {
        val run = RosterClientHarness.RUN_ID
        val other = HostId.parse("host-2")
        // Each change ends with the refresh that follows it, and the picker expected afterwards;
        // null means the same drawn result with exactly the status it had before the read.
        val changes = listOf<Triple<String, (SavedPickerFixture) -> Unit, SavedUiState?>>(
            Triple("query edit", { f: SavedPickerFixture -> f.session.editQuery("needle2"); f.refresh() }, null),
            Triple("owner change", { f: SavedPickerFixture ->
                f.generations[other] = 1L
                f.session.leave(); f.session.open(other, 1L, "run-b"); f.refresh("run-b")
            }, SavedUiState(other, hostRunId = "run-b")),
            Triple("run change", { f: SavedPickerFixture -> f.refresh("run-0002") },
                SavedUiState(HostId.parse("host-1"), hostRunId = "run-0002", query = "needle")),
            Triple("leave", { f: SavedPickerFixture -> f.session.leave(); f.savedRoute = false; f.refresh() }, null),
            Triple("leave and reopen", { f: SavedPickerFixture ->
                f.session.leave(); f.session.open(f.host, f.h.generation, run); f.refresh()
            },
                SavedUiState(HostId.parse("host-1"), hostRunId = run)),
        )
        for ((name, change, expected) in changes) {
            val f = SavedPickerFixture()
            val drawn = f.showResult()
            val held = f.session.beginList()
            val read = f.admitList()
            assertNull(f.accept(read))
            assertEquals(SavedRequestStatus.Requesting, f.display.status, name)
            change(f)
            val replaced = f.display
            if (expected != null) assertEquals(expected, replaced, name)
            else {
                assertEquals(SavedRequestStatus.Ready, replaced.status, name)
                assertNull(replaced.readFeedbackBaseStatus, name)
                assertSame(drawn.entries, replaced.entries, name)
            }
            // The late actual outcome of the abandoned read writes nothing into the new view.
            f.settle(read, f.complete(read.requestId))
            assertSame(replaced, f.display, name)
            // A late admission of a read raised from the old view never resurrects pending.
            val late = f.admitList(RosterClientHarness.TRUE_PROOF, held)
            assertNull(f.accept(late))
            assertSame(replaced, f.display, name)
            f.settle(late, f.answer(late.requestId, OwnerSavedWindowOutcome.Unavailable))
            assertSame(replaced, f.display, name)
        }
    }

    @Test fun delayedOlderAdmissionsCannotRetireOrStealNewerPickerFeedback() {
        val f = SavedPickerFixture()
        // An older picker's read was admitted first, but its admission continuation resumes on
        // Main only after the replacement picker's Search.
        f.session.editQuery("old")
        val oldRead = f.admitList(RosterClientHarness.TRUE_PROOF)
        f.h.drain()
        f.session.editQuery("needle")
        f.refresh()
        f.drawControls()
        val read = f.admitList()
        assertTrue(assertNotNull(read.sequence) > assertNotNull(oldRead.sequence))
        assertNull(f.accept(read))
        val pending = f.display
        assertEquals(SavedRequestStatus.Requesting, pending.status)
        fun sequenced(read: SavedPickerSession.Read, sequence: Long?) = read.admitted(RosterPendingOperation(
            RosterOperationKind.SAVED_LIST, "sequenced", RosterClientHarness.RUN_ID, sequence = sequence, deadlineAtMs = 0L))
        val fresh = f.session.beginList()
        val window = f.session.beginWindow()
        val delayed = listOf(
            // The older picker's LIST and an unpresented window.
            oldRead.key to oldRead.operation,
            oldRead.key.copy(kind = RosterOperationKind.SAVED_WINDOW, requestId = "window-old") to sequenced(window, 1L),
            // An older channel generation's read for this same picker.
            oldRead.key.copy(channelGeneration = f.h.generation - 1, requestId = "old-channel") to sequenced(fresh, 9L),
            // A delayed fresh-intake read the endpoint admitted BEFORE the tracked one, or without a sequence.
            oldRead.key.copy(requestId = "earlier") to sequenced(fresh, oldRead.sequence),
            oldRead.key.copy(requestId = "unsequenced") to sequenced(fresh, null),
            oldRead.key.copy(kind = RosterOperationKind.SAVED_WINDOW, requestId = "window-new") to sequenced(fresh, 9L),
        )
        for ((key, operation) in delayed) for (settled in listOf(false, true)) {
            f.session.readAccepted(key, operation, settled)
            assertSame(pending, f.display, key.toString())
        }
        // The endpoint superseded the older read with Unknown; it cannot write into the newer view.
        f.project(oldRead, f.superseded(oldRead))
        assertSame(pending, f.display)
        // A later replacement of the newer picker still retires its pending feedback.
        f.session.editQuery("needle2")
        f.refresh()
        assertEquals(SavedRequestStatus.Idle, f.display.status)
        assertNull(f.display.readFeedbackBaseStatus)
    }

    @Test fun generationLossOfTheSamePickerSettlesUnknownNotIdle() {
        for (refreshedFirst in listOf(true, false)) {
            val f = SavedPickerFixture()
            val drawn = f.display
            val read = f.admitList()
            assertNull(f.accept(read))
            val event = f.answer(read.requestId, OwnerSavedWindowOutcome.Unavailable)
            f.generations[f.host] = f.h.generation + 1
            // The old channel's settlement may reach the controller before or after its next refresh.
            if (refreshedFirst) {
                f.refresh()
                assertEquals(SavedRequestStatus.Unknown, f.display.status)
            }
            assertFalse(f.settle(read, event), "another channel's result is not reported")
            assertEquals(SavedRequestStatus.Unknown, f.display.status)
            assertNull(f.display.readFeedbackBaseStatus)
            assertStatusOnly(drawn, f.display)
        }
    }

    @Test fun newerFreshSearchReplacesTrackingAndTheSupersededReadCannotOverwriteIt() {
        val f = SavedPickerFixture()
        val first = f.admitList()
        assertNull(f.accept(first))
        f.h.drain()
        // The endpoint supersedes the older read inside the newer admission step.
        f.drawControls()
        val second = f.admitList()
        assertNull(f.accept(second))
        val pending = f.display
        assertEquals(SavedRequestStatus.Requesting, pending.status)
        assertEquals(SavedRequestStatus.Idle, pending.readFeedbackBaseStatus)
        // The older read's Unknown arrives after the newer acceptance: it writes nothing.
        f.settle(first, f.superseded(first))
        assertSame(pending, f.display)
        f.settle(second, f.complete(second.requestId))
        assertEquals(SavedRequestStatus.Ready, f.display.status)
        assertEquals(second.sequence, f.display.sequence)
    }

    @Test fun supersedingUnpresentedReadEndsTrackingOnlyThroughTheTrackedReadsOwnSettlement() {
        val f = SavedPickerFixture()
        val read = f.admitList()
        assertNull(f.accept(read))
        val pending = f.display
        f.h.drain()
        // A read raised without feedback (as the post-delete continuation is) supersedes it at the endpoint.
        val other = f.admitList(RosterClientHarness.TRUE_PROOF, f.session.beginWindow())
        assertNull(f.accept(other))
        assertSame(pending, f.display)
        assertEquals(1, f.h.frames().count { it is RosterFrame.SavedListRequest && it.requestId == other.requestId })
        // The endpoint's own Unknown settlement for the tracked read is emitted inside that
        // admission step, ahead of any owner answer for the newer read: it ends pending.
        f.settle(read, f.superseded(read))
        assertEquals(SavedRequestStatus.Unknown, f.display.status)
        assertNull(f.display.readFeedbackBaseStatus)
        // The newer read's actual outcome then projects normally.
        f.settle(other, f.complete(other.requestId))
        assertEquals(SavedRequestStatus.Ready, f.display.status)
    }
}
