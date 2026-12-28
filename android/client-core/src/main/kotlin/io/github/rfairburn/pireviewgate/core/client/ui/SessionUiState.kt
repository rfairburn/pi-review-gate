package io.github.rfairburn.pireviewgate.core.client.ui

import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.presentation.RemotePresentationIdentity
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.SessionBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.isNativeNameSelection
import io.github.rfairburn.pireviewgate.core.protocol.native.nativeDisplayCaption
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterLifecycle

/**
 * Observed agent activity of one ALIVE row.
 *
 * The five values are exhaustive and [UNKNOWN] is a real answer: it means the
 * observations this client holds do not settle the question, and it is never
 * rendered as idle. Activity is derived only from owner-reported facts, never from
 * terminal traffic.
 */
public enum class AgentActivity {
    /**
     * `busy` is true, or a positive activity-intent count was observed beside a
     * foreground that is not positively at rest.
     */
    RUNNING,

    /**
     * Background work only: the foreground is positively at rest (not busy, no pending
     * input, no open input surface) and at least one activity-intent count is positive.
     */
    BACKGROUND_WORK,

    /** Not running, but input is pending or an input surface is open. */
    WAITING,

    /** Positively idle: not busy, no pending input, and both activity-intent counts are zero. */
    IDLE,

    /** The observations do not settle it. Never collapsed into [IDLE]. */
    UNKNOWN,
}

/** Observed input state of one row, kept separate from [AgentActivity]. */
public enum class InputObservation {
    /** Input is pending, or the owner reports an open input surface. */
    PENDING,

    /** The owner positively reported no pending input. */
    NONE,

    /** The owner did not report this fact. */
    UNKNOWN,
}

/**
 * One remote session row in the client's own view, qualified by the host it came from.
 *
 * [metadata] is the owner's row unchanged — the same [RemoteSessionMetadata] the
 * roster lane decoded, so every current field (label, workspace, lifecycle, live
 * process, busy, pending input, input surface, activity lines, native identity and
 * its persistence, ownership counts, activity-intent counts, exit code, error,
 * roster slot, and exact Codex selection) stays accessible to the native details
 * expansion. This type adds no
 * field of its own and rewrites nothing.
 *
 * [hostId] and [hostRunId] qualify the row: two owners may report the same
 * [RemoteSessionMetadata.id], and they stay distinct rows because their host and
 * run differ. Nothing here is ever keyed by label or workspace.
 *
 * [stale] is true when this row came from a view the client is no longer being fed.
 * A stale row is still drawn, and it is always labelled stale: its activity is
 * never re-derived, guessed, or refreshed from terminal output.
 *
 * [rosterRevision] is the owner revision of the snapshot this row came from, so a
 * frozen action target can record what was on screen without consulting a live
 * store later.
 */
