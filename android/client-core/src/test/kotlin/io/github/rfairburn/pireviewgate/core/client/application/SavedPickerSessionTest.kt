package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.application.SavedPickerFixture.Companion.settledIn
import io.github.rfairburn.pireviewgate.core.client.roster.*
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.*
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.test.*

/** The Saved picker's own decisions, against the actual endpoint and committed proofs. */
class SavedPickerSessionTest {
    private val run = RosterClientHarness.RUN_ID

    // ---- proofs and targets -------------------------------------------------

    @Test fun onlyTheExactDrawnControlIsOffered() {
        val f = SavedPickerFixture()
        val drawn = f.showResult()
        val list = ClientIntent.RequestSavedList(SavedOwnerTarget(f.host, run), "needle", assertNotNull(drawn.listProof))
        assertTrue(f.session.offers(list))
        assertFalse(f.session.offers(list.copy(query = "needle ")))
        assertFalse(f.session.offers(list.copy(target = SavedOwnerTarget(f.host, "run-0002"))))
        assertFalse(f.session.offers(list.copy(target = SavedOwnerTarget(HostId.parse("host-2"), run))))
        assertFalse(f.session.offers(list.copy(proof = MutableUiActionProof(list.proof.target))), "an equal target is not the drawn proof")

        val window = ClientIntent.RequestSavedWindow(assertNotNull(SavedResultTarget.of(drawn)), 3L, 50L, assertNotNull(drawn.windowProof))
        assertTrue(f.session.offers(window))
        assertFalse(f.session.offers(window.copy(target = window.target.copy(sequence = window.target.sequence + 1))))
        assertFalse(f.session.offers(window.copy(proof = list.proof)))

        val target = assertNotNull(SavedEntryTarget.of(drawn, drawn.entries.first()))
        val controls = drawn.proofsFor(SavedEntryKey.of(target))
        val resume = assertNotNull(controls.resume)
        val prepare = assertNotNull(controls.deletePrepare)
        assertTrue(f.session.offersEntry(target, resume, delete = false))
        assertTrue(f.session.offersEntry(target, prepare, delete = true))
        assertFalse(f.session.offersEntry(target, resume, delete = true), "a resume proof never authorizes a delete")
        assertFalse(f.session.offersEntry(target.copy(entryId = "entry-9"), resume, delete = false))
        assertFalse(f.session.offersEntry(target.copy(caption = "renamed"), resume, delete = false))
    }

    @Test fun editedQueryRetiresTheSearchProofEvenWhenTheTextReturns() {
        val f = SavedPickerFixture()
        val proof = f.display.listProof as MutableUiActionProof
        val click = assertNotNull(FrozenAction.capture(proof))
        val stale = ClientIntent.RequestSavedList(SavedOwnerTarget(f.host, run), "needle", proof)
        f.session.editQuery("needle2")
        f.session.editQuery("needle")
        assertFalse(f.session.offers(stale))
        assertFalse(proof.isCurrent)
        assertFalse(click.isStillCurrent())
        f.drawControls()
        assertFalse(f.session.offers(stale), "a fresh proof for the same text is another control")
    }

    @Test fun controlsFollowOnlyTheResultAndWindowsTheOwnerStillHolds() {
        val f = SavedPickerFixture()
        f.showResult()
        val owned = assertNotNull(f.h.endpoint.state().savedOwnership)
        assertTrue(f.session.ownsResult(owned))
        assertEquals(listOf("entry-0", "entry-1", "entry-2"), f.session.ownedEntries(owned).map { it.entryId })
        assertEquals(RosterClientHarness.CATALOG_ID, f.session.searchCatalog(run, owned))
        for (other in listOf(null, owned.copy(hostRunId = "run-0002"), owned.copy(catalogId = "other"), owned.copy(resultId = "other"))) {
            assertFalse(f.session.ownsResult(other))
            assertTrue(f.session.ownedEntries(other).isEmpty())
        }
        assertEquals(listOf("entry-1"), f.session.ownedEntries(owned.copy(
            windows = listOf(owned.windows.single().copy(entryIds = listOf("entry-1", "entry-9"))))).map { it.entryId })
        assertTrue(f.session.ownedEntries(owned.copy(windows = emptyList())).isEmpty())
        // A replaced result keeps its catalog searchable; a lost or other catalog needs a fresh list.
        assertEquals(RosterClientHarness.CATALOG_ID, f.session.searchCatalog(run, owned.copy(resultId = "other")))
        assertNull(f.session.searchCatalog(run, null))
        assertNull(f.session.searchCatalog(run, owned.copy(catalogId = "other")))
        assertNull(f.session.searchCatalog("run-0002", owned))
    }

