package io.github.rfairburn.pireviewgate.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.rfairburn.pireviewgate.core.client.ui.ClientUiState
import io.github.rfairburn.pireviewgate.core.client.ui.HostCapabilities
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.HostUiState
import io.github.rfairburn.pireviewgate.core.client.ui.RosterFreshness
import io.github.rfairburn.pireviewgate.core.client.ui.RosterSnapshot
import io.github.rfairburn.pireviewgate.core.client.ui.SessionStatusRole
import io.github.rfairburn.pireviewgate.core.client.ui.SessionStatusStyle
import io.github.rfairburn.pireviewgate.core.client.ui.SessionStatusTheme
import io.github.rfairburn.pireviewgate.core.client.ui.SessionUiState
import io.github.rfairburn.pireviewgate.core.client.ui.style
import io.github.rfairburn.pireviewgate.core.hosts.ConfiguredHost
import io.github.rfairburn.pireviewgate.core.hosts.Endpoint
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.hosts.HostLabel
import io.github.rfairburn.pireviewgate.core.protocol.native.SessionBackend
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteCallbackDelivery
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteCallbackDeliveryState
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterLifecycle
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterMetadataRow
import io.github.rfairburn.pireviewgate.ui.client.SessionsScreen
import io.github.rfairburn.pireviewgate.ui.client.UiCommitScope
import io.github.rfairburn.pireviewgate.ui.client.sessionStatusChipText
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Desktop status color parity on actual native session cards, plus the delivered
 * activity line and activity-intent count chips.
 *
 * Only the observed value carries the status color and weight; the "Agent"/"Input"
 * labels stay neutral, the words stay readable, and exited/error cards show no input
 * status. A known harness's name replaces "Agent" in its own color and normal weight
 * without ever widening the chip or growing the card. Each count value carries the desktop card's band of its own number — 0
 * muted, 1-2 success, 3-6 warning, 7 or more the red highest-intensity band, which is
 * never an error status — while the count chips' surface, label, wording, and
 * non-interactivity stay neutral. A degraded callback-delivery row (#822) adds one
 * neutral-labeled "callbacks down" line painted like the red count band, and only
 * while the owner reports it; its expanded details add the exact, uncapped count.
 * Invented component inputs only; fixtures are local to this file.
 */
@RunWith(AndroidJUnit4::class)
class SessionCardStatusComponentTest {
    @get:Rule val compose = createAndroidComposeRule<UiVerificationActivity>()

    private val host: HostId = HostId.parse("status-a")
    private val run = "55555555-5555-4555-8555-555555555555"

    private fun row(
        id: String,
        lifecycle: RosterLifecycle = RosterLifecycle.ALIVE,
        busy: Boolean? = null,
        pendingInput: Boolean? = null,
        activeTasks: Long? = null,
        activeShells: Long? = null,
        backgroundTasks: Long? = null,
        backgroundShells: Long? = null,
        exitCode: Double? = null,
        activity: List<String> = emptyList(),
        callbackDelivery: RemoteCallbackDelivery? = null,
        backend: SessionBackend? = null,
        backendReported: Boolean = true,
        stale: Boolean = false,
    ) = SessionUiState(
        hostId = host, hostLabel = "Status owner", hostRunId = run, stale = stale, rosterRevision = 1,
        backendReported = backendReported,
        metadata = RemoteSessionMetadata(
            id = id, label = "Status $id", workspace = "/synthetic/status/$id",
            lifecycle = lifecycle, hasLiveProcess = lifecycle == RosterLifecycle.ALIVE, inputSurface = false,
            rosterSlotId = "slot-$id", busy = busy, pendingInput = pendingInput,
            activeTasks = activeTasks, activeShells = activeShells,
            backgroundTasks = backgroundTasks, backgroundShells = backgroundShells,
            exitCode = exitCode, activity = activity, callbackDelivery = callbackDelivery, backend = backend,
        ),
    )

    /**
     * One row as the wire decoder delivers it, handed to the card unchanged exactly as
     * the client projection passes delivered metadata through.
     */
    private fun deliveredRow(
        id: String,
        activity: String = "[\"Ready\"]",
        activeTasks: String = "null",
        activeShells: String = "null",
        backgroundTasks: String = "null",
        backgroundShells: String = "null",
    ): SessionUiState {
        val metadata = requireNotNull(
            RosterMetadataRow.parse(
                Json.parseToJsonElement(
                    """{"id":"$id","rosterSlotId":"slot-$id","label":"Status $id",""" +
                        """"workspace":"/synthetic/status/$id","lifecycle":"alive","hasLiveProcess":true,""" +
                        """"busy":false,"pendingInput":false,"inputSurface":false,"activity":$activity,""" +
                        """"nativeSession":null,"backgroundTasks":$backgroundTasks,""" +
                        """"backgroundShells":$backgroundShells,"activeTasks":$activeTasks,""" +
                        """"activeShells":$activeShells}""",
                ),
            ),
        )
        return SessionUiState(
            hostId = host, hostLabel = "Status owner", hostRunId = run, stale = false, rosterRevision = 1,
            metadata = metadata,
        )
    }

    private val rows = listOf(
        row("running", busy = true, pendingInput = true),
        row("unknown", backgroundTasks = 13, backgroundShells = 14),
        row("starting", lifecycle = RosterLifecycle.STARTING),
        row("exited", lifecycle = RosterLifecycle.EXITED, pendingInput = true, exitCode = 0.0),
        row("error", lifecycle = RosterLifecycle.ERROR, pendingInput = false, exitCode = 2.0),
        row(
            "background-positive",
            activeTasks = 2, activeShells = 1, backgroundTasks = 20, backgroundShells = 10,
        ),
        row(
            "background-zero",
            activeTasks = 0, activeShells = 0, backgroundTasks = 8, backgroundShells = 9,
        ),
        row("task-unknown", activeShells = 1, backgroundTasks = 11, backgroundShells = 12),
        row("shell-unknown", activeTasks = 2, backgroundTasks = 15, backgroundShells = 16),
    )

    private var dark by mutableStateOf(true)

    /** The rows the one composition draws; a test may replace them after [show]. */
    private var shown by mutableStateOf<List<SessionUiState>>(emptyList())

    /** Width and extra font scale of the one composition; the defaults change nothing. */
    private var width by mutableStateOf(Dp.Unspecified)
    private var fontScale by mutableStateOf(1f)

    private fun show(cards: List<SessionUiState> = rows) {
        shown = cards
        compose.setContent {
            val state = ClientUiState(hostStates = listOf(HostUiState(
                host = ConfiguredHost(host, HostLabel.parse("Status owner"), Endpoint("status-a.invalid", 8443)),
                connection = HostConnectionState.CONNECTED,
                roster = RosterSnapshot(RosterFreshness.CURRENT, run, 1, shown),
                capabilities = HostCapabilities.UNKNOWN,
            )))
            val base = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(base.density, base.fontScale * fontScale)) {
                MaterialTheme(colorScheme = if (dark) darkColorScheme() else lightColorScheme()) {
                    UiCommitScope {
                        Box(Modifier.width(width)) {
                            SessionsScreen(state = state, onIntent = {}, listState = rememberLazyListState())
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun rgb(value: Int) = Color(0xFF000000.toInt() or value)

    private fun card(title: String) =
        hasAnyDescendant(hasText(title)) and SemanticsMatcher.keyIsDefined(SemanticsActions.CustomActions)

    private fun reveal(title: String) {
        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText(title))
        compose.waitForIdle()
    }

    /** The drawn chip text, with its spans (the first drawn chip when several cards share it). */
    private fun chip(text: String): AnnotatedString =
        compose.onAllNodesWithText(text).fetchSemanticsNodes().first()
            .config[SemanticsProperties.Text].single { it.text == text }

    /** Exactly one painted span, covering exactly [value] at the end; everything before is neutral. */
    private fun assertPaintedValue(text: String, value: String, color: Int, bold: Boolean) {
        val chip = chip(text)
        assertEquals(text, chip.text)
        val span = chip.spanStyles.single()
        assertEquals(text.length - value.length, span.start)
        assertEquals(text.length, span.end)
        assertEquals(value, chip.text.substring(span.start, span.end))
        assertEquals(rgb(color), span.item.color)
        assertEquals(if (bold) FontWeight.Bold else FontWeight.Normal, span.item.fontWeight)
    }

    /**
     * Exactly two painted spans on the one agent chip text of [title]: [name] first in
     * normal weight, then [value]; everything between them is neutral.
     */
    private fun assertHarnessChip(
        title: String,
        text: String,
        name: String,
        nameColor: Int,
        value: String,
        valueColor: Int,
        valueBold: Boolean,
    ) {
        val chip = compose.onNode(hasText(text) and hasAnyAncestor(card(title))).fetchSemanticsNode()
            .config[SemanticsProperties.Text].single()
        assertEquals(text, chip.text)
        assertEquals(
            listOf(0 to name.length, text.length - value.length to text.length),
            chip.spanStyles.map { it.start to it.end },
        )
        assertEquals(listOf(name, value), chip.spanStyles.map { chip.text.substring(it.start, it.end) })
        assertEquals(listOf(rgb(nameColor), rgb(valueColor)), chip.spanStyles.map { it.item.color })
        assertEquals(
            listOf(FontWeight.Normal, if (valueBold) FontWeight.Bold else FontWeight.Normal),
            chip.spanStyles.map { it.item.fontWeight },
        )
    }

    @Test fun everyHarnessIsNamedInItsOwnColorInBothThemes() {
        fun busyRow(id: String, backend: SessionBackend?) = row(id, busy = true, backend = backend)
        val cards = listOf(
            busyRow("pi-absent", null), row("pi-unknown"),
            busyRow("pi-reported", SessionBackend.PI),
            busyRow("codex", SessionBackend.CODEX), row("codex-unknown", backend = SessionBackend.CODEX),
            busyRow("claude", SessionBackend.CLAUDE), row("claude-unknown", backend = SessionBackend.CLAUDE),
            row("claude-exited", lifecycle = RosterLifecycle.EXITED, backend = SessionBackend.CLAUDE),
        )
        show(cards)
        for (variant in listOf(true, false)) {
            compose.runOnIdle { dark = variant }
            compose.waitForIdle()
            val pi = if (variant) 0xA798D7 else 0x7459B4
            val codex = if (variant) 0x5DB3BA else 0x287A81
            val claude = if (variant) 0xDE8D5A else 0xA45417
            val running = if (variant) 0x68B78D else 0x337E58
            val unknown = if (variant) 0x7E888E else 0x879095
            for ((id, name, color) in listOf(
                Triple("pi-absent", "Pi", pi),
                Triple("pi-reported", "Pi", pi),
                Triple("codex", "Codex", codex),
                Triple("claude", "Claude", claude),
            )) {
                reveal("Status $id")
                assertHarnessChip("Status $id", "$name running", name, color, "running", running, valueBold = true)
            }
            for ((id, name, color) in listOf(
                Triple("pi-unknown", "Pi", pi),
                Triple("codex-unknown", "Codex", codex),
                Triple("claude-unknown", "Claude", claude),
            )) {
                reveal("Status $id")
                assertHarnessChip("Status $id", "$name state unknown", name, color, "unknown", unknown, valueBold = false)
            }
            // A non-alive row still has no agent to name.
            reveal("Status claude-exited")
            val noAgent = compose.onNode(hasText("No agent") and hasAnyAncestor(card("Status claude-exited")))
                .fetchSemanticsNode().config[SemanticsProperties.Text].single()
            assertTrue(noAgent.spanStyles.isEmpty())
        }
    }

    @Test fun anUnreportedHarnessKeepsTheNeutralAgentLabelIncludingWhenStale() {
        show(
            listOf(
                row("legacy-running", busy = true, backendReported = false),
                row("legacy-unknown", backendReported = false),
                row("legacy-stale", busy = true, backendReported = false, stale = true),
            ),
        )
        for (id in listOf("legacy-running", "legacy-stale")) {
            reveal("Status $id")
            compose.onNode(hasText("Agent running") and hasAnyAncestor(card("Status $id"))).assertExists()
            assertPaintedValue("Agent running", "running", 0x68B78D, bold = true)
        }
        reveal("Status legacy-unknown")
        assertPaintedValue("Agent state unknown", "unknown", 0x7E888E, bold = false)
        for (name in listOf("Pi ", "Codex ", "Claude ")) {
            compose.onAllNodesWithText(name, substring = true).assertCountEquals(0)
        }
    }

    /**
     * The same row reported as Claude and unreported, at every width across the range
     * where the chips wrap and at a large font scale: the Claude chip is never wider
     * than the Agent chip and the card is never taller.
     */
    @Test fun theClaudeChipNeverOutgrowsTheAgentChip() {
        val id = "narrow"
        fun variant(activity: Boolean?, backend: SessionBackend?) =
            row(id, busy = activity, backend = backend, backendReported = backend != null)

        /** Card height and agent chip width; the chip is its text plus its own padding. */
        fun measure(shownRow: SessionUiState, text: String): Pair<Float, Float> {
            compose.runOnIdle { shown = listOf(shownRow) }
            compose.waitForIdle()
            reveal("Status $id")
            val height = compose.onNode(card("Status $id")).fetchSemanticsNode().size.height
            val chip = requireNotNull(
                compose.onNode(hasText(text) and hasAnyAncestor(card("Status $id"))).fetchSemanticsNode()
                    .layoutInfo.parentInfo,
            ) { "the chip surface lays out its text" }
            return height.toFloat() to chip.width.toFloat()
        }

        show(listOf(variant(true, null)))
        for (scale in listOf(1f, 1.5f, 2f)) {
            // The list is as tall as the window; only its width is constrained.
            for (widthDp in 240..420 step 12) {
                compose.runOnIdle {
                    fontScale = scale
                    width = widthDp.dp
                }
                for ((activity, rest) in listOf(true to "running", null to "state unknown")) {
                    val (agentHeight, agentWidth) = measure(variant(activity, null), "Agent $rest")
                    val (claudeHeight, claudeWidth) =
                        measure(variant(activity, SessionBackend.CLAUDE), "Claude $rest")
                    val at = "$rest at ${widthDp}dp, font scale $scale"
                    assertTrue("chip $claudeWidth > $agentWidth, $at", claudeWidth <= agentWidth)
                    assertTrue("card $claudeHeight > $agentHeight, $at", claudeHeight <= agentHeight)
                }
            }
        }
    }

    @Test fun builderLeavesTheLabelNeutralAndPaintsOnlyTheValue() {
        val style = SessionStatusStyle(0x68B78D, bold = true)
        val text = sessionStatusChipText("Agent", "running", style)
        assertEquals("Agent running", text.text)
        val span = text.spanStyles.single()
        assertEquals("running", text.text.substring(span.start, span.end))
        assertEquals(rgb(0x68B78D), span.item.color)
        assertEquals(FontWeight.Bold, span.item.fontWeight)
        // No style: the same words, nothing painted.
        assertEquals("Agent running", sessionStatusChipText("Agent", "running", null).text)
        assertTrue(sessionStatusChipText("Agent", "running", null).spanStyles.isEmpty())
        // No label: the value is the whole text.
        val whole = sessionStatusChipText(null, "Exited 0", SessionStatusStyle(0x7E888E, bold = false))
        assertEquals(0, whole.spanStyles.single().start)
        assertEquals("Exited 0".length, whole.spanStyles.single().end)
    }

    @Test fun darkSurfacePaintsDarkValuesWithNeutralLabels() {
        dark = true
        show()
        assertHarnessChip("Status running", "Pi running", "Pi", 0xA798D7, "running", 0x68B78D, valueBold = true)
        // Running is not overridden by pending input; input is painted independently.
        assertPaintedValue("Input pending", "pending", 0xCD9A22, bold = true)
        assertHarnessChip("Status unknown", "Pi state unknown", "Pi", 0xA798D7, "unknown", 0x7E888E, valueBold = false)
        assertPaintedValue("Input state unknown", "unknown", 0x7E888E, bold = false)
        compose.onAllNodesWithText("Pi idle").let { assertEquals(0, it.fetchSemanticsNodes().size) }
        reveal("Status starting")
        assertHarnessChip("Status starting", "Pi starting", "Pi", 0xA798D7, "starting", 0x69ADD0, valueBold = true)
        reveal("Status error")
        assertPaintedValue("Exited 0", "Exited 0", 0x7E888E, bold = false)
        assertPaintedValue("Error 2", "Error 2", 0xEA7F81, bold = true)
    }

    @Test fun lightSurfacePaintsLightValues() {
        dark = false
        show()
        assertHarnessChip("Status running", "Pi running", "Pi", 0x7459B4, "running", 0x337E58, valueBold = true)
        assertPaintedValue("Input pending", "pending", 0x8F6802, bold = true)
        assertHarnessChip("Status unknown", "Pi state unknown", "Pi", 0x7459B4, "unknown", 0x879095, valueBold = false)
        reveal("Status starting")
        // Starting is bold on dark only.
        assertHarnessChip("Status starting", "Pi starting", "Pi", 0x7459B4, "starting", 0x2F7899, valueBold = false)
        reveal("Status error")
        assertPaintedValue("Exited 0", "Exited 0", 0x879095, bold = false)
        assertPaintedValue("Error 2", "Error 2", 0xC8253D, bold = true)
    }

    /** The four desktop count-band colors of one native variant. */
    private data class CountBands(val muted: Int, val success: Int, val warning: Int, val intense: Int)

    private fun countBands(darkVariant: Boolean) = CountBands(
        muted = if (darkVariant) 0x9DA5A9 else 0x677176,
        success = if (darkVariant) 0x68B78D else 0x337E58,
        warning = if (darkVariant) 0xCD9A22 else 0x8F6802,
        intense = if (darkVariant) 0xEA7F81 else 0xC8253D,
    )

    /**
     * The count chips stay separate, neutral-surfaced, non-interactive, and fully
     * readable, so this keeps its name: the chip container and its label never take a
     * status color, and a missing count is a plain neutral "unknown" with no painted
     * span at all. Only an observed NUMBER carries a color, on its own span.
     */
    @Test fun backgroundCountsRenderAsSeparateAccessibleNeutralChips() {
        /**
         * One count chip of [title], addressed through its own card so the two counts
         * of a card never stand in for each other: displayed, never clickable, and
         * neutral apart from exactly the trailing [value], which must carry [color] and
         * [bold] weight when [color] is non-null. A null [color] means the whole chip
         * text — the value included — stays unpainted.
         */
        fun assertCountChip(title: String, text: String, value: String, color: Int?, bold: Boolean) {
            reveal(title)
            val node = compose.onNode(hasText(text) and hasAnyAncestor(card(title)))
            // Revealing the title can leave this lower row below the viewport.
            // Scroll the actual chip into view before asserting its presentation.
            node.performScrollTo().assertIsDisplayed().assertHasNoClickAction()
            val content = node.fetchSemanticsNode().config[SemanticsProperties.Text]
                .single { it.text == text }
            if (color == null) {
                assertTrue("$text must stay a plain neutral chip", content.spanStyles.isEmpty())
                return
            }
            val span = content.spanStyles.single()
            assertEquals(text, content.text)
            assertEquals(text.length - value.length, span.start)
            assertEquals(text.length, span.end)
            assertEquals(value, content.text.substring(span.start, span.end))
            assertEquals(rgb(color), span.item.color)
            assertEquals(if (bold) FontWeight.Bold else FontWeight.Normal, span.item.fontWeight)
        }

        val bandRows = listOf(
            row("band-zero", activeTasks = 0, activeShells = 0),
            row("band-one", activeTasks = 1, activeShells = 2),
            row("band-three", activeTasks = 3, activeShells = 6),
            row("band-seven", activeTasks = 7, activeShells = 0),
            row("band-large", activeTasks = 1_000_000, activeShells = 42),
            row("band-mixed", activeTasks = null, activeShells = 1),
            row("band-mixed-positive", activeTasks = 2, activeShells = 6),
        )
        dark = true
        // AndroidComposeTestRule allows setContent once per test. Keep all fixtures
        // in that one composition and switch only the existing theme state below.
        show(rows + bandRows)
        val darkBands = countBands(true)

        // Each number is independently painted, including equal and different bands.
        assertCountChip("Status background-positive", "bg tasks 2", "2", darkBands.success, bold = true)
        assertCountChip("Status background-positive", "bg shells 1", "1", darkBands.success, bold = true)
        // Zero is an observed number, never an unknown: it paints the muted band.
        assertCountChip("Status background-zero", "bg tasks 0", "0", darkBands.muted, bold = false)
        assertCountChip("Status background-zero", "bg shells 0", "0", darkBands.muted, bold = false)
        assertCountChip("Status task-unknown", "bg tasks unknown", "unknown", null, bold = false)
        assertCountChip("Status task-unknown", "bg shells 1", "1", darkBands.success, bold = true)
        assertCountChip("Status shell-unknown", "bg tasks 2", "2", darkBands.success, bold = true)
        assertCountChip("Status shell-unknown", "bg shells unknown", "unknown", null, bold = false)
        // Both counts missing: two plain unknown bubbles, nothing painted at all.
        assertCountChip("Status unknown", "bg tasks unknown", "unknown", null, bold = false)
        assertCountChip("Status unknown", "bg shells unknown", "unknown", null, bold = false)

        // The same bands in both native variants, with every 0 / 1-2 / 3-6 / 7+ boundary.
        for (variant in listOf(true, false)) {
            compose.runOnIdle { dark = variant }
            compose.waitForIdle()
            val bands = countBands(variant)
            assertCountChip("Status band-zero", "bg tasks 0", "0", bands.muted, bold = false)
            assertCountChip("Status band-zero", "bg shells 0", "0", bands.muted, bold = false)
            assertCountChip("Status band-one", "bg tasks 1", "1", bands.success, bold = true)
            assertCountChip("Status band-one", "bg shells 2", "2", bands.success, bold = true)
            assertCountChip("Status band-three", "bg tasks 3", "3", bands.warning, bold = true)
            assertCountChip("Status band-three", "bg shells 6", "6", bands.warning, bold = true)
            // The red band is intensity only: it paints a number, never a status.
            assertCountChip("Status band-seven", "bg tasks 7", "7", bands.intense, bold = true)
            assertCountChip("Status band-seven", "bg shells 0", "0", bands.muted, bold = false)
            assertCountChip("Status band-large", "bg tasks 1000000", "1000000", bands.intense, bold = true)
            assertCountChip("Status band-large", "bg shells 42", "42", bands.intense, bold = true)
            // A missing count stays a plain neutral unknown beside a painted number.
            assertCountChip("Status band-mixed", "bg tasks unknown", "unknown", null, bold = false)
            assertCountChip("Status band-mixed", "bg shells 1", "1", bands.success, bold = true)
            assertCountChip("Status band-mixed-positive", "bg tasks 2", "2", bands.success, bold = true)
            assertCountChip("Status band-mixed-positive", "bg shells 6", "6", bands.warning, bold = true)

            // Painting a count never changes what the card classifies: the red 7 is an
            // ordinary Running row, with no Error status on that card.
            reveal("Status band-seven")
            compose.onNode(hasText("Pi running") and hasAnyAncestor(card("Status band-seven")))
                .performScrollTo().assertIsDisplayed()
            assertEquals(0, compose.onAllNodes(
                hasText("Error", substring = true) and hasAnyAncestor(card("Status band-seven")),
            ).fetchSemanticsNodes().size)
        }

        // Background chips do not replace or alter the established accessible status chips.
        // Positive counts beside an unobserved foreground stay running; input is a separate observation.
        compose.runOnIdle { dark = true }
        compose.waitForIdle()
        reveal("Status background-positive")
        compose.onNode(hasText("Pi running") and hasAnyAncestor(card("Status background-positive")))
            .performScrollTo().assertIsDisplayed()
        compose.onNode(hasText("Input state unknown") and hasAnyAncestor(card("Status background-positive")))
            .performScrollTo().assertIsDisplayed()
        assertEquals(0, compose.onAllNodesWithText("bg tasks 2 | shells 1").fetchSemanticsNodes().size)
    }

    /** Name colors of every harness, in the dark and light variants. */
    private val harnessColors = mapOf(
        SessionBackend.PI to (0xA798D7 to 0x7459B4),
        SessionBackend.CODEX to (0x5DB3BA to 0x287A81),
        SessionBackend.CLAUDE to (0xDE8D5A to 0xA45417),
    )

    @Test fun everyHarnessNamesItsStartingValueUntilTheNormalStatusReplacesIt() {
        val cards = SessionBackend.entries.map {
            row("starting-${it.wireName}", lifecycle = RosterLifecycle.STARTING, backend = it)
        } + row("starting-unreported", lifecycle = RosterLifecycle.STARTING, backendReported = false)
        show(cards)
        for (variant in listOf(true, false)) {
            compose.runOnIdle { dark = variant }
            compose.waitForIdle()
            for ((harness, colors) in harnessColors) {
                val title = "Status starting-${harness.wireName}"
                val name = harness.displayLabel
                reveal(title)
                assertHarnessChip(
                    title, "$name starting", name, if (variant) colors.first else colors.second,
                    "starting", if (variant) 0x69ADD0 else 0x2F7899, valueBold = variant,
                )
                val texts = cardTexts(title)
                assertTrue(texts.containsAll(listOf("Input state unknown", "bg tasks unknown", "bg shells unknown")))
                assertTrue(texts.none { it == "Starting" || it == "No agent" })
            }
        }
        // A harness the channel could not report keeps the existing generic chips.
        reveal("Status starting-unreported")
        assertTrue(cardTexts("Status starting-unreported").containsAll(listOf("Starting", "No agent")))

        compose.runOnIdle {
            shown = cards.map {
                it.copy(metadata = it.metadata.copy(lifecycle = RosterLifecycle.ALIVE, busy = true))
            }
        }
        compose.waitForIdle()
        for (harness in SessionBackend.entries) {
            val title = "Status starting-${harness.wireName}"
            reveal(title)
            val texts = cardTexts(title)
            assertTrue(texts.contains("${harness.displayLabel} running"))
            assertTrue(texts.none { it.contains("starting", ignoreCase = true) && it != title })
        }
    }

    @Test fun backgroundOnlyWorkIsBoldBlueUntilBothCountsReachZero() {
        fun cards(tasks: Long, shells: Long) = SessionBackend.entries.map {
            row(
                "bg-${it.wireName}", busy = false, pendingInput = false, activeTasks = tasks,
                activeShells = shells, activity = listOf("Ready"), backend = it,
            )
        }
        show(cards(2, 1))
        for ((tasks, shells) in listOf(2L to 1L, 0L to 1L, 1L to 0L, 0L to 0L)) {
            compose.runOnIdle { shown = cards(tasks, shells) }
            compose.waitForIdle()
            val atRest = tasks == 0L && shells == 0L
            for (variant in listOf(true, false)) {
                compose.runOnIdle { dark = variant }
                compose.waitForIdle()
                val blue = if (variant) 0x69ADD0 else 0x2F7899
                val muted = if (variant) 0x9DA5A9 else 0x677176
                for ((harness, colors) in harnessColors) {
                    val title = "Status bg-${harness.wireName}"
                    val name = harness.displayLabel
                    val value = if (atRest) "idle" else "bg work"
                    reveal(title)
                    assertHarnessChip(
                        title, "$name $value", name, if (variant) colors.first else colors.second,
                        value, if (atRest) muted else blue, valueBold = !atRest,
                    )
                    assertTrue(
                        cardTexts(title).containsAll(
                            listOf("Input none", "bg tasks $tasks", "bg shells $shells", "Ready"),
                        ),
                    )
                }
            }
        }
    }

    @Test fun inputStatusIsShownOnlyForStartingAndAliveCards() {
        show()
        fun inputChips(title: String) = compose.onAllNodes(
            hasText("Input", substring = true) and hasAnyAncestor(card(title)),
        ).fetchSemanticsNodes().size
        assertEquals(1, inputChips("Status running"))
        assertEquals(1, inputChips("Status unknown"))
        reveal("Status starting")
        assertEquals(1, inputChips("Status starting"))
        reveal("Status exited")
        assertEquals(0, inputChips("Status exited"))
        reveal("Status error")
        assertEquals(0, inputChips("Status error"))
        // The exited/error lifecycle and agent chips are still drawn.
        compose.onNodeWithText("Exited 0").fetchSemanticsNode()
        compose.onNodeWithText("Error 2").fetchSemanticsNode()
        assertTrue(compose.onAllNodesWithText("No agent").fetchSemanticsNodes().isNotEmpty())
    }

    @Test fun collapsedCardsShowTheFirstDeliveredActivityLineInFull() {
        val long = "tool: read src/main/kotlin/io/github/rfairburn/pireviewgate/ui/client/SessionsScreen.kt now"
        val second = "Reading 12 files"
        show(
            listOf(
                row("activity-lines", activity = listOf("", "   ", long, second)),
                row("activity-blank", activity = listOf("", " \t ")),
            ),
        )
        reveal("Status activity-lines")
        // One width-ellipsized line: the semantics keep the whole delivered text, so the
        // ellipsis is a visual truncation and never the accessible fact.
        val line = compose.onNode(hasText(long) and hasAnyAncestor(card("Status activity-lines")))
        line.assertIsDisplayed()
        assertEquals(long, line.fetchSemanticsNode().config[SemanticsProperties.Text].single { it.text == long }.text)
        // One drawn line, truncated at the card width: the layout, not the string, is what
        // is short; the accessible text above stays complete. The node is fetched on the
        // test thread (it synchronizes with Compose idleness); only the layout action runs
        // on the UI thread.
        val layoutAction = line.fetchSemanticsNode()
            .config[SemanticsActions.GetTextLayoutResult].action
        val layouts = mutableListOf<TextLayoutResult>()
        compose.runOnIdle { requireNotNull(layoutAction).invoke(layouts) }
        assertEquals(1, layouts.size)
        val layout = layouts.single()
        assertEquals(1, layout.lineCount)
        assertEquals(1, layout.layoutInput.maxLines)
        assertEquals(TextOverflow.Ellipsis, layout.layoutInput.overflow)
        // Only the first nonblank line is on the collapsed card; the rest stay for details.
        assertEquals(0, compose.onAllNodesWithText(second).fetchSemanticsNodes().size)
        assertEquals(1, compose.onAllNodesWithText("tool: read", substring = true).fetchSemanticsNodes().size)
        // A blank-only activity adds no invented line and no details placeholder.
        assertEquals(0, compose.onAllNodesWithText("No activity lines reported.").fetchSemanticsNodes().size)
    }

    @Test fun expandedDetailsKeepEveryDeliveredActivityLineUnchanged() {
        show(listOf(row("activity-details", activity = listOf(" ", "tool: read", "Reading 12 files"))))
        reveal("Status activity-details")
        // Collapsed: the compact line only.
        assertEquals(1, compose.onAllNodesWithText("tool: read").fetchSemanticsNodes().size)
        assertEquals(0, compose.onAllNodesWithText("Reading 12 files").fetchSemanticsNodes().size)

        compose.onNodeWithText("Actions").performClick()
        compose.onNodeWithText("Show details").performClick()
        compose.waitForIdle()
        // Expanded: the compact line gives way to the delivered list, so every delivered
        // line is present exactly as delivered and nothing is duplicated or dropped.
        compose.onNodeWithText("Activity").fetchSemanticsNode()
        assertEquals(1, compose.onAllNodesWithText("tool: read").fetchSemanticsNodes().size)
        assertEquals(1, compose.onAllNodesWithText("Reading 12 files").fetchSemanticsNodes().size)
    }

    @Test fun deliveredWireCountsReachTheCountChipsIndependently() {
        show(
            listOf(
                deliveredRow(
                    "wire-zero", activeTasks = "0", activeShells = "0",
                    backgroundTasks = "9", backgroundShells = "8",
                ),
                deliveredRow(
                    "wire-positive", activeTasks = "3", activeShells = "2",
                    backgroundTasks = "0", backgroundShells = "0",
                ),
                deliveredRow(
                    "wire-partial", activeTasks = "null", activeShells = "1",
                    backgroundTasks = "7", backgroundShells = "null",
                ),
            ),
        )
        fun chip(title: String, text: String) =
            compose.onNode(hasText(text) and hasAnyAncestor(card("Status $title")))

        reveal("Status wire-zero")
        chip("wire-zero", "bg tasks 0").assertIsDisplayed()
        chip("wire-zero", "bg shells 0").assertIsDisplayed()
        reveal("Status wire-positive")
        chip("wire-positive", "bg tasks 3").assertIsDisplayed()
        chip("wire-positive", "bg shells 2").assertIsDisplayed()
        // The delivered activity line reaches the same collapsed card.
        chip("wire-positive", "Ready").assertIsDisplayed()
        reveal("Status wire-partial")
        chip("wire-partial", "bg tasks unknown").assertIsDisplayed()
        chip("wire-partial", "bg shells 1").assertIsDisplayed()
        // Delivered ownership counts are a different fact and never become intent counts.
        listOf("bg tasks 9", "bg shells 8", "bg tasks 7").forEach { text ->
            assertEquals(0, compose.onAllNodesWithText(text).fetchSemanticsNodes().size)
        }
    }

    private fun degraded(undelivered: Long) =
        RemoteCallbackDelivery(RemoteCallbackDeliveryState.DEGRADED, undelivered)

    /**
     * Every drawn text of one card as a sorted multiset. Viewport clipping can move
     * on-screen bounds, so order is not compared here; placement has its own checks.
     */
    private fun cardTexts(title: String): List<String> =
        compose.onAllNodes(
            SemanticsMatcher.keyIsDefined(SemanticsProperties.Text) and hasAnyAncestor(card(title)),
        ).fetchSemanticsNodes()
            .flatMap { node -> node.config[SemanticsProperties.Text].map { it.text } }
            .sorted()

    /**
     * A degraded row draws one extra chip — the neutral "callbacks" label and a red
     * "down"/"down · N missed" value — between its background counts and its activity
     * line, painted exactly like the red 7+ background count in both native variants.
     */
    @Test fun degradedCallbackDeliveryShowsOneRedLineBetweenCountsAndActivity() {
        val callbackRows = listOf(
            row(
                "callbacks-zero", activeTasks = 7, activeShells = 0, activity = listOf("tool: read"),
                callbackDelivery = degraded(0),
            ),
            row("callbacks-one", activeTasks = 1, activeShells = 1, callbackDelivery = degraded(1)),
            row("callbacks-cap", activeTasks = 1, activeShells = 1, callbackDelivery = degraded(9999)),
            row("callbacks-over", activeTasks = 1, activeShells = 1, callbackDelivery = degraded(10_000)),
            row("callbacks-none", activeTasks = 7, activeShells = 0, activity = listOf("tool: read")),
        )
        dark = true
        show(callbackRows)

        fun line(title: String, text: String) =
            compose.onNode(hasText(text) and hasAnyAncestor(card(title)))

        for (variant in listOf(true, false)) {
            compose.runOnIdle { dark = variant }
            compose.waitForIdle()
            val intense = countBands(variant).intense
            for ((id, text, value) in listOf(
                Triple("callbacks-zero", "callbacks down", "down"),
                Triple("callbacks-one", "callbacks down · 1 missed", "down · 1 missed"),
                Triple("callbacks-cap", "callbacks down · 9999 missed", "down · 9999 missed"),
                Triple("callbacks-over", "callbacks down · 9999+ missed", "down · 9999+ missed"),
            )) {
                reveal("Status $id")
                val node = line("Status $id", text)
                node.performScrollTo().assertIsDisplayed().assertHasNoClickAction()
                val content = node.fetchSemanticsNode().config[SemanticsProperties.Text].single { it.text == text }
                // Only the value is painted; the "callbacks " label stays neutral.
                val span = content.spanStyles.single()
                assertEquals(text.length - value.length, span.start)
                assertEquals(text.length, span.end)
                assertEquals(value, content.text.substring(span.start, span.end))
                assertEquals(rgb(intense), span.item.color)
                assertEquals(FontWeight.Bold, span.item.fontWeight)
            }
            // The same shared error style as the red 7+ count on the same card.
            reveal("Status callbacks-zero")
            val count = line("Status callbacks-zero", "bg tasks 7").fetchSemanticsNode()
                .config[SemanticsProperties.Text].single { it.text == "bg tasks 7" }.spanStyles.single().item
            val callbacks = line("Status callbacks-zero", "callbacks down").fetchSemanticsNode()
                .config[SemanticsProperties.Text].single { it.text == "callbacks down" }.spanStyles.single().item
            assertEquals(count.color, callbacks.color)
            assertEquals(count.fontWeight, callbacks.fontWeight)
        }

        // Placement: under the background counts, above the compact activity line.
        reveal("Status callbacks-zero")
        val counts = line("Status callbacks-zero", "bg tasks 7").fetchSemanticsNode().boundsInRoot
        val callbacks = line("Status callbacks-zero", "callbacks down").fetchSemanticsNode().boundsInRoot
        val activity = line("Status callbacks-zero", "tool: read").fetchSemanticsNode().boundsInRoot
        assertTrue("callbacks line must follow the counts", callbacks.top >= counts.bottom)
        assertTrue("callbacks line must precede the activity", activity.top >= callbacks.bottom)

        // Otherwise the card is unchanged: the same texts as an ordinary row with the
        // same facts, plus the one callbacks line and nothing else.
        reveal("Status callbacks-none")
        assertEquals(0, compose.onAllNodes(
            hasText("callbacks down", substring = true) and hasAnyAncestor(card("Status callbacks-none")),
        ).fetchSemanticsNodes().size)
        val ordinary = cardTexts("Status callbacks-none").map { it.replace("callbacks-none", "callbacks-zero") }.sorted()
        reveal("Status callbacks-zero")
        val degradedTexts = cardTexts("Status callbacks-zero")
        assertEquals(ordinary, degradedTexts - "callbacks down")
        assertEquals(1, degradedTexts.count { it == "callbacks down" })
    }

    /**
     * A pause the user chose (#1060) says "paused" in the idle style, never the red of an
     * outage, on the summary chip and in the details; a later outage turns both red.
     */
    @Test fun pausedCallbackDeliveryIsQuietAndNeverReadsAsDown() {
        val id = "callbacks-paused"
        val base = row(id, activeTasks = 1, activeShells = 0, activity = listOf("Ready"))
        fun with(state: RemoteCallbackDeliveryState, undelivered: Long) =
            base.copy(metadata = base.metadata.copy(callbackDelivery = RemoteCallbackDelivery(state, undelivered)))
        fun inCard(text: String) = compose.onNode(hasText(text) and hasAnyAncestor(card("Status $id")))
        show(listOf(with(RemoteCallbackDeliveryState.PAUSED, 2)))
        for (variant in listOf(true, false)) {
            compose.runOnIdle { dark = variant }
            compose.waitForIdle()
            reveal("Status $id")
            val text = "callbacks paused · 2 missed"
            val content = inCard(text).assertIsDisplayed().fetchSemanticsNode()
                .config[SemanticsProperties.Text].single { it.text == text }
            val span = content.spanStyles.single()
            assertEquals("paused · 2 missed", content.text.substring(span.start, span.end))
            val theme = if (variant) SessionStatusTheme.DARK else SessionStatusTheme.LIGHT
            assertEquals(rgb(SessionStatusRole.IDLE.style(theme).rgb), span.item.color)
            assertTrue(span.item.color != rgb(SessionStatusRole.ERROR.style(theme).rgb))
        }
        inCard("Actions").performClick()
        compose.onNodeWithText("Show details").performClick()
        compose.waitForIdle()
        inCard("Callback delivery").performScrollTo().assertIsDisplayed()
        inCard("paused · 2 missed").performScrollTo().assertIsDisplayed()
        assertTrue(cardTexts("Status $id").none { it.contains("down") })

        compose.runOnIdle { shown = listOf(with(RemoteCallbackDeliveryState.DEGRADED, 3)) }
        compose.waitForIdle()
        inCard("callbacks down · 3 missed").performScrollTo().assertIsDisplayed()
        assertTrue(cardTexts("Status $id").none { it.contains("paused ·") })
    }

    /**
     * Valid metadata that clears the fact removes the line on that card alone; the
     * sibling's line, and every other text of the cleared card, stay as they were.
     */
    @Test fun clearedCallbackDeliveryRemovesOnlyThatLine() {
        val cleared = row(
            "callbacks-cleared", activeTasks = 2, activeShells = 7, activity = listOf("Ready"),
            callbackDelivery = degraded(3),
        )
        val sibling = row("callbacks-sibling", activeTasks = 0, activeShells = 0, callbackDelivery = degraded(5))
        show(listOf(cleared, sibling))
        reveal("Status callbacks-cleared")
        val before = cardTexts("Status callbacks-cleared")
        assertEquals(1, before.count { it == "callbacks down · 3 missed" })
        compose.onNode(hasText("callbacks down · 5 missed") and hasAnyAncestor(card("Status callbacks-sibling")))
            .performScrollTo().assertIsDisplayed()

        compose.runOnIdle {
            shown = listOf(cleared.copy(metadata = cleared.metadata.copy(callbackDelivery = null)), sibling)
        }
        compose.waitForIdle()

        reveal("Status callbacks-cleared")
        val after = cardTexts("Status callbacks-cleared")
        assertEquals(before - "callbacks down · 3 missed", after)
        assertTrue(after.none { it.contains("callbacks down") })
        // The sibling keeps its own line unchanged.
        compose.onNode(hasText("callbacks down · 5 missed") and hasAnyAncestor(card("Status callbacks-sibling")))
            .performScrollTo().assertIsDisplayed()
    }

    /**
     * Show details adds one `Callback delivery` fact with the exact, uncapped count —
     * zero included — while the capped summary chip stays visible above it; both
     * derive from the same delivered metadata. Clearing that metadata removes the chip
     * and the fact together and leaves every other text of the expanded card
     * unchanged. One card carries every state, so no assertion depends on a lazy list
     * keeping a second expanded card composed.
     */
    @Test fun expandedDetailsShowExactCallbackCountBesideCappedSummary() {
        val id = "callbacks-exact"
        val base = row(id, activeTasks = 2, activeShells = 1, activity = listOf("Ready"))
        fun withDelivery(delivery: RemoteCallbackDelivery?) =
            base.copy(metadata = base.metadata.copy(callbackDelivery = delivery))
        fun deliver(delivery: RemoteCallbackDelivery?) {
            compose.runOnIdle { shown = listOf(withDelivery(delivery)) }
            compose.waitForIdle()
        }
        fun inCard(text: String) = compose.onNode(hasText(text) and hasAnyAncestor(card("Status $id")))
        fun countInCard(text: String) = compose.onAllNodes(
            hasText(text) and hasAnyAncestor(card("Status $id")),
        ).fetchSemanticsNodes().size

        show(listOf(withDelivery(degraded(10_000))))
        reveal("Status $id")

        // Collapsed: the summary chips only, with no details fact.
        inCard("callbacks down · 9999+ missed").assertIsDisplayed()
        assertEquals(0, countInCard("Callback delivery"))
        assertEquals(0, countInCard("down · 10000 missed"))

        inCard("Actions").performClick()
        compose.onNodeWithText("Show details").performClick()
        compose.waitForIdle()

        // Expanded: capped summary and exact details value at the same time.
        inCard("callbacks down · 9999+ missed").performScrollTo().assertIsDisplayed()
        inCard("Callback delivery").performScrollTo().assertIsDisplayed()
        inCard("down · 10000 missed").performScrollTo().assertIsDisplayed()
        val over = cardTexts("Status $id")
        assertEquals(1, over.count { it == "callbacks down · 9999+ missed" })
        assertEquals(1, over.count { it == "Callback delivery" })
        assertEquals(1, over.count { it == "down · 10000 missed" })
        assertTrue(over.none { it.contains("9999 missed") || it.contains("callbacks down · 10000") })

        // Zero: the summary still says only "down"; details spell out the exact zero.
        deliver(degraded(0))
        inCard("callbacks down").performScrollTo().assertIsDisplayed()
        inCard("Callback delivery").performScrollTo().assertIsDisplayed()
        inCard("down · 0 missed").performScrollTo().assertIsDisplayed()
        val zero = cardTexts("Status $id")
        assertEquals(
            (over - "callbacks down · 9999+ missed" - "down · 10000 missed" + "callbacks down" + "down · 0 missed")
                .sorted(),
            zero,
        )
        assertTrue(zero.none { it == "callbacks down · 0 missed" })

        // Cleared: both views go, every neighbouring fact of the still-expanded card stays.
        deliver(null)
        val after = cardTexts("Status $id")
        assertEquals(over - "callbacks down · 9999+ missed" - "Callback delivery" - "down · 10000 missed", after)
        assertTrue(after.none { it.contains("callbacks down") || it == "Callback delivery" || it.contains("missed") })
        inCard("Workspace").performScrollTo().assertIsDisplayed()
    }
}
