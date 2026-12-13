package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientEvent
import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientPhase
import io.github.rfairburn.pireviewgate.core.client.roster.RosterOperationKind
import io.github.rfairburn.pireviewgate.core.client.roster.RosterOwnerOutcome
import io.github.rfairburn.pireviewgate.core.client.roster.RosterPendingOperation
import io.github.rfairburn.pireviewgate.core.client.roster.RosterProjectionState
import io.github.rfairburn.pireviewgate.core.client.roster.RosterRequestResult
import io.github.rfairburn.pireviewgate.core.client.runtime.HostLanePhase
import io.github.rfairburn.pireviewgate.core.client.runtime.HostRuntimeState
import io.github.rfairburn.pireviewgate.core.client.runtime.TerminalTarget
import io.github.rfairburn.pireviewgate.core.client.ui.ClientRoute
import io.github.rfairburn.pireviewgate.core.client.ui.CloneCreateNotice
import io.github.rfairburn.pireviewgate.core.client.ui.CreateProviderChoice
import io.github.rfairburn.pireviewgate.core.client.ui.CreateSessionDialog
import io.github.rfairburn.pireviewgate.core.client.ui.UiActionProof
import io.github.rfairburn.pireviewgate.core.client.ui.UiProofScreen
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneWorkspaceRequest
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerCreateFacts
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One deliberately submitted rowless create whose owner later names the row it
 * actually started.
 *
 * The create form is rowless, so this is not a row-selection proof and it is not a
 * retry, a row factory, or a second navigation store. It is the missing provenance
 * between an actual committed Create form and the owner's own `started` answer: the
 * form proof and frozen click are captured at the synchronous submit boundary, and
 * only the exact accepted request in the exact owner run may [started] it.
 *
 * The owner's `started` answer is never user consent by itself. [started] requires
 * the exact accepted request and the exact submitted form; [mayActivate] and [claim]
 * additionally require that form's committed receipt to have been still current at
 * `started`, and permit exactly one activation of the exact returned row after the
 * controller has observed that row in a CURRENT roster. A separate one-way focus
 * lifetime is not retired by the form's normal closure but is permanently retired by
 * a later focus or pause loss. No row is fabricated here, and cancellation is
 * permanent so a later metadata refresh cannot revive it.
 */