    // ---- owner changes ------------------------------------------------------

    @Test fun replacedRunEmptiesThePickerKeepsTheQueryAndRetiresEveryProof() {
        val f = SavedPickerFixture()
        val drawn = f.showResult()
        val dialog = f.mintFor(f.session.ownedEntries(f.h.endpoint.state().savedOwnership).first())
        f.refresh(hostRunId = null, dialog = dialog)
        assertSame(drawn, f.display, "an owner without a current roster replaces nothing")
        assertTrue(dialog.isCurrent)
        f.refresh(hostRunId = "run-0002", dialog = dialog)
        assertEquals(SavedUiState(f.host, hostRunId = "run-0002", query = "needle"), f.display)
        assertAllRetired(drawn, dialog)
    }

    @Test fun replacedConnectionKeepsTheResultAsUnknownAndItsFirstReadIsNotOlder() {
        val f = SavedPickerFixture()
        // Two reads, so the adopted sequence is above the next channel's first one.
        f.showResult()
        val drawn = f.showResult()
        f.reconnect()
        f.refresh()
        assertEquals(drawn.copy(status = SavedRequestStatus.Unknown), f.display)
        assertAllRetired(drawn)
        assertFalse(f.session.ownsResult(f.h.endpoint.state().savedOwnership))
        f.drawControls()
        val read = f.admitList()
        assertTrue(assertNotNull(read.sequence) < drawn.sequence)
        assertNull(f.accept(read))
        assertTrue(f.settle(read, f.complete(read.requestId, resultId = "result-2")))
        assertEquals(SavedRequestStatus.Ready, f.display.status)
        assertEquals("result-2", f.display.resultId)
        assertEquals(read.sequence, f.display.sequence)
    }

    // ---- paging -------------------------------------------------------------

    @Test fun nextWindowReplacesThePageWithTheOwnersOwnTotalsAndOffset() {
        val f = SavedPickerFixture()
        val drawn = f.showResult()
        assertEquals(2L, drawn.issueCount)
        val read = f.admitWindow(offset = 3L, count = 50L)
        assertNull(f.accept(read))
        assertSame(drawn, f.display, "a window read shows no pending status")
        val rows = listOf(RosterClientHarness.entry(3), RosterClientHarness.entry(4))
        assertTrue(f.settle(read, f.complete(read.requestId, rows, total = 5L, issueCount = 2L, offset = 3L)))
        val page = f.display
        assertEquals(SavedRequestStatus.Ready, page.status)
        assertEquals(rows, page.entries)
        assertEquals(listOf(5L, 2L, 3L), listOf(page.total, page.issueCount, page.offset))
        assertEquals(listOf(read.requestId, read.sequence), listOf(page.requestId, page.sequence))
        assertEquals(SavedMoreDecision.NOTHING_MORE, page.moreDecision())
        assertSame(drawn.listProof, page.listProof)
        assertNull(page.windowProof, "the previous window's proof never addresses the new page")
        assertTrue(page.entryProofs.isEmpty())
        // The owner still holds both windows; only the drawn page gets controls.
        assertEquals(listOf("entry-3", "entry-4"),
            f.session.ownedEntries(f.h.endpoint.state().savedOwnership).map { it.entryId })
    }

    @Test fun windowSupersededByANewerSearchLosesTheRace() {
        val f = SavedPickerFixture()
        f.showResult()
        val window = f.admitWindow(offset = 3L, count = 50L)
        assertNull(f.accept(window))
        f.h.drain()
        val search = f.admitList()
        assertNull(f.accept(search))
        val pending = f.display
        f.settle(window, f.superseded(window))
        assertSame(pending, f.display)
        f.settle(search, f.complete(search.requestId, resultId = "result-2"))
        assertEquals("result-2", f.display.resultId)
        assertEquals(SavedRequestStatus.Ready, f.display.status)
    }

