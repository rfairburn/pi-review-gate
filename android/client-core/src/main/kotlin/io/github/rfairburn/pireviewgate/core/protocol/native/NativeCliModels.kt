package io.github.rfairburn.pireviewgate.core.protocol.native

/**
 * The canonical backend identity and owner-advertised native launch-target model.
 *
 * This is the ONE shared native identity this client uses. The roster lane decodes
 * the owner's typed row backend and advertised target catalog with it, native
 * create and exact Codex rename requests address rows with it, and the CONTENT
 * hosted provider input and text copy carry the same [NativeCliBackend] rather than
 * declaring a second backend vocabulary.
 *
 * Nothing here discovers a provider, resolves a target, launches a process, reads
 * an environment, or carries a command, argument, credential, path, or private
 * configuration. A target descriptor is exactly the closed `id`/`backend`/`label`
 * triple the owner advertised, and every rule below is the host contract restated:
 * it never trims, normalizes, infers, or falls back.
 */

/** Every backend one hosted row may belong to; an absent row backend means [PI]. */
enum class SessionBackend(val wireName: String) {
    PI("pi"),
    CLAUDE("claude"),
    CODEX("codex"),
    ;

    /** Stable provider display label; never a conversation name or an observation. */
    val displayLabel: String
        get() = when (this) {
            PI -> "Pi"
            CLAUDE -> "Claude"
            CODEX -> "Codex"
        }

    /** The native CLI identity of this backend, or `null` for Pi. */
    fun nativeCliOrNull(): NativeCliBackend? = when (this) {
        PI -> null
        CLAUDE -> NativeCliBackend.CLAUDE
        CODEX -> NativeCliBackend.CODEX
    }

    companion object {
        fun fromWireName(value: String): SessionBackend? = entries.firstOrNull { it.wireName == value }
    }
}

/**
 * The closed native CLI backend identity: Claude or Codex and nothing else.
 *
 * This type is the CONTENT hosted provider identity as well as the roster and
 * create identity. Codex rename is additionally fenced to its owner-minted
 * selection. It is never inferred from a label, a row status, a native
 * conversation, an executable name, or the absence of Pi telemetry.
 */
enum class NativeCliBackend(val wireName: String) {
    CLAUDE("claude"),
    CODEX("codex"),
    ;

    /** Stable provider display label; the same words the desktop card uses. */
    val displayLabel: String
        get() = when (this) {
            CLAUDE -> "Claude"
            CODEX -> "Codex"
        }

    /** The broader row backend this native identity names. */
    val sessionBackend: SessionBackend
        get() = when (this) {
            CLAUDE -> SessionBackend.CLAUDE
            CODEX -> SessionBackend.CODEX
        }

    /**
     * The owner's reserved default launch-target id for this backend: the host's
     * `NATIVE_CLI_DEFAULT_TARGET_IDS` restated, and the only id a NEW native session
     * may name (see [isNativeCliNewSessionTarget]).
     */
    val defaultTargetId: String
        get() = when (this) {
            CLAUDE -> "claude"
            CODEX -> "codex"
        }

    companion object {
        fun fromWireName(value: String): NativeCliBackend? = entries.firstOrNull { it.wireName == value }
    }
}

/** One owner-advertised native interactive launch target. Closed: no extra field. */
data class NativeCliTarget(
    /** Exact owner-advertised target id, matched with [backend] and never alone. */
    val id: String,
    val backend: NativeCliBackend,
    /** The owner's own operator-facing label for this target. */
    val label: String,
)

/**
 * True only for the one target a NEW native session may launch for [backend]: that
 * backend's reserved default id (#493), the host's `isNativeCliNewSessionTarget`
 * restated. A named external worker profile an older owner may still advertise is
 * never a NEW choice. This governs NEW-session selection only: the wire decoders
 * keep accepting every well-formed advertised id, and nothing here touches an
 * existing row's identity.
 */
fun isNativeCliNewSessionTarget(backend: NativeCliBackend, targetId: String): Boolean =
    targetId == backend.defaultTargetId

/** True only when this advertised descriptor is a NEW-session choice. */
val NativeCliTarget.isNewSessionTarget: Boolean
    get() = isNativeCliNewSessionTarget(backend, id)

/** Upper bound for one target id, shared by every surface that accepts one. */
const val MAX_NATIVE_CLI_TARGET_CHARS: Int = 128

/** Upper bound for one advertised target label, in Unicode code points. */
const val MAX_NATIVE_TARGET_LABEL_CHARS: Int = 128

/** Derived, not tunable: one legal code point occupies at most four UTF-8 bytes. */
const val MAX_NATIVE_TARGET_LABEL_BYTES: Int = MAX_NATIVE_TARGET_LABEL_CHARS * 4

