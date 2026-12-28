package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.roster.RosterNativeRenameCommand
import io.github.rfairburn.pireviewgate.core.client.roster.RosterOwnerOutcome
import io.github.rfairburn.pireviewgate.core.client.roster.RosterRequestResult
import io.github.rfairburn.pireviewgate.core.client.roster.RosterSendProof
import io.github.rfairburn.pireviewgate.core.client.ui.ClientDialogs
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.HostUiState
import io.github.rfairburn.pireviewgate.core.client.ui.NativeRenameSessionDialog
import io.github.rfairburn.pireviewgate.core.client.ui.NativeRenameTarget
import io.github.rfairburn.pireviewgate.core.client.ui.RosterFreshness
import io.github.rfairburn.pireviewgate.core.client.ui.SessionUiState
import io.github.rfairburn.pireviewgate.core.client.ui.UiActionProof
import io.github.rfairburn.pireviewgate.core.client.ui.UiProofScreen
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.isNativeNameSelection
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerCodexRenameFacts
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire

/** Why one exact Codex rename target is not admissible against the current owner view. */
enum class NativeRenameRowRefusal {
    HOST_ABSENT,
    DISCONNECTED,
    CAPABILITY_UNSUPPORTED,
    ROSTER_NOT_CURRENT,
    RUN_CHANGED,
    ROW_MISSING,
    STALE,
    NO_NATIVE_BACKEND,
    NATIVE_BACKEND_CHANGED,
    NON_CODEX_BACKEND,
    NO_NATIVE_NAME_SELECTION,
    NATIVE_NAME_SELECTION_CHANGED,
}

/** Exact Codex rename admission of one owner row and its pinned selection. */
sealed interface NativeRenameRowAdmission {
    data class Admitted(val row: SessionUiState) : NativeRenameRowAdmission
    data class Refused(val reason: NativeRenameRowRefusal) : NativeRenameRowAdmission
}

/**
 * Exact Codex rename admission.
 *
 * The fence is the stable owner triple, the owner-reported Codex backend, and the
 * exact owner-minted selection pinned by the written form. It requires both the
 * native lane and the separate Codex rename capability, a CURRENT snapshot of the
 * exact owner run, and the same row/backend/selection. A Pi native conversation
 * tuple is never consulted, and a newer selection is never substituted.
 */
object NativeRenameRowFence {
    fun current(host: HostUiState?, target: NativeRenameTarget): NativeRenameRowAdmission {
        val base = target.base
        if (host == null || host.host.id != base.hostId) return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.HOST_ABSENT)
        if (host.connection != HostConnectionState.CONNECTED) {
            return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.DISCONNECTED)
        }
        if (!host.capabilities.supports(RosterWire.NATIVE_NAME_CAPABILITY) ||
            !host.capabilities.supports(RosterWire.NATIVE_CAPABILITY)
        ) {
            return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.CAPABILITY_UNSUPPORTED)
        }
        val roster = host.roster
        if (roster == null || roster.freshness != RosterFreshness.CURRENT) {
            return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.ROSTER_NOT_CURRENT)
        }
        if (roster.hostRunId != base.hostRunId) return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.RUN_CHANGED)
        val row = roster.rows.firstOrNull {
            it.hostId == base.hostId && it.hostRunId == base.hostRunId && it.rowId == base.rowId
        } ?: return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.ROW_MISSING)
        if (row.stale) return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.STALE)
        if (!row.backendReported) {
            return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.NO_NATIVE_BACKEND)
        }
        val observed = row.nativeBackend
            ?: return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.NO_NATIVE_BACKEND)
        if (target.backend != NativeCliBackend.CODEX || observed != NativeCliBackend.CODEX) {
            return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.NON_CODEX_BACKEND)
        }
        if (observed != target.backend) {
            return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.NATIVE_BACKEND_CHANGED)
        }
        val targetSelection = target.nativeNameSelection?.takeIf(::isNativeNameSelection)
            ?: return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.NO_NATIVE_NAME_SELECTION)
        val observedSelection = row.nativeNameSelection?.takeIf(::isNativeNameSelection)
            ?: return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.NO_NATIVE_NAME_SELECTION)
        if (observedSelection != targetSelection) {
            return NativeRenameRowAdmission.Refused(NativeRenameRowRefusal.NATIVE_NAME_SELECTION_CHANGED)
        }
        return NativeRenameRowAdmission.Admitted(row)
    }

    fun row(host: HostUiState?, target: NativeRenameTarget): SessionUiState? =
        (current(host, target) as? NativeRenameRowAdmission.Admitted)?.row
}

/**
 * One deliberate exact Codex rename, from the committed click to the settlement
 * that may close it. Only the owner's confirmed `renamed` fact closes that exact
 * form. A refusal, an unknown owner or transport outcome, a never-sent request, a
 * replacement form, or a foreign result leaves every row and form untouched;
 * nothing is renamed locally or retried.
 */
class NativeRenameSubmission private constructor(
    val host: HostId,
    val generation: Long,
    val command: RosterNativeRenameCommand,
    val proof: UiActionProof,
    private val form: NativeRenameSessionDialog,
) {
    fun closeIfConfirmed(
        current: ClientDialogs,
        eventHostRunId: String,
        result: RosterRequestResult,
    ): ClientDialogs {
        // A refresh may copy the pending form while retaining the exact same receipt
        // object, so identity of the containing dialog is not this form's marker.
        if (current.nativeRenameSession != form) return current
        val target = form.target.base
        if (form.proof !== proof || target.hostId != host || target.hostRunId != eventHostRunId) return current
        if (form.target.nativeNameSelection == null) return current
        val token = proof.target
        if (token.screen != UiProofScreen.NATIVE_SESSION_RENAME ||
            token.hostId != target.hostId || token.hostRunId != target.hostRunId || token.rowId != target.rowId
        ) {
            return current
        }
        val outcome = (result as? RosterRequestResult.OwnerResult)?.outcome as? RosterOwnerOutcome.NativeRename
            ?: return current
        return when (outcome.facts) {
            OwnerCodexRenameFacts.RENAMED -> current.copy(nativeRenameSession = null)
            OwnerCodexRenameFacts.REFUSED,
            OwnerCodexRenameFacts.UNKNOWN,
            -> current
        }
    }

    companion object {
        fun begin(
            host: HostUiState?,
            generation: Long,
            form: NativeRenameSessionDialog,
            proof: UiActionProof,
        ): NativeRenameSubmission? {
            if (form.proof !== proof || proof.target.screen != UiProofScreen.NATIVE_SESSION_RENAME) return null
            val target = form.target
            NativeRenameRowFence.row(host, target) ?: return null
            val frozen = FrozenAction.capture(proof) ?: return null
            val command = RosterNativeRenameCommand(
                hostRunId = target.base.hostRunId,
                rowId = target.base.rowId,
                backend = target.backend,
                name = form.nameDraft,
                proof = RosterSendProof.NativeRowAction(
                    channelGeneration = generation,
                    hostRunId = target.base.hostRunId,
                    rowId = target.base.rowId,
                    backend = target.backend,
                    ui = frozen,
                    nativeNameSelection = target.nativeNameSelection,
                ),
                nativeNameSelection = target.nativeNameSelection,
            )
            return NativeRenameSubmission(target.base.hostId, generation, command, proof, form)
        }
    }
}
