package io.github.rfairburn.pireviewgate.core.client.ui

import io.github.rfairburn.pireviewgate.core.protocol.native.SessionBackend
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterLifecycle
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * Startup (#841) and background-only work (#1180) read the same on every harness, through
 * every transition a card goes through.
 */
class SessionCardHarnessTransitionTest {

    /** One card as the operator reads it: title, starting harness, agent, and input. */
    private data class Card(
        val title: String,
        val starting: SessionBackend?,
        val agent: SessionStatusRole?,
        val input: SessionStatusRole?,
    )

    private fun card(row: SessionUiState): Card {
        val roles = sessionCardStatusRoles(row)
        return Card(row.displayTitle, row.startingHarness, roles.agent, roles.input)
    }

    /** The text each owner sends as the label of a row that has no title yet. */
    private fun untitledLabel(harness: SessionBackend): String =
        if (harness == SessionBackend.PI) "(session starting)" else harness.displayLabel

    private fun starting(harness: SessionBackend) = ClientUiFixtures.row(
        "a", label = untitledLabel(harness), lifecycle = RosterLifecycle.STARTING,
        activity = emptyList(), backend = harness,
    )

    /** The same row titled by its owner: a Pi conversation name, or a native CLI caption. */
    private fun titled(row: SessionUiState, title: String): SessionUiState = row.copy(
        metadata = if (row.harness == SessionBackend.PI) {
            row.metadata.copy(label = title, nativeSession = ClientUiFixtures.nativeSession(name = title))
        } else {
            row.metadata.copy(label = title)
        },
    )

    private fun alive(
        harness: SessionBackend,
        busy: Boolean? = false,
        pendingInput: Boolean? = false,
        inputSurface: Boolean = false,
        tasks: Long? = 0L,
        shells: Long? = 0L,
    ) = ClientUiFixtures.row(
        "a", busy = busy, pendingInput = pendingInput, inputSurface = inputSurface,
        activeTasks = tasks, activeShells = shells, activity = listOf("Ready"), backend = harness,
    )

    // -- startup ---------------------------------------------------------------------

    @Test
    fun `a starting card is titled and named by its harness and invents nothing`() {
        for (harness in SessionBackend.entries) {
            val row = starting(harness)
            assertEquals(
                Card(harness.displayLabel, harness, agent = null, input = SessionStatusRole.UNKNOWN),
                card(row),
            )
            assertEquals(SessionStatusRole.STARTING, sessionCardStatusRoles(row).lifecycle)
            assertEquals(SessionCardBackground(null, null), sessionCardBackground(row.metadata))
            assertNull(sessionCardActivityLine(row.metadata))
        }
    }

    @Test
    fun `a starting card shows the input counts and activity its owner does report`() {
        for (harness in SessionBackend.entries) {
            val row = starting(harness).let {
                it.copy(
                    metadata = it.metadata.copy(
                        pendingInput = true, activeTasks = 2L, activeShells = 0L, activity = listOf("Working"),
                    ),
                )
            }
            assertEquals(SessionStatusRole.INPUT_PENDING, card(row).input)
            assertEquals(harness, card(row).starting)
            assertEquals(SessionCardBackground(2L, 0L), sessionCardBackground(row.metadata))
            assertEquals("Working", sessionCardActivityLine(row.metadata))
        }
    }

    @Test
    fun `the actual title replaces the harness name whenever it arrives`() {
        for (harness in SessionBackend.entries) {
            val during = titled(starting(harness), "Callback continuity")
            assertEquals("Callback continuity", during.displayTitle)
            assertEquals(harness, during.startingHarness, "a title does not end startup")

            val after = during.copy(metadata = during.metadata.copy(lifecycle = RosterLifecycle.ALIVE))
            assertEquals("Callback continuity", after.displayTitle)
        }
    }

    @Test
    fun `the normal status replaces starting and an untitled card keeps its harness name`() {
        for (harness in SessionBackend.entries) {
            val started = starting(harness).let {
                it.copy(
                    metadata = it.metadata.copy(
                        lifecycle = RosterLifecycle.ALIVE, busy = false, pendingInput = false,
                        activeTasks = 0L, activeShells = 0L,
                        nativeSession = ClientUiFixtures.nativeSession(name = "(no messages)")
                            .takeIf { harness == SessionBackend.PI },
                    ),
                )
            }
            assertEquals(
                Card(harness.displayLabel, starting = null, SessionStatusRole.IDLE, SessionStatusRole.IDLE),
                card(started),
            )
            assertNull(sessionCardStatusRoles(started).lifecycle)
            if (harness == SessionBackend.PI) {
                assertEquals("(no messages)", started.terminalTitle)
                assertEquals("Pi", titled(started, "(no messages)").displayTitle)
                assertEquals("(session starting)", titled(started, "(session starting)").displayTitle)
            }
            assertEquals("First question", titled(started, "First question").displayTitle)
        }
    }

    @Test
    fun `an unknown harness is never guessed into a name`() {
        val row = ClientUiFixtures.row(
            "a", label = "(session starting)", lifecycle = RosterLifecycle.STARTING, backendReported = false,
        )
        assertEquals("(session starting)", row.displayTitle)
        assertNull(row.startingHarness)
        assertEquals(SessionStatusRole.STARTING, sessionCardStatusRoles(row).lifecycle)
    }

    @Test
    fun `failure titles and statuses are unchanged`() {
        fun failed(harness: SessionBackend, label: String) =
            ClientUiFixtures.row("a", label = label, lifecycle = RosterLifecycle.ERROR, backend = harness)
        assertEquals("Claude (unavailable)", failed(SessionBackend.CLAUDE, "Claude").displayTitle)
        assertEquals("Codex (unavailable)", failed(SessionBackend.CODEX, "Codex").displayTitle)
        assertEquals("Pi", failed(SessionBackend.PI, "(session starting)").displayTitle)
        assertEquals("(unavailable conversation)", failed(SessionBackend.PI, "(unavailable conversation)").displayTitle)
        val diagnostic = "(session name unavailable)"
        for (lifecycle in RosterLifecycle.entries) {
            val row = ClientUiFixtures.row("a", label = diagnostic, lifecycle = lifecycle)
            val finished = lifecycle == RosterLifecycle.ERROR || lifecycle == RosterLifecycle.EXITED
            assertEquals(if (finished) diagnostic else "Pi", row.displayTitle)
            assertEquals(diagnostic, row.terminalTitle)
        }
        for (harness in SessionBackend.entries) {
            val row = failed(harness, "Failed")
            assertNull(row.startingHarness)
            assertEquals(
                SessionCardStatusRoles(SessionStatusRole.ERROR, null, null),
                sessionCardStatusRoles(row),
            )
        }
    }

    // -- background-only work --------------------------------------------------------

    @Test
    fun `an active foreground is running with or without background work`() {
        for (harness in SessionBackend.entries) {
            for ((tasks, shells) in COUNTS) {
                assertEquals(
                    AgentActivity.RUNNING,
                    alive(harness, busy = true, tasks = tasks, shells = shells).agentActivity,
                    "$harness $tasks/$shells",
                )
            }
        }
    }

    @Test
    fun `background work lasts until both counts are zero and moves nothing else`() {
        val steps = listOf(
            (0L to 0L) to AgentActivity.IDLE,
            (2L to 1L) to AgentActivity.BACKGROUND_WORK,
            (0L to 1L) to AgentActivity.BACKGROUND_WORK,
            (1L to 0L) to AgentActivity.BACKGROUND_WORK,
            (0L to 0L) to AgentActivity.IDLE,
        )
        for (harness in SessionBackend.entries) {
            for ((counts, expected) in steps) {
                val (tasks, shells) = counts
                val row = alive(harness, tasks = tasks, shells = shells)
                assertEquals(expected, row.agentActivity, "$harness $counts")
                assertEquals(InputObservation.NONE, row.inputObservation)
                assertEquals("Ready", sessionCardActivityLine(row.metadata))
                assertEquals(SessionCardBackground(tasks, shells), sessionCardBackground(row.metadata))
            }
        }
    }

    @Test
    fun `one positive count is enough while the other is unknown`() {
        for (harness in SessionBackend.entries) {
            assertEquals(AgentActivity.BACKGROUND_WORK, alive(harness, tasks = 1L, shells = null).agentActivity)
            assertEquals(AgentActivity.BACKGROUND_WORK, alive(harness, tasks = null, shells = 1L).agentActivity)
            // Losing a count is not a zero, so it settles neither background work nor idle.
            assertEquals(AgentActivity.UNKNOWN, alive(harness, tasks = 0L, shells = null).agentActivity)
        }
    }

    @Test
    fun `only a foreground positively at rest is background work`() {
        for (harness in SessionBackend.entries) {
            val pending = alive(harness, pendingInput = true, tasks = 1L)
            assertEquals(AgentActivity.RUNNING, pending.agentActivity)
            assertEquals(InputObservation.PENDING, pending.inputObservation)
            val surface = alive(harness, inputSurface = true, tasks = 1L)
            assertEquals(AgentActivity.RUNNING, surface.agentActivity)
            assertEquals(InputObservation.PENDING, surface.inputObservation)
            assertEquals(AgentActivity.RUNNING, alive(harness, busy = null, tasks = 1L).agentActivity)
            assertEquals(AgentActivity.RUNNING, alive(harness, pendingInput = null, tasks = 1L).agentActivity)
        }
    }

    private companion object {
        val COUNTS: List<Pair<Long?, Long?>> = listOf(0L to 0L, 2L to 0L, 0L to 1L, 2L to 1L, null to null)
    }
}