public data class SessionUiState(
    public val hostId: HostId,
    public val hostLabel: String,
    public val hostRunId: String,
    public val stale: Boolean,
    public val rosterRevision: Long,
    public val metadata: RemoteSessionMetadata,
    /**
     * The written row's own commit proof, or `null` when none was minted.
     *
     * Selecting this row for the terminal is an operation the controller must be able
     * to attribute to a frame the operator saw, so the proof travels with the row
     * rather than being manufactured from the decoded roster or from where the UI
     * happens to be. Withholding it simply disables the action.
     */
    public val selectProof: UiActionProof? = null,
    /**
     * Whether this row was observed on a channel that negotiated the native lane, the
     * only lane that reports a row's backend. False means an absent backend is
     * unreported rather than Pi. It belongs to the observation, so a retained stale
     * row keeps the value it was observed with.
     */
    public val backendReported: Boolean = true,
) {
    /** The owner's row id. Never a path, and never unique across hosts on its own. */
    public val rowId: String get() = metadata.id

    /**
     * The owner's typed native backend for this row, or `null` for Pi and for every
     * row that reports no backend. It is copied from [metadata] and never inferred
     * from a label, caption, status, native conversation, or missing Pi telemetry.
     */
    public val nativeBackend: NativeCliBackend? get() = metadata.backend?.nativeCliOrNull()

    /** The owner-minted exact Codex proof/visit selection, or honest absence. */
    public val nativeNameSelection: String? get() = metadata.nativeNameSelection

    /**
     * The harness running this row, or `null` when it is genuinely unknown.
     *
     * A reported backend always wins. An absent one means Pi, but only where the
     * channel could have reported another ([backendReported]). Never inferred from a
     * title, label, model, or activity.
     */
    public val harness: SessionBackend?
        get() = metadata.backend ?: SessionBackend.PI.takeIf { backendReported }

    /**
     * The harness a STARTING card names beside its starting value, or `null` when the
     * row is not starting or its harness is unknown.
     */
    public val startingHarness: SessionBackend?
        get() = harness.takeIf { metadata.lifecycle == RosterLifecycle.STARTING }

    /**
     * False only for a recovery row (#922) whose owner reports an error and no live
     * process: there is no terminal to open, so Open terminal is not offered. Every
     * other row keeps the ordinary rules.
     */
    public val terminalOpenable: Boolean
        get() = metadata.recovery == null || metadata.hasLiveProcess || metadata.lifecycle != RosterLifecycle.ERROR

    /** The owner's reported provider label (including Pi), or `null` when unreported. */
    public val providerLabel: String? get() = metadata.backend?.displayLabel

    /**
     * The owner-reported native row title, with the provider fallback and the
     * host's JS-trim rule, but WITHOUT the display-only "(unavailable)" suffix.
     * It is display context for the Codex form and never carries display grammar.
     */
    public val nativeCaption: String?
        get() = nativeBackend?.let { nativeDisplayCaption(metadata.label, it.displayLabel) }

    /**
     * Canonical card title.
     *
     * A Pi row keeps the existing validated native-conversation name, else the row
     * label. Until the owner has an actual title for it the row
     * is titled by its harness name, exactly as an untitled native CLI row already is.
     * A row whose harness is unknown keeps the owner's text. A native CLI row
     * has no Pi conversation name to show: its title is the
     * owner-reported provider title ([metadata.label]) and nothing else, falling
     * back to the stable provider label when that title is blank. A row the
     * owner reports as errored says it is unavailable with the desktop card's exact
     * grammar, so an unavailable native row can never look like a working session.
     */
    public val displayTitle: String
        get() {
            val title = terminalTitle
            if (harness != SessionBackend.PI) return title
            val unavailable = title == "(session name unavailable)" &&
                (metadata.lifecycle == RosterLifecycle.STARTING || metadata.lifecycle == RosterLifecycle.ALIVE)
            val startingLabel = metadata.nativeSession == null && title == "(session starting)"
            return if (startingLabel || title == "(no messages)" || unavailable) SessionBackend.PI.displayLabel else title
        }

    /** The terminal header keeps the owner-reported title, independently of card placeholders. */
    public val terminalTitle: String
        get() {
            val native = nativeBackend ?: return metadata.nativeSession?.name ?: metadata.label
            val caption = nativeDisplayCaption(metadata.label, native.displayLabel)
            return if (metadata.lifecycle == RosterLifecycle.ERROR) "$caption (unavailable)" else caption
        }

    /** Agent activity for an ALIVE row; `null` for any other lifecycle. */
    public val agentActivity: AgentActivity? get() = classifyAgentActivity(metadata)

    /** Observed input state, independent of [agentActivity]. */
    public val inputObservation: InputObservation get() = classifyInputObservation(metadata)

    /**
     * This row's presentation-order identity, or `null` when it cannot be named.
     *
     * The source precedence rule applies unchanged: a reported durable roster slot is
     * authoritative and a malformed slot is refused rather than quietly replaced by a
     * guessed runtime identity; only a row with no slot at all takes the legacy
     * `[hostRunId, rowId]` runtime identity. Reordering is addressed by this identity
     * and never by a label, a position in a list, or a row id alone.
     */
    public val presentationIdentity: RemotePresentationIdentity?
        get() = metadata.rosterSlotId?.let { RemotePresentationIdentity.slot(hostId, it) }
            ?: RemotePresentationIdentity.legacyRuntime(hostId, hostRunId, rowId)
}

