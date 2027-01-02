package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.roster.*
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.*
import kotlin.test.*

/**
 * The production [SavedPickerSession] over the actual endpoint, admission/settlement
 * correlation and committed proofs. It stands in only for the caller's runtime calls, live
 * facts and proof minting; every picker decision is the session's own.
 */
internal class SavedPickerFixture {
    /** The selected owner's current channel. [reconnect] replaces it. */
    var h = RosterClientHarness()
        private set
    val host: HostId = HostId.parse("host-1")
    val generations = mutableMapOf(host to h.generation)
    var savedRoute = true
    val session = SavedPickerSession({ generations[it] }, { savedRoute })
    val correlation = OperationCorrelation<SavedPickerSession.Operation>()
    val display: SavedUiState get() = session.display
    private var minted = 10L

    init {
        connect()
        session.open(host, h.generation, RosterClientHarness.RUN_ID)
        session.editQuery("needle")
        drawControls()
    }

    private fun connect() { h.subscribed(); h.publishSnapshot(); h.exposeDelete() }

    /** A replacement channel, whose own attempt sequences start again. Not yet observed. */
    fun reconnect() {
        h = RosterClientHarness(generation = h.generation + 1)
        connect()
        generations[host] = h.generation
    }

    /** The picker part of one controller refresh, without minting. */
    fun refresh(hostRunId: String? = RosterClientHarness.RUN_ID, dialog: UiActionProof? = null, otherDialog: Boolean = false) {
        session.observeDeletion(dialog, otherDialog)
        session.observeOwner(hostRunId, dialog)
    }

    /** Mint and commit one proof for every control the session says may be drawn. */
    fun drawControls() {
        val ownership = h.endpoint.state().savedOwnership
        session.showControls(
            listProof = mint(UiProofScreen.SESSION_CREATE),
            windowProof = SavedResultTarget.of(display)?.takeIf { session.ownsResult(ownership) }
                ?.let { mint(UiProofScreen.SAVED_DELETE, it.catalogId, it.resultId) },
            entryProofs = session.ownedEntries(ownership).associate {
                SavedEntryKey.of(it) to SavedEntryControlProofs(mintFor(it), mintFor(it))
            },
        )
    }

    fun mintFor(target: SavedEntryTarget): MutableUiActionProof =
        mint(UiProofScreen.SAVED_DELETE, target.catalogId, target.resultId, target.entryId)

    private fun mint(screen: UiProofScreen, catalog: String? = null, result: String? = null, entry: String? = null) =
        MutableUiActionProof(UiActionTargetToken(screen, host, hostRunId = RosterClientHarness.RUN_ID,
            catalogId = catalog, resultId = result, entryId = entry, generation = ++minted)).also {
            val epoch = it.beginDraw(); it.setCriticalIdentityReadable(true); it.markCommitted(epoch)
        }

    /** One operation the endpoint accepted, whose admission may still be held off Main. */
    class Admitted<T : SavedPickerSession.Operation>(val key: OperationKey, val operation: T, val sequence: Long?, val sendIndex: Int) {
        val requestId: String get() = key.requestId
    }

    /** One actual LIST admission, from the drawn Search control unless [ui] or [read] say otherwise. */
    fun admitList(
        ui: RosterUiProof = assertNotNull(FrozenAction.capture(assertNotNull(display.listProof))),
        read: SavedPickerSession.Read = session.beginList(),
    ): Admitted<SavedPickerSession.Read> = admitRead(read, RosterSavedListCommand(RosterClientHarness.RUN_ID, display.query, 0, 50,
        RosterClientHarness.readProof(h.generation, RosterClientHarness.RUN_ID, ui = ui)))

    fun admitRead(read: SavedPickerSession.Read, command: RosterSavedListCommand): Admitted<SavedPickerSession.Read> {
        correlation.begin(host, h.generation)
        return admitted(h.push(h.endpoint.savedList(command))) { read.admitted(it) }
    }

    /** One actual WINDOW admission for the drawn result. */
    fun admitWindow(offset: Long, count: Long): Admitted<SavedPickerSession.Read> {
        val target = assertNotNull(SavedResultTarget.of(display))
        val read = session.beginWindow()
        correlation.begin(host, h.generation)
        return admitted(h.push(h.endpoint.savedWindow(RosterSavedWindowCommand(target.hostRunId, target.catalogId,
            target.resultId, offset, count, RosterClientHarness.readProof(h.generation, target.hostRunId,
                target.catalogId, target.resultId))))) { read.admitted(it) }
    }

