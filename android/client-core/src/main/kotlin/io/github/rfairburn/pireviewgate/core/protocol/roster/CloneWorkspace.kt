package io.github.rfairburn.pireviewgate.core.protocol.roster

import io.github.rfairburn.pireviewgate.core.protocol.roster.internal.RosterJson
import io.github.rfairburn.pireviewgate.core.protocol.roster.internal.RosterText

/**
 * One request-specific "clone a Git repository into the exact destination" choice
 * (#857).
 *
 * It rides a `create_request` or `create_native_request` as the nested
 * `createWorkspace` value `{"clone":{"url":…,"branch":…}}`, and only to an owner that
 * acknowledged [RosterWire.CLONE_WORKSPACE_CAPABILITY]. The destination is the
 * request's own `workspace`: the owner creates missing parents and clones into that
 * new or empty exact folder. [branch] is optional; `null` means the owner passes no
 * `--branch` and Git chooses its default. A branch or tag name passes as Git's
 * `--branch` value.
 *
 * Both values are sent exactly as the operator typed them: nothing trims,
 * normalizes, resolves, or rewrites them, and a value outside its rule is refused
 * rather than repaired. This side never runs Git and never touches a filesystem.
 *
 * [toString] never prints [url] or [branch], so the request cannot leak into a log
 * or diagnostic by accident.
 */
data class CloneWorkspaceRequest(val url: String, val branch: String? = null) {
    /** True when both values satisfy their wire rule and can be sent verbatim. */
    val isValid: Boolean
        get() = CloneWorkspaceText.isUrl(url) && (branch == null || CloneWorkspaceText.isBranch(branch))

    override fun toString(): String = "CloneWorkspaceRequest(url=<redacted>, branch=${if (branch == null) "default" else "<redacted>"})"
}

/**
 * The fixed reason an owner gives for a failed clone (#857). Only these words are
 * expressible: no raw Git error, URL, path, or exit status can ride along.
 */
enum class CloneFailureReason(val wireName: String) {
    /** The destination is not a new or empty, accessible folder. */
    DESTINATION("destination"),
    /** Git failed (repository, branch or tag, or the host's Git access). */
    GIT("git"),
    /** The owner's bounded clone budget ran out. */
    TIMEOUT("timeout"),
    /** Git could not prepare a usable checkout. */
    CHECKOUT("checkout"),
    /** The owner cancelled the clone (for example while shutting down). */
    CANCELLED("cancelled"),
    ;

    companion object {
        fun fromWireName(value: String): CloneFailureReason? = entries.firstOrNull { it.wireName == value }
    }
}

/**
 * The clone text rules, shared by the wire codec, the endpoint admission, and the
 * New form (#857).
 *
 * They restate the owner's own validator (`src/session-host/workspace-creation.ts`)
 * exactly, because any value this side admits but the owner refuses would make an
 * owner treat a well-formed frame as a protocol violation and tear the channel down.
 * Two deliberate additions, which the owner adopts as well: a bare `@` branch, and a
 * zero-width space (U+200B) or word joiner (U+2060) in either value, are refused.
 *
 * URL: at most 2048 UTF-8 bytes, no whitespace, controls, or lone surrogates, no
 * backslash, `?`, or `#`, and no `%00`, `%0a`, or `%0d` (any case). Then exactly one of:
 * - `https://HOST[:PORT]/PATH` or `ssh://[USER@]HOST[:PORT]/PATH`: lower-case scheme
 *   only, a non-empty path is mandatory, and HTTPS carries no user (so no inline
 *   secret);
 * - `USER@HOST:PATH` (SCP-like SSH), where PATH is non-empty and does not begin with
 *   `:`.
 * USER and a named HOST are `[A-Za-z0-9_][A-Za-z0-9._-]*`, a literal HOST is
 * `[` hex digits and colons `]`, and PORT is 1–65535 in at most five digits.
 *
 * Branch or tag: at most 255 UTF-8 bytes with the same character rule, no leading
 * `-`, no trailing `.`, no `..` or `@{`, none of `~^:?*[\`, and every `/`-separated
 * part non-empty, not starting with `.`, and not ending with `.lock`.
 *
 * Nothing is trimmed, normalised, or decoded: the value is judged exactly as it
 * would be passed to Git.
 */
object CloneWorkspaceText {
    /** URL ceiling in UTF-8 bytes. */
    const val MAX_URL_BYTES: Int = 2048

    /** Branch or tag ceiling in UTF-8 bytes. */
    const val MAX_BRANCH_BYTES: Int = 255

    private const val NAME = "[A-Za-z0-9_][A-Za-z0-9._-]*"
    private const val HOST = "(?:$NAME|\\[[a-fA-F0-9:]+\\])"
    private val SCHEME_RE = Regex("(https|ssh)://([^/]+)/(.+)")
    private val SSH_USER_PREFIX_RE = Regex("^$NAME@")
    private val HOST_PORT_RE = Regex("$HOST(?::([0-9]{1,5}))?")
    private val SCP_RE = Regex("$NAME@$HOST:[^:].*")
    private val ENCODED_BREAK_RE = Regex("%(?:00|0a|0d)", RegexOption.IGNORE_CASE)

    fun isUrl(value: String): Boolean {
        if (!isField(value, MAX_URL_BYTES)) return false
        if (value.any { it == '\\' || it == '?' || it == '#' }) return false
        if (ENCODED_BREAK_RE.containsMatchIn(value)) return false
        val scheme = SCHEME_RE.matchEntire(value)
        if (scheme != null) {
            val authority = scheme.groupValues[2]
            val hostPort = if (scheme.groupValues[1] == "ssh") SSH_USER_PREFIX_RE.replaceFirst(authority, "") else authority
            val match = HOST_PORT_RE.matchEntire(hostPort) ?: return false
            val port = match.groupValues[1]
            return port.isEmpty() || port.toInt() in 1..65_535
        }
        // An explicit SSH login is required for the SCP-like form, which excludes
        // drive paths and transport helpers such as `helper::address`.
        return SCP_RE.matches(value)
    }

    fun isBranch(value: String): Boolean {
        if (!isField(value, MAX_BRANCH_BYTES)) return false
        if (value.startsWith("-") || value.endsWith(".")) return false
        if (value == "@" || value.contains("..") || value.contains("@{")) return false
        if (value.any { it in "~^:?*[\\" }) return false
        return value.split('/').all { part -> part.isNotEmpty() && !part.startsWith(".") && !part.endsWith(".lock") }
    }

    /**
     * The owner's shared field rule: non-empty, within [maxBytes] UTF-8 bytes, and
     * free of ECMAScript `\s` whitespace, C0/DEL/C1 controls, and lone surrogates,
     * plus the zero-width space and word joiner.
     */
    private fun isField(value: String, maxBytes: Int): Boolean =
        value.isNotEmpty() &&
            RosterText.isWellFormedUnicode(value) &&
            RosterJson.utf8Length(value) <= maxBytes &&
            value.none { isRefusedUnit(it.code) }

    private fun isRefusedUnit(code: Int): Boolean =
        code <= 0x1F || code in 0x7F..0x9F || RosterText.isJsTrimWhiteSpace(code) || code == 0x200B || code == 0x2060
}