    // ---- deletion -----------------------------------------------------------

    @Test fun confirmedDeleteClosesItsDialogAndAdoptsExactlyOneFreshList() {
        val f = SavedPickerFixture()
        f.showResult()
        val delete = confirm(f)
        assertTrue(f.session.deleting)
        val before = f.display
        val settled = delete.deleted()
        assertTrue(settled.closeDialog)
        assertFalse(settled.timeoutUnavailable)
        assertAllRetired(before, delete.dialog.proof)
        val relist = assertNotNull(settled.relist)
        assertEquals("needle", relist.command.query)
        assertEquals(1_000L, relist.command.firstReplyTimeoutMs)
        // Nothing is deleted locally: only the status, preparation and controls changed.
        assertEquals(before.copy(status = SavedRequestStatus.Requesting, deletePreparation = null, listProof = null,
            windowProof = null, entryProofs = emptyMap()), f.display)
        f.refresh(dialog = null)
        assertEquals(SavedRequestStatus.Requesting, f.display.status, "its own closed dialog does not cancel it")

        val read = f.admitRead(relist.operation, relist.command)
        assertNull(f.accept(read))
        assertTrue(f.session.deleting)
        assertTrue(f.settle(read, f.complete(read.requestId, resultId = "result-2")))
        assertEquals(SavedRequestStatus.Ready, f.display.status)
        assertEquals("result-2", f.display.resultId)
        assertFalse(f.session.deleting)
        // The adopted result is ordinary: later picker changes do not make it unknown.
        f.refresh(otherDialog = true)
        assertEquals(SavedRequestStatus.Ready, f.display.status)
    }

    @Test fun changedPickerCancelsTheFreshListAndItsLateResultStaysOut() {
        val changes = listOf<Pair<String, (SavedPickerFixture, AtomicBoolean) -> Unit>>(
            "query edit" to { f: SavedPickerFixture, _: AtomicBoolean -> f.session.editQuery("needle2") },
            "other dialog" to { f: SavedPickerFixture, _: AtomicBoolean -> f.refresh(otherDialog = true) },
            "leave" to { f: SavedPickerFixture, _: AtomicBoolean -> f.session.leave(); f.savedRoute = false },
            "target lost" to { f: SavedPickerFixture, _: AtomicBoolean -> f.session.cancelDeletion(f.host) },
            "window lost" to { _: SavedPickerFixture, window: AtomicBoolean -> window.set(false) },
        )
        for ((name, change) in changes) {
            val f = SavedPickerFixture()
            f.showResult()
            val delete = confirm(f)
            val relist = assertNotNull(delete.deleted().relist, name)
            val read = f.admitRead(relist.operation, relist.command)
            assertNull(f.accept(read), name)
            assertEquals(SavedRequestStatus.Requesting, f.display.status, name)
            change(f, delete.window)
            f.refresh()
            val canceled = f.display
            assertEquals(SavedRequestStatus.Unknown, canceled.status, name)
            assertEquals(3, canceled.entries.size, name)
            delete.window.set(true)
            f.h.drain()
            // The endpoint already refuses the canceled read's late transfer.
            f.settle(read, settledIn(f.h.deliver(RosterFrame.SavedWindowBegin(read.requestId, run, "late", "late", 0, 0, 0, 0, 0))))
            assertSame(canceled, f.display, name)
            // Even a complete one already in hand cannot be adopted.
            f.project(read, RosterClientEvent.OperationSettled(read.key.kind, read.requestId, run,
                RosterRequestResult.OwnerResult(RosterOwnerOutcome.SavedWindow(
                    RosterSavedWindowFacts.Complete(run, "late", "late", 0L, 0L, 0L, emptyList())))))
            assertSame(canceled, f.display, name)
        }
    }

