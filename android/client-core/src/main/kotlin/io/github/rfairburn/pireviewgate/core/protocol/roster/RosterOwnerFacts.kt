package io.github.rfairburn.pireviewgate.core.protocol.roster

/**
 * The fixed fact sets an owner reports back, and the opaque entry shape of one
 * Saved catalog row.
 *
 * Each fact set is only what the owner could positively observe, and none of them
 * is a retry, reconnect, replay, or resubmit instruction. No raw error, payload,
 * path, signal, or exception text is expressible in any of them, and none of them
 * carries authority: an owner outcome never creates, selects, focuses, removes,
 * or renames anything on this side. Only a later complete authoritative roster
 * snapshot changes what this side sees.
 */

/** The fixed facts one owner close established. */
enum class OwnerCloseFacts(val wireName: String) {
    /** This owner's manager confirmed removing the row. */
    REMOVED("removed"),
    /** An actually observed exit on a row the owner cleanly refused to remove. */
    STOPPED_RETAINED("stopped-retained"),
    /** The row is not positively idle, so the owner's stop ladder never started. */
    CONFIRMATION_REQUIRED("confirmation-required"),
    /** The bounded ladder ended without an observed exit; state is unconfirmed. */
    UNCONFIRMED("unconfirmed"),
    /** Nothing was stopped, signalled, or removed, positively established before any stop. */
    REFUSED("refused"),
    /** This row already has an in-flight close; nothing was re-signalled or queued. */
    BUSY("busy"),
    /** Unobservable: neither removal nor retention is established. */
    UNKNOWN("unknown"),
    ;

    companion object {
        fun fromWireName(value: String): OwnerCloseFacts? = entries.firstOrNull { it.wireName == value }
    }
}

/**
 * The fixed facts one owner recovery (#922) established. None of them changes a row
 * here: the owner's next complete snapshot is the only thing that does.
 */
sealed interface OwnerRecoverFacts {
    /**
     * The exact conversation is open again in the same slot. [rowId] is its new
     * opaque row id; nothing is claimed about focus, selection, or display.
     */
    data class Reopened(val rowId: String) : OwnerRecoverFacts

    /** An attempt ran and did not reopen it; the slot and identity were kept. */
    data object Failed : OwnerRecoverFacts

    /** Nothing was attempted. */
    data object Refused : OwnerRecoverFacts

    /** An attempt for this row is already running; nothing was queued. */
    data object Busy : OwnerRecoverFacts

    /** Unobservable: neither success nor failure is established. */
    data object Unknown : OwnerRecoverFacts
}

/** The fixed facts one owner create established. */
sealed interface OwnerCreateFacts {
    /**
     * This owner's manager created a row in THIS run that is alive with a live
     * process in the owner's own post-create inventory. Nothing is claimed about
     * focus, activation, selection, display, or native conversation state.
     */
    data class Started(val hostRunId: String, val rowId: String) : OwnerCreateFacts

    /** The create was addressed and nothing usable came up. */
    data object Unconfirmed : OwnerCreateFacts

    /** Nothing was created, positively established before any create was invoked. */
    data object Refused : OwnerCreateFacts

    /**
     * Nothing was created because the owner positively established that the
     * requested destination workspace directory is absent on the destination
     * (#919). It is a narrower statement than [Refused]: the refusal was the
     * missing directory, and no path, name, or error text is carried. It is a
     * trusted fact only on a channel that negotiated
     * [RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY]; this side never presents
     * it on an unnegotiated channel.
     */
    data object WorkspaceMissing : OwnerCreateFacts

    /**
     * The requested Git clone did not finish, so nothing was launched (#857). Only
     * the fixed [reason] word is carried: no Git error, URL, path, or status. Git
     * clones directly into the exact destination, and the owner leaves any partial
     * files and created parents in place for inspection. It is a trusted fact only
     * as the answer to a clone request on a channel that negotiated
     * [RosterWire.CLONE_WORKSPACE_CAPABILITY]; anywhere else it fails the channel.
     */
    data class CloneFailed(val reason: CloneFailureReason) : OwnerCreateFacts

    /** Unobservable: neither a child nor its absence is established. */
    data object Unknown : OwnerCreateFacts
}

/** The fixed facts one owner rename established. None carries a name. */
enum class OwnerRenameFacts(val wireName: String) {
    /** The owner's verified rename authority confirmed the stored name for the named tuple. */
    RENAMED("renamed"),
    /** The row's live native conversation is no longer the tuple the request named. */
    STALE_SESSION("stale-session"),
    /** Nothing was renamed, positively established before any rename was addressed. */
    REFUSED("refused"),
    /** The native operation or this channel's rename slot is busy; nothing was queued. */
    BUSY("busy"),
    /** Unobservable: the name may or may not have changed. */
    UNKNOWN("unknown"),
    ;

    companion object {
        fun fromWireName(value: String): OwnerRenameFacts? = entries.firstOrNull { it.wireName == value }
    }
}

/**
 * The fixed facts one owner native HOST ROW NAME established. None carries a name,
 * a row id, or a backend, and the two success kinds are never collapsed: the owner's
 * own per-operation persistence truth decides between them.
 */