/**
 * Truthful activity classification of one ALIVE row.
 *
 * `busy == true` means running whatever the counts say. A positive activity-intent
 * count beside a foreground that is positively at rest (`busy == false`,
 * `pendingInput == false`, and no open input surface) is background work only; beside
 * any other foreground it means running. Otherwise a
 * pending input or an open input surface means waiting. Otherwise idle requires the
 * complete positive observation: `busy == false`, `pendingInput == false`, and both
 * activity-intent counts present and zero. Anything else is unknown, which includes
 * a missing count: an absent count is never read as zero.
 *
 * Returns `null` for a row whose lifecycle is not ALIVE: lifecycle and activity are
 * different facts and a starting, exited, or errored row has no agent activity to
 * classify.
 */
public fun classifyAgentActivity(metadata: RemoteSessionMetadata): AgentActivity? {
    if (metadata.lifecycle != RosterLifecycle.ALIVE) return null
    val activeTasks = positiveCount(metadata.activeTasks)
    val activeShells = positiveCount(metadata.activeShells)
    if (metadata.busy == true) return AgentActivity.RUNNING
    if ((activeTasks ?: 0L) > 0L || (activeShells ?: 0L) > 0L) {
        val foregroundAtRest = metadata.busy == false && metadata.pendingInput == false && !metadata.inputSurface
        return if (foregroundAtRest) AgentActivity.BACKGROUND_WORK else AgentActivity.RUNNING
    }
    if (metadata.pendingInput == true || metadata.inputSurface) return AgentActivity.WAITING
    return if (
        metadata.busy == false &&
        metadata.pendingInput == false &&
        activeTasks == 0L &&
        activeShells == 0L
    ) {
        AgentActivity.IDLE
    } else {
        AgentActivity.UNKNOWN
    }
}

/**
 * Truthful input observation of one row.
 *
 * Lifecycle and input are reported separately by the owner, so this stays
 * independent of [classifyAgentActivity]: an ALIVE row can be running and still
 * have input pending, and a row with no live process has no input observation to
 * make.
 */
public fun classifyInputObservation(metadata: RemoteSessionMetadata): InputObservation = when {
    metadata.pendingInput == true || metadata.inputSurface -> InputObservation.PENDING
    metadata.pendingInput == false -> InputObservation.NONE
    else -> InputObservation.UNKNOWN
}

/** A count the owner positively reported; a missing or negative count is `null`. */
private fun positiveCount(value: Long?): Long? = value?.takeIf { it >= 0L }

/**
 * One frozen action target: the exact row one drawn control addressed.
 *
 * The triple ([hostId], [hostRunId], [rowId]) is the only row authority, and
 * [rosterRevision] records the snapshot the control was drawn from. A later
 * metadata change never retargets a target that is already on screen. Admission
 * decides which drawn context must still match: session-card Open terminal uses
 * [SessionCardOpenKey], while the terminal chooser keeps the exact target match.
 */
public data class SessionActionTarget(
    public val hostId: HostId,
    public val hostRunId: String,
    public val rowId: String,
    public val rosterRevision: Long,
    public val drawnTitle: String,
) {
    public companion object {
        /** Freeze the target for one row as it is currently drawn. */
        public fun of(row: SessionUiState): SessionActionTarget = SessionActionTarget(
            hostId = row.hostId,
            hostRunId = row.hostRunId,
            rowId = row.rowId,
            rosterRevision = row.rosterRevision,
            drawnTitle = row.displayTitle,
        )
    }
}

/**
 * The semantic identity of one session card's Open terminal control.
 *
 * The stable owner triple identifies the row and [drawnTitle] records the title the
 * card drew. [SessionActionTarget.rosterRevision] is deliberately absent: a roster
 * republish that only advances the revision presents the same card action, so it must
 * not retire that action's committed standing. A changed title or owner row still
 * changes this key and therefore still requires a fresh proof.
 */