    @Test fun cancelingAnotherHostsDeletionLeavesThisOne() {
        val f = SavedPickerFixture()
        f.showResult()
        confirm(f)
        f.session.cancelDeletion(HostId.parse("host-2"))
        assertTrue(f.session.deleting)
        f.session.cancelDeletion(f.host)
        assertFalse(f.session.deleting)
    }

    @Test fun unsubmittedFreshListEndsAsUnknown() {
        for (end in listOf<(SavedPickerSession.Read) -> Unit>({ it.refused() }, { it.notStarted() })) {
            val f = SavedPickerFixture()
            f.showResult()
            end(assertNotNull(confirm(f).deleted().relist).operation)
            f.refresh()
            assertEquals(SavedRequestStatus.Unknown, f.display.status)
        }
    }

    @Test fun deletedClosesOnlyItsOwnDialogAndNeverRelistsPastAReplacement() {
        val f = SavedPickerFixture()
        f.showResult()
        val delete = confirm(f)
        val before = f.display
        val replacement = f.mintFor(delete.dialog.target)
        val settled = delete.deleted(shown = replacement)
        assertFalse(settled.closeDialog)
        assertNull(settled.relist)
        assertTrue(replacement.isCurrent)
        assertSame(before, f.display)
    }

    @Test fun missingFirstReplyWaitClosesTheDialogWithoutAFreshList() {
        val f = SavedPickerFixture()
        f.showResult()
        val settled = confirm(f).deleted(firstReplyTimeoutMs = null)
        assertTrue(settled.timeoutUnavailable)
        assertTrue(settled.closeDialog)
        assertNull(settled.relist)
        assertEquals(SavedRequestStatus.Ready, f.display.status)
    }

    @Test fun refusedDeleteShowsItsReasonAndCannotRelistLater() {
        val f = SavedPickerFixture()
        f.showResult()
        val delete = confirm(f)
        val refused = delete.answer(OwnerSavedDeleteFacts.Refused(SavedDeleteRefusalReason.STALE))
        assertEquals(SavedPickerSession.EntrySettlement.Reported, delete.settle(refused))
        assertEquals(SavedDeletePreparation(delete.dialog.target, SavedDeletePreparationStatus.Refused(SavedDeleteRefusalReason.STALE)),
            f.display.deletePreparation)
        val forged = refused.copy(result = RosterRequestResult.OwnerResult(
            RosterOwnerOutcome.SavedDelete(OwnerSavedDeleteFacts.Deleted(SavedDeleteMethod.TRASH))))
        assertNull((delete.settle(forged) as SavedPickerSession.EntrySettlement.Deleted).relist)
    }

    @Test fun entryResultsFromAReplacedPickerWriteNothing() {
        val changes = listOf<(SavedPickerFixture) -> Unit>(
            { it.session.editQuery("needle2") },
            { it.session.leave(); it.savedRoute = false },
            { it.refresh("run-0002") },
        )
        for (change in changes) {
            val f = SavedPickerFixture()
            f.showResult()
            val target = f.session.ownedEntries(f.h.endpoint.state().savedOwnership).first()
            val prepare = f.admitDelete(target)
            f.h.drain()
            val event = settledIn(f.h.deliver(RosterFrame.SavedDeleteResult(prepare.requestId, OwnerSavedDeleteFacts.ConfirmationRequired)))
            change(f)
            val replaced = f.display
            assertEquals(SavedPickerSession.EntrySettlement.Reported, f.session.settleEntry(prepare.operation, event, null, 1_000L))
            assertSame(replaced, f.display)
        }
    }

    @Test fun confirmationAnswersOnlyTheResultItWasAskedAbout() {
        val f = SavedPickerFixture()
        f.showResult()
        val dialog = prepare(f)
        assertTrue(f.session.offersConfirmedDelete(dialog.target, dialog.proof, dialog))
        assertFalse(f.session.offersConfirmedDelete(dialog.target, dialog.proof, null))
        assertFalse(f.session.offersConfirmedDelete(dialog.target, f.mintFor(dialog.target), dialog))
        assertFalse(f.session.offersConfirmedDelete(dialog.target.copy(entryId = "entry-1"), dialog.proof, dialog))
        // A newer read adopts the same handles and entries again: still another result.
        f.showResult()
        assertEquals(dialog.target, SavedEntryTarget.of(f.display, f.display.entries.first()))
        assertFalse(f.session.offersConfirmedDelete(dialog.target, dialog.proof, dialog))
    }

