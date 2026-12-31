package io.github.rfairburn.pireviewgate.core.client.roster

/**
 * Endpoint-lifetime bookkeeping for roster deadline registrations.
 *
 * The registry owns only the ordered token table and the arm high-water mark. The
 * endpoint still decides when a deadline is due, which policy applies, and which
 * events and effects to emit. Reserving an arm separately lets the endpoint cancel
 * superseded registrations before asking its clock for the replacement due time.
 */
internal class RosterDeadlineRegistry {
    /** Live registrations in registration order, keyed by the full token. */
    private val deadlines = LinkedHashMap<RosterDeadlineToken, Long>()

    /** Never reset when a registration is cancelled, completes, or is superseded. */
    private var nextDeadlineArm = 0L

    /** Reserve the next endpoint-lifetime arm without registering it. */
    fun reserveArm(): Long {
        nextDeadlineArm += 1L
        return nextDeadlineArm
    }

    /** Register an already reserved token at its endpoint-computed due time. */
    fun register(token: RosterDeadlineToken, dueAtMs: Long) {
        deadlines[token] = dueAtMs
    }

    /** Consume one exact token, returning false for a stale or repeated callback. */
    fun consume(token: RosterDeadlineToken): Boolean = deadlines.remove(token) != null

    /** Return live tokens in registration order. */
    fun pending(): List<RosterDeadlineToken> = deadlines.keys.toList()

    /**
     * Remove every token matching [predicate], returning them in registration order.
     * The caller turns the returned tokens into cancellation effects.
     */
    fun removeWhere(predicate: (RosterDeadlineToken) -> Boolean): List<RosterDeadlineToken> {
        val removed = deadlines.keys.filter(predicate)
        for (token in removed) deadlines.remove(token)
        return removed
    }
}