public data class SessionCardOpenKey(
    public val hostId: HostId,
    public val hostRunId: String,
    public val rowId: String,
    public val drawnTitle: String,
) {
    public companion object {
        public fun of(target: SessionActionTarget): SessionCardOpenKey = SessionCardOpenKey(
            hostId = target.hostId,
            hostRunId = target.hostRunId,
            rowId = target.rowId,
            drawnTitle = target.drawnTitle,
        )

        public fun of(row: SessionUiState): SessionCardOpenKey = SessionCardOpenKey(
            hostId = row.hostId,
            hostRunId = row.hostRunId,
            rowId = row.rowId,
            drawnTitle = row.displayTitle,
        )
    }
}

/**
 * One frozen rename target, additionally fenced to the row's native conversation
 * tuple.
 *
 * [expectedSessionId] and [expectedSessionEpoch] are the owner's own identity for
 * the conversation the operator was looking at, so a rename cannot land on a later
 * conversation that reused the row id. [currentName] is the name that was on screen;
 * it is display context for the confirmation only, and nothing here renames a row
 * optimistically.
 */
public data class RenameTarget(
    public val base: SessionActionTarget,
    public val expectedSessionId: String,
    public val expectedSessionEpoch: Long,
    public val currentName: String,
) {
    public companion object {
        /**
         * Freeze a rename target, or `null` when the row reports no native
         * conversation: without the owner's tuple there is nothing to fence a rename
         * to, so no rename affordance is offered rather than guessing one.
         */
        public fun of(row: SessionUiState): RenameTarget? {
            val native = row.metadata.nativeSession ?: return null
            return RenameTarget(
                base = SessionActionTarget.of(row),
                expectedSessionId = native.sessionId,
                expectedSessionEpoch = native.epoch,
                currentName = native.name,
            )
        }
    }
}

/**
 * One frozen exact Codex rename target: the drawn owner row, its observed Codex
 * backend, and the owner-minted selection pinned when the edit form opened. It
 * carries NO Pi native conversation tuple, provider thread id, or path.
 *
 * [currentCaption] is the owner-reported title the card drew; it is display
 * context only. No title is applied locally and no backend is inferred from it.
 */
public data class NativeRenameTarget(
    public val base: SessionActionTarget,
    public val backend: NativeCliBackend,
    public val currentCaption: String,
    public val nativeNameSelection: String? = null,
) {
    public companion object {
        /**
         * Freeze an exact Codex target, or `null` unless this row reports Codex and
         * carries a valid current owner-minted selection. A Pi/Claude row, a row
         * without a backend, and a missing/invalid selection are never retargeted.
         */
        public fun of(row: SessionUiState): NativeRenameTarget? {
            if (!row.backendReported) return null
            val native = row.nativeBackend ?: return null
            if (native != NativeCliBackend.CODEX) return null
            val selection = row.nativeNameSelection?.takeIf(::isNativeNameSelection) ?: return null
            return NativeRenameTarget(
                base = SessionActionTarget.of(row),
                backend = native,
                currentCaption = row.nativeCaption ?: row.displayTitle,
                nativeNameSelection = selection,
            )
        }
    }
}

/**
 * A row of the unified, globally ordered session list.
 *
 * Rows are ordered by saved host order first, then by the owner's own order inside
 * that host. No sorting by status, no grouping by label, and no re-ordering of the
 * owner's rows: the owner's snapshot order is preserved so a row stays where the
 * operator saw it.
 */
public fun unifiedSessionRows(hostStates: List<HostUiState>): List<SessionUiState> =
    hostStates.flatMap { it.rows }

/**
 * The controller's ordering key for one row: the same qualifying triple the rows
 * themselves carry, with no second identity and no rank.
 *
 * A controller that has a canonical global order — the existing presentation-order
 * owner's sequence, for instance — states it as a list of these keys. That is a
 * projection of an order that already exists elsewhere, not another row store: the
 * rows still arrive only from [HostUiState.roster].
 */
public data class SessionRowKey(
    public val hostId: HostId,
    public val hostRunId: String,
    public val rowId: String,
) {
    public companion object {
        /** The key one row answers to. */
        public fun of(row: SessionUiState): SessionRowKey = SessionRowKey(row.hostId, row.hostRunId, row.rowId)
    }
}