enum class OwnerNativeRenameFacts(val wireName: String) {
    /** The caption was applied and this owner's roster publication reported it durable. */
    RENAMED_DURABLE("renamed-durable"),
    /** The caption was applied but durability was not reported for THIS operation. */
    RENAMED_IN_MEMORY("renamed-in-memory"),
    /** Nothing was renamed, positively established before any caption was applied. */
    REFUSED("refused"),
    /** Unobservable: the caption may or may not have changed. Nothing is re-sent. */
    UNKNOWN("unknown"),
    ;

    companion object {
        fun fromWireName(value: String): OwnerNativeRenameFacts? = entries.firstOrNull { it.wireName == value }
    }
}

/** Fixed reasons a Saved window request was refused before any data was produced. */
enum class SavedWindowRefusalReason(val wireName: String) {
    ADMISSION("admission"),
    DUPLICATE("duplicate"),
    STALE("stale"),
    BUSY("busy"),
    RANGE("range"),
    UNREPRESENTABLE("unrepresentable"),
    ;

    companion object {
        fun fromWireName(value: String): SavedWindowRefusalReason? = entries.firstOrNull { it.wireName == value }
    }
}

/** Fixed reasons a Saved resume was refused before any native resume was invoked. */
enum class SavedResumeRefusalReason(val wireName: String) {
    ADMISSION("admission"),
    DUPLICATE("duplicate"),
    STALE("stale"),
    POLICY("policy"),
    BUSY("busy"),
    ;

    companion object {
        fun fromWireName(value: String): SavedResumeRefusalReason? = entries.firstOrNull { it.wireName == value }
    }
}

/** Fixed reasons a Saved delete was refused before anything was trashed or unlinked. */
enum class SavedDeleteRefusalReason(val wireName: String) {
    ADMISSION("admission"),
    DUPLICATE("duplicate"),
    STALE("stale"),
    POLICY("policy"),
    BUSY("busy"),
    ACTIVE("active"),
    ;

    companion object {
        fun fromWireName(value: String): SavedDeleteRefusalReason? = entries.firstOrNull { it.wireName == value }
    }
}

/** How the owner removed one saved item. */
enum class SavedDeleteMethod(val wireName: String) {
    TRASH("trash"),
    UNLINK("unlink"),
    ;

    companion object {
        fun fromWireName(value: String): SavedDeleteMethod? = entries.firstOrNull { it.wireName == value }
    }
}

/**
 * One non-data answer to a Saved list, search, or window request.
 *
 * `refused` carries an optional fixed reason: the owner may answer a refusal with
 * no reason at all, and that is a different (narrower) statement than naming one.
 */
sealed interface OwnerSavedWindowOutcome {
    data class Refused(val reason: SavedWindowRefusalReason? = null) : OwnerSavedWindowOutcome

    /** The owner has no usable catalog view for this request. */
    data object Unavailable : OwnerSavedWindowOutcome

    /** Unobservable: nothing is established and nothing is replayed. */
    data object Unknown : OwnerSavedWindowOutcome
}

/** Fixed Saved resume facts. */
sealed interface OwnerSavedResumeFacts {
    /** The owner's native resume path started one row in the named owner run. */
    data class Started(val hostRunId: String, val rowId: String) : OwnerSavedResumeFacts

    /** A positive pre-invocation refusal. */
    data class Refused(val reason: SavedResumeRefusalReason) : OwnerSavedResumeFacts

    /** A resume was addressed and nothing usable came up. */
    data object Unconfirmed : OwnerSavedResumeFacts

    /** Unobservable: nothing is established either way. */
    data object Unknown : OwnerSavedResumeFacts
}

/** Fixed Saved delete facts. */
sealed interface OwnerSavedDeleteFacts {
    /** Answers a prepare (or an unconfirmed request) and removes nothing. */
    data object ConfirmationRequired : OwnerSavedDeleteFacts

    /** The owner removed the entry by the named method. */
    data class Deleted(val method: SavedDeleteMethod) : OwnerSavedDeleteFacts

    /** A positive pre-removal decision. */
    data class Refused(val reason: SavedDeleteRefusalReason) : OwnerSavedDeleteFacts

    /** A removal was addressed and its outcome could not be confirmed. */
    data object Unconfirmed : OwnerSavedDeleteFacts

    /** Unobservable: neither removal nor retention is established. */
    data object Unknown : OwnerSavedDeleteFacts
}

/**
 * One Saved catalog entry: the opaque owner-minted operation handle plus exactly
 * the owner's native Saved display strings.
 *
 * [entryId] is the only entry handle a request may name. [sessionId], [file],
 * [caption], and [cwd] are the owner's own row values, preserved exactly: this
 * contract adds no clipping, hiding, or path rule of its own. They are never
 * request authority — a viewer never resolves, opens, or interprets them, and the
 * owner alone maps an entry id back to its own row and file under its own guards.
 */
data class OwnerSavedEntry(
    val entryId: String,
    val sessionId: String,
    val file: String,
    val caption: String,
    val cwd: String,
) {
    companion object {
        /** The closed entry key set, in canonical wire order. */
        val KEYS: List<String> = listOf("entryId", "sessionId", "file", "caption", "cwd")
    }
}
