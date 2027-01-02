package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.roster.*
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerSavedDeleteFacts

/**
 * The one Saved picker: its drawn state, the identity of the view it belongs to, and every
 * decision about which operation may still change it.
 *
 * Each list, search, window, resume, or delete starts as an [Operation] frozen from the
 * picker it was raised from. A settlement is projected only through that receipt, so a
 * delayed answer for an edited query, another owner or run, a replaced connection, a
 * departed route, or a newer read writes nothing. Status feedback, settlement ordering and
 * the post-delete continuation keep their own helpers; this class decides their order.
 *
 * It never calls the runtime, selects a host, opens or closes a dialog, or mints a proof.
 * The caller does, and hands back what it minted through [showControls]. This class only
 * retires proofs it was given. Main-confined, like the controller that owns it.
 *
 * [generationOf] and [savedRoute] read the caller's live facts at each decision.
 */
class SavedPickerSession(
    private val generationOf: (HostId) -> Long?,
    private val savedRoute: () -> Boolean,
) {
    /** The immutable receipt of one Saved operation, frozen where it was raised. */
    sealed class Operation(internal val pickerEpoch: Long) {
        /** Bind the exact accepting step. The result replaces this receipt. */
        abstract fun admitted(pending: RosterPendingOperation?): Operation

        /** The endpoint refused it or was never reached. */
        abstract fun refused()

        /** The caller had no capacity to submit it at all. */
        abstract fun notStarted()
    }

    /** One list, search or window read. [intake] is set only when its pending status is shown. */
    class Read internal constructor(
        pickerEpoch: Long,
        internal val query: String,
        internal val intake: SavedReadFeedback.View? = null,
        internal val continuation: AcceptedSavedDeletion? = null,
        internal val sequence: Long? = null,
    ) : Operation(pickerEpoch) {
        override fun admitted(pending: RosterPendingOperation?): Read =
            Read(pickerEpoch, query, intake, continuation, pending?.sequence)
        override fun refused() { continuation?.cancel() }
        override fun notStarted() { continuation?.cancel() }
    }

    /** One resume, delete preparation or confirmed delete of an exact drawn entry. */
    class EntryAction internal constructor(
        pickerEpoch: Long,
        internal val target: SavedEntryTarget,
        internal val result: SavedResultTarget,
        internal val deletion: AcceptedSavedDeletion? = null,
    ) : Operation(pickerEpoch) {
        override fun admitted(pending: RosterPendingOperation?): EntryAction {
            deletion?.admitted(pending)
            return this
        }
        override fun refused() { deletion?.cancel() }
        override fun notStarted() = Unit
    }

    /** What the caller owes after one entry action settled. */
    sealed interface EntrySettlement {
        /** Nothing beyond reporting the result. */
        data object Reported : EntrySettlement

        /** The owner asks for a deliberate confirmation of this exact entry. */
        data class ConfirmDelete(val target: SavedEntryTarget, val result: SavedResultTarget) : EntrySettlement

        /** The owner deleted the entry. */
        class Deleted internal constructor(
            /** The dialog shown is still the one that confirmed this delete; close only that one. */
            val closeDialog: Boolean,
            /** The one fresh list to submit, already displayed as requesting. */
            val relist: Relist?,
            /** The fresh list was dropped because no first-reply wait is available. */
            val timeoutUnavailable: Boolean,
        ) : EntrySettlement
    }

    class Relist internal constructor(val command: RosterSavedListCommand, val operation: Read)

    /** The picker as drawn. Only this class changes it. */
    var display: SavedUiState = SavedUiState.EMPTY
        private set

    /** Advances whenever the picker stops being the view earlier operations came from. */
    private var epoch = 0L
    private var connectionGeneration: Long? = null
    /** Channel of the adopted result's sequence. */
    private var resultGeneration: Long? = null
    /** The exact result whose entry the owner last asked to confirm. */
    private var deleteScope: SavedResultTarget? = null
    private var deletion: AcceptedSavedDeletion? = null
    private val feedback = SavedReadFeedback()
    private val relistFeedback = SavedRefreshFeedback()
    private val settlements = SavedReadSettlementFence()

    /** True from a confirmed delete until its fresh list is adopted or [cancelDeletion] runs. */
    val deleting: Boolean get() = deletion != null

    private fun view() = SavedReadFeedback.View(display.selectedHostId, display.hostRunId, display.query,
        epoch, display.selectedHostId?.let(generationOf), savedRoute())

    // ---- picker identity ----------------------------------------------------

    /** Start a fresh picker, after [leave] retired the previous one. */
    fun open(host: HostId, generation: Long?, hostRunId: String?) {
        connectionGeneration = generation
        display = SavedUiState(selectedHostId = host, hostRunId = hostRunId)
    }

    /** The route is being replaced: nothing raised so far may write here again. */
    fun leave() {
        cancelDeletion()
        epoch++
    }

    fun editQuery(query: String) {
        cancelDeletion()
        epoch++
        retire(display.listProof)
        display = display.copy(query = query, listProof = null)
    }

    /**
     * Adopt the selected owner's published facts. A replaced connection keeps the drawn
     * result but makes it unknown; a replaced run starts an empty picker with the same
     * query. [hostRunId] is null while the owner has no current roster.
     */
    fun observeOwner(hostRunId: String?, dialog: UiActionProof?) {
        val generation = display.selectedHostId?.let(generationOf)
        if (connectionGeneration != generation) {
            retireProofs(dialog)
            connectionGeneration = generation
            if (display.resultId != null) display = display.copy(status = SavedRequestStatus.Unknown)
        }
        if (hostRunId != null && display.hostRunId != hostRunId) {
            retireProofs(dialog)
            epoch++
            display = SavedUiState(selectedHostId = display.selectedHostId, hostRunId = hostRunId, query = display.query)
        }
        display = feedback.observe(view(), display)
        // The post-delete list is not tracked by that helper; a canceled continuation
        // retires only its own pending display, never a replacement read's Requesting.
        display = relistFeedback.observe(display, trackedRead = feedback.pending != null)
    }

    // ---- controls -----------------------------------------------------------

    /** True when the owner still holds exactly the drawn result. */
    fun ownsResult(ownership: RosterSavedOwnership?): Boolean = ownership != null &&
        ownership.hostRunId == display.hostRunId && ownership.catalogId == display.catalogId &&
        ownership.resultId == display.resultId

    /** The drawn entries whose handles the owner still holds, in drawn order. */
    fun ownedEntries(ownership: RosterSavedOwnership?): List<SavedEntryTarget> {
        if (ownership == null || !ownsResult(ownership)) return emptyList()
        return display.entries.filter { entry -> ownership.windows.any { entry.entryId in it.entryIds } }
            .mapNotNull { SavedEntryTarget.of(display, it) }
    }

    /** Draw the proofs the caller minted for the current controls. */
    fun showControls(listProof: UiActionProof?, windowProof: UiActionProof?,
                     entryProofs: Map<SavedEntryKey, SavedEntryControlProofs>) {
        display = display.copy(listProof = listProof, windowProof = windowProof, entryProofs = entryProofs)
    }

    /** True only for the list control drawn for exactly this owner, run and query. */
    fun offers(intent: ClientIntent.RequestSavedList): Boolean =
        display.selectedHostId == intent.target.hostId && display.hostRunId == intent.target.hostRunId &&
            display.query == intent.query && display.listProof === intent.proof

    /** True only for the window control drawn for exactly this result. */
    fun offers(intent: ClientIntent.RequestSavedWindow): Boolean =
        SavedResultTarget.of(display) == intent.target && display.windowProof === intent.proof

    /** True only for the resume or delete control drawn for exactly this entry. */
    fun offersEntry(target: SavedEntryTarget, proof: UiActionProof, delete: Boolean): Boolean {
        val drawn = display.proofsFor(SavedEntryKey.of(target))
        return shows(target) && (if (delete) drawn.deletePrepare else drawn.resume) === proof
    }

    /** True only for the open confirmation of this entry, within the result it was asked about. */
    fun offersConfirmedDelete(target: SavedEntryTarget, proof: UiActionProof, dialog: SavedDeleteDialog?): Boolean =
        shows(target) && SavedResultTarget.of(display) == deleteScope &&
            dialog != null && dialog.target == target && dialog.proof === proof

    private fun shows(target: SavedEntryTarget): Boolean =
        display.entries.any { SavedEntryTarget.of(display, it) == target }

    /** The drawn catalog a search may reuse, or null when only a fresh list is possible. */
    fun searchCatalog(hostRunId: String, ownership: RosterSavedOwnership?): String? = display.catalogId?.takeIf {
        ownership != null && ownership.hostRunId == hostRunId && ownership.catalogId == it
    }

    // ---- operations ---------------------------------------------------------

    /** Receipt for a user list or search, whose pending status is shown once admitted. */
    fun beginList(): Read = Read(epoch, display.query, intake = view())

    fun beginWindow(): Read = Read(epoch, display.query)

    /** Receipt for a resume or a delete preparation. */
    fun beginEntry(target: SavedEntryTarget): EntryAction? =
        SavedResultTarget.of(display)?.let { EntryAction(epoch, target, it) }

    /** Receipt for a confirmed delete. It owns at most one fresh list afterwards. */
    fun beginConfirmedDelete(target: SavedEntryTarget, send: RosterSendProof.PickerEntry, dialog: UiActionProof,
                             click: FrozenAction, lifetime: RosterUiProof): EntryAction? {
        val result = SavedResultTarget.of(display) ?: return null
        val accepted = AcceptedSavedDeletion.capture(target, result, epoch, display.query, send, dialog, click, lifetime)
            ?: return null
        deletion = accepted
        return EntryAction(epoch, target, result, accepted)
    }

    fun cancelDeletion() {
        deletion?.cancel()
        deletion = null
    }

    fun cancelDeletion(host: HostId) {
        if (display.selectedHostId == host) cancelDeletion()
    }

    /** Latch any picker, dialog, window or owner loss, even if those facts later return. */
    fun observeDeletion(dialog: UiActionProof?, otherDialog: Boolean) {
        deletion?.let {
            it.observe(display, epoch, dialog, otherDialog)
            it.isStillCurrent()
        }
    }

    /**
     * After an accepted read and its correlation lookup. Status only: the committed Search
     * proof and every drawn control keep their identity and placement.
     */
    fun readAccepted(key: OperationKey, read: Read, settledInSameStep: Boolean) {
        display = feedback.accepted(key, read.sequence, read.intake, settledInSameStep, view(), display)
    }

    /** Settle one read. False when its connection was replaced, so there is nothing to report. */
    fun settleRead(key: OperationKey, read: Read, event: RosterClientEvent.OperationSettled): Boolean {
        display = feedback.observe(view(), display)
        val currentConnection = generationOf(key.hostId) == key.channelGeneration
        if (currentConnection && mayProject(key, read)) project(key, read, event)
        // A canceled continuation is retired by observeOwner(); only its exact live
        // settlement ends this display ownership here.
        read.continuation?.takeIf { it.isStillCurrent() }?.let { relistFeedback.settled(it) }
        display = feedback.settled(key, view(), display)
        return currentConnection
    }

    private fun isCurrent(operation: Operation): Boolean = operation.pickerEpoch == epoch && savedRoute()

    private fun mayProject(key: OperationKey, read: Read): Boolean {
        if (read.continuation?.isStillCurrent() == false || !isCurrent(read)) return false
        // An older read superseded by the displayed pending read writes nothing.
        if (!feedback.projects(key) || display.selectedHostId != key.hostId) return false
        // A delayed older read cannot replace a newer result already adopted on this channel,
        // nor a newer read's non-data answer, which leaves the displayed sequence unchanged.
        return !SavedReadFeedback.olderThanAdopted(read.sequence, key.channelGeneration, display, resultGeneration) &&
            settlements.projects(key, read.sequence)
    }

    private fun project(key: OperationKey, read: Read, event: RosterClientEvent.OperationSettled) {
        val owner = (event.result as? RosterRequestResult.OwnerResult)?.outcome
        if (owner !is RosterOwnerOutcome.SavedWindow || display.query != read.query || display.hostRunId != event.hostRunId) {
            display = display.copy(status = when (event.result) {
                is RosterRequestResult.NotSent -> SavedRequestStatus.Refused()
                else -> SavedRequestStatus.Unknown
            })
            return
        }
        when (val facts = owner.facts) {
            is RosterSavedWindowFacts.Complete -> {
                // A complete transfer is published only from the exact correlated request.
                // Null pending is legal for same-step non-data settlement; a complete transfer
                // cannot be synthesized without the accepted sequence.
                val sequence = read.sequence
                if (sequence != null && (read.continuation == null || read.continuation.adoptResult())) {
                    if (deletion === read.continuation) deletion = null
                    resultGeneration = key.channelGeneration
                    display = display.copy(status = SavedRequestStatus.Ready, hostRunId = facts.hostRunId,
                        catalogId = facts.catalogId, resultId = facts.resultId, requestId = event.requestId, sequence = sequence,
                        total = facts.total, issueCount = facts.issueCount, offset = facts.offset, entries = facts.entries,
                        transferComplete = true, windowProof = null, entryProofs = emptyMap())
                } else display = display.copy(status = SavedRequestStatus.Unknown)
            }
            is RosterSavedWindowFacts.Refused -> display = display.copy(status = SavedRequestStatus.Refused(facts.reason))
            RosterSavedWindowFacts.Unavailable -> display = display.copy(status = SavedRequestStatus.Unavailable)
            RosterSavedWindowFacts.Unknown -> display = display.copy(status = SavedRequestStatus.Unknown)
        }
    }

    /**
     * Settle one entry action on its own connection. [dialog] is the delete confirmation now
     * shown, and [firstReplyTimeoutMs] the configured wait for the fresh list.
     */
    fun settleEntry(action: EntryAction, event: RosterClientEvent.OperationSettled, dialog: UiActionProof?,
                    firstReplyTimeoutMs: Long?): EntrySettlement {
        if (!isCurrent(action)) return EntrySettlement.Reported
        val facts = ((event.result as? RosterRequestResult.OwnerResult)?.outcome as? RosterOwnerOutcome.SavedDelete)?.facts
        if (facts !is OwnerSavedDeleteFacts.Deleted) action.deletion?.cancel()
        if (facts == null || SavedResultTarget.of(display) != action.result || !shows(action.target)) {
            return EntrySettlement.Reported
        }
        if (facts is OwnerSavedDeleteFacts.Deleted) return deleted(action, event, dialog, firstReplyTimeoutMs)
        display = display.copy(deletePreparation = SavedDeletePreparation(action.target, when (facts) {
            OwnerSavedDeleteFacts.ConfirmationRequired -> SavedDeletePreparationStatus.ConfirmationRequired
            is OwnerSavedDeleteFacts.Refused -> SavedDeletePreparationStatus.Refused(facts.reason)
            else -> SavedDeletePreparationStatus.Unknown
        }))
        if (facts != OwnerSavedDeleteFacts.ConfirmationRequired) return EntrySettlement.Reported
        deleteScope = action.result
        return EntrySettlement.ConfirmDelete(action.target, action.result)
    }

    private fun deleted(action: EntryAction, event: RosterClientEvent.OperationSettled, dialog: UiActionProof?,
                        firstReplyTimeoutMs: Long?): EntrySettlement {
        val continuation = action.deletion ?: return EntrySettlement.Reported
        val refresh = if (firstReplyTimeoutMs == null) {
            continuation.cancel()
            null
        } else continuation.refresh(event, display, epoch, dialog, firstReplyTimeoutMs = firstReplyTimeoutMs)
        // Completion may close only its own dialog, even if the read was canceled.
        // Never dismiss a replacement or infer a result from this deletion.
        val closeDialog = continuation.ownsDialog(dialog)
        if (closeDialog) {
            retireProofs(dialog)
            deleteScope = null
        }
        val relist = refresh?.let {
            // This continuation owns its synchronously raised display; it is not
            // presented as a picker-intake read by SavedReadFeedback.
            relistFeedback.shown(continuation)
            display = it.display
            Relist(it.command, Read(epoch, it.command.query, continuation = continuation))
        }
        return EntrySettlement.Deleted(closeDialog, relist, timeoutUnavailable = firstReplyTimeoutMs == null)
    }

    private fun retireProofs(dialog: UiActionProof?) {
        retire(display.listProof)
        retire(display.windowProof)
        retire(dialog)
        display.entryProofs.values.forEach { retire(it.resume); retire(it.deletePrepare) }
    }

    private fun retire(proof: UiActionProof?) {
        (proof as? MutableUiActionProof)?.invalidate(UiProofInvalidationReason.TARGET_CHANGE)
    }
}