    fun <T : SavedPickerSession.Operation> admitted(step: RosterClientStep, bind: (RosterPendingOperation?) -> T): Admitted<T> {
        val accepted = step.events.filterIsInstance<RosterClientEvent.OperationAccepted>().single()
        val pending = step.state.pending.firstOrNull { it.requestId == accepted.requestId }
        return Admitted(OperationKey(host, h.generation, accepted.kind, accepted.requestId), bind(pending),
            pending?.sequence, h.sends.lastIndex)
    }

    /** The admission returns to Main. A settlement already in hand is returned, not yet projected. */
    fun accept(read: Admitted<SavedPickerSession.Read>): RosterClientEvent.OperationSettled? {
        val settled = correlation.accept(read.key, read.operation)?.second
        session.readAccepted(read.key, read.operation, settled != null)
        correlation.end(host, read.key.channelGeneration)
        return settled
    }

    /** One correlated settlement reaches the session. */
    fun settle(read: Admitted<SavedPickerSession.Read>, event: RosterClientEvent.OperationSettled): Boolean {
        assertSame(read.operation, assertNotNull(correlation.settle(read.key, event)).first)
        return project(read, event)
    }

    fun project(read: Admitted<SavedPickerSession.Read>, event: RosterClientEvent.OperationSettled): Boolean =
        session.settleRead(read.key, read.operation, event)

    fun complete(requestId: String, entries: List<OwnerSavedEntry> = listOf(RosterClientHarness.entry(1)),
                 total: Long = entries.size.toLong(), issueCount: Long = 0L, offset: Long = 0L,
                 catalogId: String = RosterClientHarness.CATALOG_ID, resultId: String = RosterClientHarness.RESULT_ID,
    ): RosterClientEvent.OperationSettled {
        h.drain()
        h.deliver(RosterFrame.SavedWindowBegin(requestId, RosterClientHarness.RUN_ID, catalogId, resultId,
            total = total, issueCount = issueCount, offset = offset, rows = entries.size.toLong(), pageCount = 1L))
        h.deliver(RosterFrame.SavedWindowPage(requestId, 0L, entries))
        return settledIn(h.deliver(RosterFrame.SavedWindowEnd(requestId, rows = entries.size.toLong(), pageCount = 1L)))
    }

    fun answer(requestId: String, outcome: OwnerSavedWindowOutcome): RosterClientEvent.OperationSettled {
        h.drain()
        return settledIn(h.deliver(RosterFrame.SavedWindowResult(requestId, outcome)))
    }

    /** The endpoint's own settlement of a read it superseded while admitting a newer one. */
    fun superseded(read: Admitted<*>): RosterClientEvent.OperationSettled =
        h.events.filterIsInstance<RosterClientEvent.OperationSettled>().single { it.requestId == read.requestId }
            .also { assertEquals(RosterRequestResult.Unknown, it.result) }

    /** Adopt and draw a first page of three entries out of five, with entry and Load More controls. */
    fun showResult(): SavedUiState {
        val read = admitList()
        assertNull(accept(read))
        assertTrue(settle(read, complete(read.requestId, (0 until 3).map { RosterClientHarness.entry(it) }, total = 5L, issueCount = 2L)))
        refresh()
        drawControls()
        assertEquals(SavedRequestStatus.Ready, display.status)
        assertEquals(3, display.entryProofs.size)
        return display
    }

    companion object {
        fun settledIn(step: RosterClientStep): RosterClientEvent.OperationSettled =
            step.events.filterIsInstance<RosterClientEvent.OperationSettled>().single()

        /** Only status and its presentation base differ: proofs, handles and entries are identical. */
        fun assertStatusOnly(before: SavedUiState, after: SavedUiState) {
            assertSame(before.listProof, after.listProof)
            assertSame(before.windowProof, after.windowProof)
            assertSame(before.entryProofs, after.entryProofs)
            assertSame(before.entries, after.entries)
            assertEquals(before.copy(status = after.status, readFeedbackBaseStatus = after.readFeedbackBaseStatus), after)
        }
    }
}