/** The owner's shared native row display-name/caption bound, in UTF-16 units. */
const val MAX_NATIVE_DISPLAY_NAME_CHARS: Int = 80

/** A canonical owner-minted UUIDv4 selection for one exact Codex proof/visit. */
const val NATIVE_NAME_SELECTION_LENGTH: Int = 36

private val NATIVE_NAME_SELECTION_RE = Regex(
    "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
)

/**
 * True only for the owner's canonical lowercase UUIDv4 opaque selection.
 * This is proof/visit state, never a provider thread id, path, or previous name.
 */
fun isNativeNameSelection(value: String): Boolean =
    value.length == NATIVE_NAME_SELECTION_LENGTH && NATIVE_NAME_SELECTION_RE.matches(value)

private val TARGET_ID_UNSAFE_RE = Regex("[\\u0000-\\u001F\\u007F-\\u009F]")
private val UNSAFE_DISPLAY_RE = Regex("[\\u0000-\\u001F\\u007F-\\u009F\\u2028\\u2029]")

/** The host's one target-id rule: non-empty, bounded, control-free single-line text. */
fun isNativeCliTargetId(value: String): Boolean =
    value.length in 1..MAX_NATIVE_CLI_TARGET_CHARS && !TARGET_ID_UNSAFE_RE.containsMatchIn(value)

/**
 * The owner's advertised target-label rule: bounded, non-empty display text with no
 * control, line-separator, or unrepresentable surrogate.
 */
fun isNativeTargetLabel(value: String): Boolean {
    if (value.isEmpty()) return false
    if (UNSAFE_DISPLAY_RE.containsMatchIn(value)) return false
    if (!isWellFormedUnicode(value)) return false
    if (codePointCount(value) > MAX_NATIVE_TARGET_LABEL_CHARS) return false
    return value.toByteArray(Charsets.UTF_8).size <= MAX_NATIVE_TARGET_LABEL_BYTES
}

/**
 * The bounded single-line display/request name rule shared by the current wire
 * contract. The Codex request forwards the accepted value verbatim to its exact
 * provider; it does not create a host-row caption or a Pi conversation identity.
 */
fun isNativeDisplayName(value: String): Boolean =
    value.isNotEmpty() &&
        !isJsBlank(value) &&
        !hasTrimmedEdge(value) &&
        value.length <= MAX_NATIVE_DISPLAY_NAME_CHARS &&
        !UNSAFE_DISPLAY_RE.containsMatchIn(value)

/** The current Codex rename request's verbatim, bounded provider-name rule. */
fun isCodexRenameName(value: String): Boolean = isNativeDisplayName(value)

/**
 * The canonical native card caption: the owner label under the host's JS-trim
 * whitespace rule, falling back to the stable provider label when the trimmed
 * caption is empty. It mirrors the desktop card exactly and never invents text.
 */
fun nativeDisplayCaption(label: String, providerFallback: String): String =
    jsTrim(label).ifEmpty { providerFallback }

private fun jsTrim(value: String): String {
    var start = 0
    var end = value.length
    while (start < end && isJsTrimWhiteSpace(value[start].code)) start += 1
    while (end > start && isJsTrimWhiteSpace(value[end - 1].code)) end -= 1
    return value.substring(start, end)
}

private fun isWellFormedUnicode(value: String): Boolean {
    var index = 0
    while (index < value.length) {
        val unit = value[index].code
        if (unit in 0xD800..0xDBFF) {
            val next = if (index + 1 < value.length) value[index + 1].code else -1
            if (next !in 0xDC00..0xDFFF) return false
            index += 2
        } else if (unit in 0xDC00..0xDFFF) {
            return false
        } else {
            index += 1
        }
    }
    return true
}

private fun codePointCount(value: String): Int {
    var count = 0
    var index = 0
    while (index < value.length) {
        val unit = value[index].code
        index += if (unit in 0xD800..0xDBFF && index + 1 < value.length &&
            value[index + 1].code in 0xDC00..0xDFFF
        ) {
            2
        } else {
            1
        }
        count += 1
    }
    return count
}

private fun isJsBlank(value: String): Boolean {
    for (unit in value) if (!isJsTrimWhiteSpace(unit.code)) return false
    return true
}

private fun hasTrimmedEdge(value: String): Boolean =
    isJsTrimWhiteSpace(value[0].code) || isJsTrimWhiteSpace(value[value.length - 1].code)

private fun isJsTrimWhiteSpace(code: Int): Boolean = when (code) {
    0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0xFEFF, 0x2028, 0x2029 -> true
    0x1680, 0x202F, 0x205F, 0x3000 -> true
    in 0x2000..0x200A -> true
    else -> false
}
