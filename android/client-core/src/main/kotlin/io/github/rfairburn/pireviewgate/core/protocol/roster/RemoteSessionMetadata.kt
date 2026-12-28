package io.github.rfairburn.pireviewgate.core.protocol.roster

import io.github.rfairburn.pireviewgate.core.protocol.native.SessionBackend

/**
 * Inert remote roster row: the display-oriented projection of one owner session
 * that a remote sidebar can render like a local row.
 *
 * Unknown and absent observations stay `null`: they are never coerced to zero,
 * `false`, or idle. Private owner data (agent and account directories,
 * credentials, provider or environment records, prompts, transcripts, question
 * bodies, hidden properties, the native current file, and process or output
 * bytes) is not expressible in this schema, and an unknown key is refused rather
 * than passed through.
 *
 * In this model an absent optional field and a field the owner sent as `null`
 * are the same honest absence, which is exactly how the source decoder treats
 * `exitCode: null`, `error: null`, and `rosterSlotId: null`.
 */

/** Owner-reported lifecycle of one session. */
enum class RosterLifecycle(val wireName: String) {
    STARTING("starting"),
    ALIVE("alive"),
    EXITED("exited"),
    ERROR("error"),
    ;

    companion object {
        fun fromWireName(value: String): RosterLifecycle? = entries.firstOrNull { it.wireName == value }
    }
}

/** How the owner's native conversation is persisted, when the owner knows. */
enum class RemoteNativePersistence(val wireName: String) {
    SAVED("saved"),
    UNSAVED("unsaved"),
    UNKNOWN("unknown"),
    ;

    companion object {
        fun fromWireName(value: String): RemoteNativePersistence? = entries.firstOrNull { it.wireName == value }
    }
}

/** Canonical native conversation identity that may cross the roster boundary. */
data class RemoteNativeSession(
    val sessionId: String,
    /** Positive and monotonic across session changes and reporter reloads. */
    val epoch: Long,
    /** Canonical stored name, otherwise the native first-message fallback. */
    val name: String,
    val persistence: RemoteNativePersistence? = null,
)

/** The callback-delivery states an owner may report on a row (#822). */
enum class RemoteCallbackDeliveryState(val wireName: String) {
    /** Callbacks are not getting through. */
    DEGRADED("degraded"),

    /** The user interrupted the conversation; only with [RosterWire.CALLBACK_PAUSE_CAPABILITY] (#1060). */
    PAUSED("paused"),
    ;

    companion object {
        fun fromWireName(value: String): RemoteCallbackDeliveryState? = entries.firstOrNull { it.wireName == value }
    }
}

/**
 * The owner's per-row callback-delivery state (#822), carried only while the row's
 * managed-subtask callback channel is degraded or paused and only on a channel
 * that negotiated [RosterWire.CALLBACK_HEALTH_CAPABILITY].
 *
 * Absence means "neither, or not reported": it is never a claim that
 * callbacks work. Display metadata only; it carries a fixed word and a bounded
 * count, never a reason, event content, endpoint, or credential.
 *
 * @property undelivered Task or Watch events not delivered during this episode;
 *   a nonnegative safe integer.
 */
data class RemoteCallbackDelivery(
    val state: RemoteCallbackDeliveryState,
    val undelivered: Long,
)

/**
 * The recovery an owner offers on one row (#922), carried only on a channel that
 * negotiated [RosterWire.RECOVER_CAPABILITY]. The word is the owner's own: absence
 * means no recovery is offered, and it is never inferred from a lifecycle, label,
 * backend, or error text.
 */
enum class RemoteRecovery(val wireName: String) {
    RESUME("resume"),
    RETRY("retry"),
    ;

    companion object {
        fun fromWireName(value: String): RemoteRecovery? = entries.firstOrNull { it.wireName == value }
    }
}

/**
 * Display-only roster row for one remote session.
 *
 * @property id Stable row id. Opaque and bounded; data, never a path.
 * @property rosterSlotId The owner's durable sidebar roster slot for this row,
 *   present only when the owner has one for that row and the peer negotiated
 *   [RosterWire.ROSTER_SLOT_CAPABILITY]. Placement metadata only: it never
 *   replaces [id] as the selection, input, or action identity, and it is never
 *   matched against a label, path, or conversation.
 * @property workspace Exact owner-side workspace path; never resolved,
 *   rewritten, filtered, or redacted.
 * @property hasLiveProcess True only while the owner still owns a live native process handle.
 * @property busy `null` means unknown; never rendered as `false` or idle.
 * @property pendingInput `null` means unknown; never rendered as `false`.
 * @property activity Generic top-level activity lines, unchanged from the owner observation.
 * @property nativeSession Canonical native identity, or `null` when the owner
 *   reports no native conversation. Never carries a current file.
 * @property backgroundTasks Observed OWNERSHIP count; `null` means unknown, never zero.
 * @property backgroundShells Observed OWNERSHIP count; `null` means unknown, never zero.
 * @property activeTasks Observed ACTIVITY-INTENT count, independent of the ownership pair.
 * @property activeShells Observed ACTIVITY-INTENT count, independent of the ownership pair.
 * @property exitCode Present only when the owner observed a finite exit code.
 * @property error Bounded, terminal-safe, redacted diagnostic text; absent when none.
 * @property backend The owner's typed backend identity, or `null` when the row
 *   reports none (the legacy Pi row). It is never inferred and never a guess.
 * @property nativeNameSelection The owner-minted opaque UUIDv4 selection for the
 *   current Codex proof/visit, or `null` when no Codex rename selection is live.
 *   It is never a provider thread id, path, or previous name.
 * @property callbackDelivery The owner's callback-delivery state, or
 *   `null` when the row carries none. Unlike the honest-absence fields above, an
 *   explicit wire `null` is a malformed row, never absence.
 * @property recovery The recovery the owner offers on this row, or `null` when it
 *   offers none. An explicit wire `null` is a malformed row, never absence.
 */
data class RemoteSessionMetadata(
    val id: String,
    val label: String,
    val workspace: String,
    val lifecycle: RosterLifecycle,
    val hasLiveProcess: Boolean,
    val inputSurface: Boolean,
    val rosterSlotId: String? = null,
    val busy: Boolean? = null,
    val pendingInput: Boolean? = null,
    val activity: List<String> = emptyList(),
    val nativeSession: RemoteNativeSession? = null,
    val backgroundTasks: Long? = null,
    val backgroundShells: Long? = null,
    val activeTasks: Long? = null,
    val activeShells: Long? = null,
    val exitCode: Double? = null,
    val error: String? = null,
    /**
     * The owner's typed backend identity, present only when the owner row reports
     * one. Absence is the legacy Pi row and is never inferred from a label, a
     * native conversation, a status, or missing Pi telemetry. A present value is
     * the closed host backend set (`pi`, `claude`, `codex`), never a foreign string.
     */
    val backend: SessionBackend? = null,
    /**
     * The owner's callback-delivery state (#822), present only while the
     * owner reports an outage or a pause on a channel that negotiated
     * [RosterWire.CALLBACK_HEALTH_CAPABILITY]. Absence is never "callbacks work".
     */
    val callbackDelivery: RemoteCallbackDelivery? = null,
    /**
     * The owner's offered recovery (#922), present only on a channel that negotiated
     * [RosterWire.RECOVER_CAPABILITY]. Absence is "not offered" and is never filled in.
     */
    val recovery: RemoteRecovery? = null,
    /**
     * Owner-minted exact Codex proof/visit selection. Present only on a Codex row
     * when the owner has a live selection; absence is honest and never inferred.
     */
    val nativeNameSelection: String? = null,
)