    // ---- delete driver ------------------------------------------------------

    private fun command(target: SavedEntryTarget, proof: RosterSendProof.PickerEntry) =
        RosterSavedDeleteCommand(target.hostRunId, target.catalogId, target.resultId, target.entryId, proof)

    private fun SavedPickerFixture.admitDelete(target: SavedEntryTarget): SavedPickerFixture.Admitted<SavedPickerSession.EntryAction> {
        val action = assertNotNull(session.beginEntry(target))
        return admitted(h.push(h.endpoint.savedDeletePrepare(command(target, RosterClientHarness.entryProof(h.generation,
            target.hostRunId, target.catalogId, target.resultId, target.entryId))))) { action.admitted(it) }
    }

    /** Prepare the first drawn entry; the owner asks for confirmation. */
    private fun prepare(f: SavedPickerFixture): SavedDeleteDialog {
        val target = f.session.ownedEntries(f.h.endpoint.state().savedOwnership).first()
        val prepare = f.admitDelete(target)
        f.h.drain()
        val settled = f.session.settleEntry(prepare.operation, settledIn(f.h.deliver(
            RosterFrame.SavedDeleteResult(prepare.requestId, OwnerSavedDeleteFacts.ConfirmationRequired))), null, 1_000L)
        assertEquals(SavedPickerSession.EntrySettlement.ConfirmDelete(target, assertNotNull(SavedResultTarget.of(f.display))), settled)
        assertEquals(SavedDeletePreparation(target, SavedDeletePreparationStatus.ConfirmationRequired), f.display.deletePreparation)
        return SavedDeleteDialog(target, f.mintFor(target))
    }

    private fun confirm(f: SavedPickerFixture): ConfirmedDelete {
        val dialog = prepare(f)
        val window = AtomicBoolean(true)
        val click = assertNotNull(FrozenAction.capture(dialog.proof))
        val target = dialog.target
        val send = RosterSendProof.PickerEntry(f.h.generation, target.hostRunId, target.catalogId, target.resultId,
            target.entryId, 1L, click, click)
        val action = assertNotNull(f.session.beginConfirmedDelete(target, send, dialog.proof, click, RosterUiProof { window.get() }))
        val admitted = f.admitted(f.h.push(f.h.endpoint.savedDeleteConfirmed(command(target, send), click))) { action.admitted(it) }
        f.h.drain()
        return ConfirmedDelete(f, dialog, window, admitted)
    }

    private class ConfirmedDelete(val f: SavedPickerFixture, val dialog: SavedDeleteDialog, val window: AtomicBoolean,
                                  val admitted: SavedPickerFixture.Admitted<SavedPickerSession.EntryAction>) {
        fun answer(facts: OwnerSavedDeleteFacts): RosterClientEvent.OperationSettled =
            settledIn(f.h.deliver(RosterFrame.SavedDeleteResult(admitted.requestId, facts)))
        fun settle(event: RosterClientEvent.OperationSettled, shown: UiActionProof? = dialog.proof, firstReplyTimeoutMs: Long? = 1_000L) =
            f.session.settleEntry(admitted.operation, event, shown, firstReplyTimeoutMs)
        fun deleted(shown: UiActionProof? = dialog.proof, firstReplyTimeoutMs: Long? = 1_000L) =
            settle(answer(OwnerSavedDeleteFacts.Deleted(SavedDeleteMethod.TRASH)), shown, firstReplyTimeoutMs)
                as SavedPickerSession.EntrySettlement.Deleted
    }

    private fun assertAllRetired(drawn: SavedUiState, dialog: UiActionProof? = null) {
        val proofs = listOfNotNull(drawn.listProof, drawn.windowProof, dialog) +
            drawn.entryProofs.values.flatMap { listOfNotNull(it.resume, it.deletePrepare) }
        assertEquals(if (dialog == null) 8 else 9, proofs.size)
        assertTrue(proofs.none { it.isCurrent })
    }
}