class AcceptedCreateActivation private constructor(
    val hostId: HostId,
    val connectionGeneration: Long,
    val hostRunId: String,
    val workspace: String,
    /** The exact provider the submitted form chose; native and Pi use different capabilities. */
    val provider: CreateProviderChoice,
    /** The exact create-workspace choice of the submitted form. */
    val createWorkspace: Boolean,
    /** The exact clone choice of the submitted form (#857), or `null` for no clone. */
    val clone: CloneWorkspaceRequest?,
    val formProof: UiActionProof,
    val originRoute: ClientRoute,
    private val click: FrozenAction,
) {
    private val live = AtomicBoolean(true)
    private var accepted: RosterPendingOperation? = null
    private var returned: StartedRow? = null
    private val claimed = AtomicBoolean(false)
    private val superseded = AtomicBoolean(false)
    private val focusLifetime = AtomicBoolean(true)
    @Volatile private var activationAuthorized = false

    /** The exact owner-returned row, after an actual correlated `started` answer. */
    data class StartedRow(val hostRunId: String, val rowId: String)

    /** The accepted returned row while this activation is still live and unclaimed. */
    val returnedRow: StartedRow?
        get() = returned?.takeIf { mayActivate }

    /** True only when the exact submitted form receipt was still current at `started`. */
    val mayActivate: Boolean
        get() = live.get() && !claimed.get() && !superseded.get() && focusLifetime.get() && activationAuthorized

    fun cancel() {
        live.set(false)
    }

    /**
     * A newer explicit user action retires delayed navigation but not the fact that
     * the owner may still name the row. The exact submitted form may still close, which
     * prevents a duplicate create; [mayActivate] stays false forever.
     */
    fun supersede() {
        superseded.set(true)
    }

    /**
     * Record a focus or pause loss after this continuation exists. The form's normal
     * closure must not call this; a later resume can never revive the activation.
     */
    fun focusLost() {
        focusLifetime.set(false)
    }

    /**
     * Accept only the exact pending-create metadata returned by this side's admitting
     * step. Later endpoint state is not evidence about this request.
     */
    fun admitted(pending: RosterPendingOperation?) {
        if (!live.get() || accepted != null || pending == null || pending.kind != RosterOperationKind.CREATE ||
            pending.requestId.isBlank() || pending.hostRunId != hostRunId || pending.sequence == null ||
            pending.rowId != null) {
            if (live.get()) cancel()
            return
        }
        accepted = pending
    }

    /**
     * Record the actual owner `started` answer for this exact accepted request.
     *
     * Returns the returned run/row only when the form receipt is the same submitted
     * form and its semantic owner/workspace/create-workspace choice are unchanged.
     * The controller may then close that exact form. Any other outcome or correlation
     * cancels permanently; no other result opens the form or mints a target. Whether
     * navigation is authorized is kept separate in [mayActivate], so a retired receipt
     * is never recaptured.
     */
    fun started(event: RosterClientEvent.OperationSettled, form: CreateSessionDialog?): StartedRow? {
        if (!live.get() || returned != null || claimed.get()) return null
        val pending = accepted ?: run { cancel(); return null }
        if (event.kind != RosterOperationKind.CREATE || event.requestId != pending.requestId ||
            event.hostRunId != hostRunId || form == null || form.proof !== formProof ||
            form.selectedHostId != hostId || form.workspaceDraft != workspace ||
            form.createWorkspace != createWorkspace || form.cloneRequest != clone ||
            click.target != formProof.target) {
            cancel()
            return null
        }
        val facts = ((event.result as? RosterRequestResult.OwnerResult)?.outcome as? RosterOwnerOutcome.Create)?.facts
        if (facts !is OwnerCreateFacts.Started || facts.hostRunId != hostRunId || facts.rowId.isBlank()) {
            cancel()
            return null
        }
        val row = StartedRow(facts.hostRunId, facts.rowId)
        returned = row
        // The form is still the exact submitted form, so the controller may close it.
        // Navigation additionally needs the committed receipt to still be current at
        // this settlement; a retired proof is never recaptured or treated as consent.
        activationAuthorized = click.isStillCurrent()
        return row
    }

    /**
     * The default-visible missing-destination notice for the still-open Create
     * form (#919). Pure display state: it mutates nothing here and arms, retries,
     * selects, or navigates nothing.
     *
     * Returns [form] with [CreateSessionDialog.missingWorkspaceNotice] applied only
     * when [event] is THIS accepted submit's settled Create answer carrying the
     * negotiated specific `workspace-missing` fact AND [form] is still the exact
     * submitted form: same receipt, owner, draft, provider, and create-workspace
     * choice. Any other settled answer for this submit clears the notice, so a
     * retry's generic refusal cannot leave a stale specific label. A settled answer
     * for another request, or any form that is not the exact submitted one, returns
     * [form] unchanged: a late result can never label or clear a replacement form.
     */
    fun settledCreateNotice(event: RosterClientEvent.OperationSettled, form: CreateSessionDialog?): CreateSessionDialog? {
        if (form == null) return null
        val pending = accepted ?: return form
        if (event.kind != RosterOperationKind.CREATE || event.requestId != pending.requestId ||
            event.hostRunId != hostRunId ||
            form.proof !== formProof || form.selectedHostId != hostId ||
            form.workspaceDraft != workspace || form.createWorkspace != createWorkspace ||
            form.cloneRequest != clone || form.provider != provider
        ) {
            return form
        }
        val facts = ((event.result as? RosterRequestResult.OwnerResult)?.outcome as? RosterOwnerOutcome.Create)?.facts
        val notice = facts === OwnerCreateFacts.WorkspaceMissing
        val cloneNotice = if (clone == null) null else cloneNoticeFor(event)
        return if (form.missingWorkspaceNotice == notice && form.cloneNotice == cloneNotice) {
            form
        } else {
            form.copy(missingWorkspaceNotice = notice, cloneNotice = cloneNotice)
        }
    }

    /**
     * The fixed clone result for THIS accepted clone submit when its host route was
     * withdrawn or replaced before it settled (#857), for example a relay that went
     * away after the clone write.
     *
     * The form and navigation belong to the old route, so nothing here labels a
     * form, opens a row, or retries: the controller only publishes a fixed status.
     * Returns the same notice [settledCreateNotice] would give — the owner's failure
     * reason, or "not started; check for a leftover checkout" for any other sent
     * answer including unknown — and `null` for a request that was never sent, a
     * started session, a non-clone create, a cancelled activation, or a settlement
     * that does not correlate with this exact accepted request.
     */
    fun routeLostCloneNotice(event: RosterClientEvent.OperationSettled): CloneCreateNotice? {
        if (clone == null || !live.get()) return null
        val pending = accepted ?: return null
        if (event.kind != RosterOperationKind.CREATE || event.requestId != pending.requestId ||
            event.hostRunId != hostRunId
        ) {
            return null
        }
        return cloneNoticeFor(event)
    }

    /**
     * True while the open form can still hold an owner-bound result for this submit
     * (#857): the route is connected on the exact submitted generation
     * ([routeGeneration], [routeConnected]) and [lane] is this owner's attached lane on
     * that generation, not stopping or detached, with a CURRENT roster for the exact
     * submitted owner run. An attached lane can still deliver a create result after
     * its roster subscription ends, but the form drops an owner-bound notice once no
     * CURRENT run backs it, so the controller uses the dismiss-only result instead.
     */
    fun ownerBindingHolds(routeGeneration: Long?, routeConnected: Boolean, lane: HostRuntimeState?): Boolean {
        if (!routeConnected || routeGeneration != connectionGeneration || lane == null) return false
        val roster = lane.roster
        return lane.hostId == hostId && lane.lane == HostLanePhase.ATTACHED &&
            lane.connectionGeneration == connectionGeneration &&
            !roster.stopRequested && roster.phase != RosterClientPhase.DETACHED &&
            roster.projection.state == RosterProjectionState.CURRENT && roster.projection.hostRunId == hostRunId
    }

    /**
     * A clone submit's fixed result (#857): the owner's own failure reason, or — for
     * any other sent-and-not-started answer, including an unknown outcome — the
     * advice to check for a leftover checkout before retrying, because a finished
     * checkout or partial staging files may remain. A never-sent request cloned
     * nothing, and a started session needs no advice.
     */
    private fun cloneNoticeFor(event: RosterClientEvent.OperationSettled): CloneCreateNotice? {
        val facts = ((event.result as? RosterRequestResult.OwnerResult)?.outcome as? RosterOwnerOutcome.Create)?.facts
        return when {
            facts is OwnerCreateFacts.CloneFailed -> CloneCreateNotice.Failed(facts.reason)
            facts is OwnerCreateFacts.Started -> null
            event.result is RosterRequestResult.NotSent -> null
            else -> CloneCreateNotice.NotStarted
        }
    }

    /** True only for the exact returned row, on the exact connection attempt. */
    fun authorizes(target: TerminalTarget, connectionGeneration: Long): Boolean {
        val row = returned ?: return false
        return mayActivate && accepted != null &&
            connectionGeneration == this.connectionGeneration &&
            target.hostId == hostId && target.ownerRunId == row.hostRunId && target.rowId == row.rowId
    }

    /** Consume the one activation this accepted create can ever authorize. */
    fun claim(target: TerminalTarget, connectionGeneration: Long): Boolean {
        if (!authorizes(target, connectionGeneration)) return false
        if (!claimed.compareAndSet(false, true)) return false
        return true
    }

    companion object {
        /**
         * The controller's whole decision for a create that settled after its host
         * route was withdrawn or replaced (#857).
         *
         * Returns the fixed clone notice to publish as status only when [activation]
         * is a clone submit that is still the controller's current [submitted] create,
         * the settlement correlates with it ([routeLostCloneNotice]), and the visible
         * [currentStatus] is still exactly its own [pendingStatus] — so a newer
         * operation's feedback is never overwritten. Everything else returns `null`.
         * It never labels a form, activates a row, or asks for a retry.
         */
        fun routeLostCloneStatus(
            activation: AcceptedCreateActivation?,
            submitted: AcceptedCreateActivation?,
            event: RosterClientEvent.OperationSettled,
            currentStatus: String?,
            pendingStatus: String,
        ): CloneCreateNotice? {
            if (activation == null || submitted !== activation || currentStatus != pendingStatus) return null
            return activation.routeLostCloneNotice(event)
        }

        /**
         * The default-visible, dismiss-only result for a create that settled after its
         * host route or owner binding was lost (#857): the route's generation changed,
         * or [ownerBindingHolds] no longer holds ([routeLost]).
         *
         * Returns the fixed clone notice only when [activation] is a clone submit that
         * is still the controller's current [submitted] create and the settlement
         * correlates with it ([routeLostCloneNotice]). Unlike [routeLostCloneStatus] it
         * does not depend on the diagnostic status text, so it also covers a settlement
         * processed before admission returned, when no pending text was ever shown.
         * It never labels a form, activates a row, or asks for a retry.
         */
        fun routeLostCloneResult(
            activation: AcceptedCreateActivation?,
            submitted: AcceptedCreateActivation?,
            event: RosterClientEvent.OperationSettled,
            routeLost: Boolean,
        ): CloneCreateNotice? {
            if (!routeLost || activation == null || submitted !== activation) return null
            return activation.routeLostCloneNotice(event)
        }

        /**
         * Capture the committed form receipt at the synchronous submit boundary.
         *
         * The form, selected owner, workspace, create-workspace choice, and live click
         * must all name the same create. `originRoute` records where the form was
         * opened so the controller can cancel a delayed activation after any later
         * explicit navigation; it is never used to restrict Create to the session list.
         */
        fun capture(
            hostId: HostId,
            connectionGeneration: Long,
            hostRunId: String,
            workspace: String,
            form: CreateSessionDialog,
            click: FrozenAction,
            originRoute: ClientRoute,
            createWorkspace: Boolean = false,
            clone: CloneWorkspaceRequest? = null,
        ): AcceptedCreateActivation? {
            val token = form.proof.target
            if (!click.isStillCurrent() || click.target != token ||
                token.screen != UiProofScreen.SESSION_CREATE || token.hostId != hostId ||
                token.hostRunId != hostRunId || token.rowId != null ||
                form.selectedHostId != hostId || form.workspaceDraft != workspace ||
                form.createWorkspace != createWorkspace || form.cloneRequest != clone) return null
            val provider = form.provider ?: return null
            return AcceptedCreateActivation(hostId, connectionGeneration, hostRunId, workspace, provider,
                createWorkspace, clone, form.proof, originRoute, click)
        }
    }
}