/**
 * Unified session rows in the order the client renders them.
 *
 * When [rowOrder] is empty there is no stated global order and rows fall back to
 * saved host order, then each owner's own order inside that host. When it is present
 * it is honoured verbatim, so one host's rows may legitimately be interleaved with
 * another's. Keys naming a row that is not currently present are skipped, and rows
 * the order does not name are appended in fallback order rather than dropped, so an
 * incomplete order never hides a live row.
 */
public fun orderedSessionRows(
    hostStates: List<HostUiState>,
    rowOrder: List<SessionRowKey> = emptyList(),
): List<SessionUiState> {
    val fallback = unifiedSessionRows(hostStates)
    if (rowOrder.isEmpty()) return fallback
    val remaining = LinkedHashMap<SessionRowKey, SessionUiState>()
    fallback.forEach { remaining.putIfAbsent(SessionRowKey.of(it), it) }
    val ordered = ArrayList<SessionUiState>(fallback.size)
    rowOrder.forEach { key -> remaining.remove(key)?.let { ordered.add(it) } }
    ordered.addAll(remaining.values)
    return ordered
}

/**
 * The neighbours one row may be moved against, in the rendered order.
 *
 * Neighbours come from the same global projection that is rendered, so a move can
 * cross a host boundary: the presentation order is host-independent, and a row's
 * neighbour above may well belong to another host. Returns `null` entries for the
 * ends of the list.
 */
public fun sessionRowNeighbours(
    orderedRows: List<SessionUiState>,
    row: SessionUiState,
): Pair<SessionUiState?, SessionUiState?> {
    val index = orderedRows.indexOfFirst {
        it.hostId == row.hostId && it.hostRunId == row.hostRunId && it.rowId == row.rowId
    }
    if (index < 0) return null to null
    return orderedRows.getOrNull(index - 1) to orderedRows.getOrNull(index + 1)
}

/**
 * Hosts that contribute no rows, with why.
 *
 * A host that never produced a snapshot is unknown, not empty; a host with a
 * zero-row snapshot is empty. The native list labels these differently instead of
 * silently dropping either. The one host it leaves out entirely is a live host whose
 * current snapshot positively reported zero rows — see [emptyHostRows].
 */
public sealed interface EmptyHostRow {
    /** The host this row explains. */
    public val host: HostUiState

    /** Saved, but no roster has ever been observed on this connection. */
    public data class NeverReported(override val host: HostUiState) : EmptyHostRow

    /**
     * The owner positively reported zero sessions on a host whose connection is not
     * live right now, so the placeholder's Connect action is still the honest next
     * step. A zero-row snapshot on a live connection is not labelled at all.
     */
    public data class ReportedEmpty(override val host: HostUiState) : EmptyHostRow

    /** A snapshot is on screen but is no longer live. */
    public data class Stale(override val host: HostUiState) : EmptyHostRow
}

/**
 * The hosts that currently contribute no rows, in saved order.
 *
 * A live host whose CURRENT snapshot positively reported zero rows contributes no
 * placeholder: the empty roster is the owner's answer, and a card offering Connect
 * would present a working connection as a connection problem. Every other host with
 * no rows keeps its honest placeholder and its Connect action — one that never
 * reported a roster, one whose zero-row snapshot aged out (even while it is still
 * connected), and one whose connection is not live. This labels what is displayed;
 * it changes no host, connection, or roster state.
 */
public fun emptyHostRows(hostStates: List<HostUiState>): List<EmptyHostRow> = hostStates.mapNotNull { host ->
    when {
        host.roster == null -> EmptyHostRow.NeverReported(host)
        host.isStale && host.rows.isEmpty() -> EmptyHostRow.Stale(host)
        host.rows.isEmpty() && !host.hasLiveEmptyRoster -> EmptyHostRow.ReportedEmpty(host)
        else -> null
    }
}

/**
 * True only when the owner positively reported a zero-row roster this client is
 * still being fed over a live connection: a CURRENT snapshot and a connected host.
 * Both facts are required, so a connection that is not live never loses its Connect
 * action, and an absent or stale snapshot is never read as a reported zero.
 */
private val HostUiState.hasLiveEmptyRoster: Boolean
    get() = connection == HostConnectionState.CONNECTED &&
        roster?.freshness == RosterFreshness.CURRENT &&
        rows.isEmpty()
