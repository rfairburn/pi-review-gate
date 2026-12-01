package io.github.rfairburn.pireviewgate.ui

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToKey
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.rfairburn.pireviewgate.core.client.ui.ClientIntent
import io.github.rfairburn.pireviewgate.core.client.ui.ClientUiState
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.HostUiState
import io.github.rfairburn.pireviewgate.core.client.ui.RosterFreshness
import io.github.rfairburn.pireviewgate.core.client.ui.RosterSnapshot
import io.github.rfairburn.pireviewgate.core.client.ui.SessionUiState
import io.github.rfairburn.pireviewgate.core.hosts.ConfiguredHost
import io.github.rfairburn.pireviewgate.core.hosts.Endpoint
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.hosts.HostLabel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Which hosts the real Sessions view gives a placeholder card, and which it leaves
 * out entirely.
 *
 * Invented component inputs only: no transport, owner, controller, or storage is
 * installed, and every connection state below is a fixture fact written by hand.
 * This is a Compose rendering check of the production `ClientUiState.emptyHosts`
 * projection through `RootUIScreen` and `SessionsScreen`; it is not live transport
 * acceptance and proves nothing about what a real host reported.
 *
 * A card's presence or omission is asserted through the real lazy list's own item-key
 * lookup, so it is a fact about the list's items rather than about which items a
 * given screen height happened to compose. Every preserved Connect action is checked
 * in a fixture that holds exactly one card, where the drawn action can only be that
 * card's own.
 */
@RunWith(AndroidJUnit4::class)
class SessionsEmptyHostComponentTest {
    @get:Rule val compose = createAndroidComposeRule<UiVerificationActivity>()

    private companion object {
        const val NEW = "New session"
        const val SAVED = "Saved conversations"
        const val CONNECT = "Connect"
        const val REPORTED_EMPTY = "This host reported no sessions."
        const val NEVER_REPORTED = "This host has not reported any sessions yet. Nothing is known about its sessions."
        const val STALE_EMPTY = "This host's session view is no longer live and reported no sessions when it went stale."
        const val NO_ROWS = "No sessions to show. Add a host to get started."

        const val LIVE_EMPTY = "Live empty owner"
        const val DISCONNECTED_EMPTY = "Disconnected empty owner"
        const val STALE_EMPTY_OWNER = "Stale empty owner"
        const val UNKNOWN_OWNER = "Unobserved owner"

        val liveEmpty = HostId.parse("empty-connected")
        val disconnectedEmpty = HostId.parse("empty-disconnected")
        val staleEmpty = HostId.parse("empty-stale")
        val unknownOwner = HostId.parse("never-reported")
    }

    /**
     * The key `SessionsScreen` gives one placeholder card
     * (`items(emptyHosts, key = { "empty-${it.host.host.id.value}" })`).
     */
    private fun emptyCardKey(host: HostId) = "empty-${host.value}"

    /** The key `SessionsScreen` gives one session row. */
    private fun sessionKey(row: SessionUiState) = "${row.hostId.value}|${row.hostRunId}|${row.rowId}"

    private fun list() = compose.onNode(hasScrollToIndexAction())

    /**
     * Reach a card through the list's key lookup. The list resolves a key against
     * every item it holds, so this fails when it holds no such item and composing the
     * item it returns is what makes the card's own text a displayed witness.
     */
    private fun scrollToCard(key: String) {
        list().performScrollToKey(key)
    }

    /**
     * Read the real lazy list's own `IndexForKey` semantics: the list answers for
     * every item it holds and reports `-1` for a key it does not. That distinguishes
     * an omitted card from a failed fetch, matcher, or scroll, and depends on nothing
     * a viewport composed. Every call site pairs this with a key that resolves.
     */
    private fun assertNoCardWithKey(key: String) {
        val indexForKey = list().fetchSemanticsNode().config[SemanticsProperties.IndexForKey]
        val index = compose.runOnIdle { indexForKey(key) }
        assertEquals("the Sessions list must hold no card with key \"$key\"", -1, index)
    }

    /** One host whose connection and snapshot freshness are stated explicitly. */
    private fun host(
        id: HostId,
        label: String,
        connection: HostConnectionState,
        snapshot: RosterSnapshot?,
    ): HostUiState = HostUiState(
        host = ConfiguredHost(id, HostLabel.parse(label), Endpoint("${id.value}.invalid", 8443)),
        connection = connection,
        roster = snapshot,
    )

    private fun emptySnapshot(freshness: RosterFreshness) = RosterSnapshot(freshness, "empty-run", 7L, emptyList())

    private fun show(vararg hosts: HostUiState): NativeUiFixture {
        val fixture = NativeUiFixture(ClientUiState(hostStates = hosts.toList()))
        compose.setContent { fixture.Content() }
        compose.waitForIdle()
        return fixture
    }

    private fun NativeUiFixture.connectIntents(): List<ClientIntent.ConnectHost> =
        intents.map { it.intent }.filterIsInstance<ClientIntent.ConnectHost>()

    /**
     * A fixture holding exactly one card: its label and message must be drawn, it must
     * own the only Connect action, and tapping that action must emit exactly one intent
     * for that host.
     */
    private fun assertPlaceholderDrawsAndSendsOneConnect(
        hostState: HostUiState,
        label: String,
        message: String,
        id: HostId,
    ) {
        val fixture = show(hostState)

        compose.onNodeWithText(label).assertIsDisplayed()
        compose.onNodeWithText(message).assertIsDisplayed()
        compose.onAllNodesWithText(CONNECT).assertCountEquals(1)
        compose.onNodeWithText(CONNECT).assertIsDisplayed().assertIsEnabled().performClick()
        compose.waitForIdle()

        compose.runOnIdle {
            val requests = fixture.connectIntents()
            assertTrue("the drawn Connect action must emit exactly one intent, got $requests",
                requests.singleOrNull()?.hostId == id)
        }
    }

    // -- the omission --------------------------------------------------------------------

    @Test fun aConnectedCurrentEmptyOwnerContributesNoCardToTheRealList() {
        val row = NativeUiFixtures.row()
        show(
            NativeUiFixtures.host(NativeUiFixtures.hostA, "Owner A", NativeUiFixtures.RUN_A, listOf(row)),
            host(liveEmpty, LIVE_EMPTY, HostConnectionState.CONNECTED, emptySnapshot(RosterFreshness.CURRENT)),
        )

        // The live session card is unchanged and is a real item of the list: this key
        // resolves, so the key lookup below is proven live in this same fixture.
        compose.onNodeWithText("Conversation A").assertIsDisplayed()
        compose.onNodeWithText("On Owner A").assertIsDisplayed()
        scrollToCard(sessionKey(row))

        // The connected owner's current zero-row roster contributes no item at all, so
        // there is no card, no label, no message, and no Connect action of its own.
        assertNoCardWithKey(emptyCardKey(liveEmpty))
        // The one item the list does hold is the live card, which draws no Connect.
        compose.onAllNodesWithText(CONNECT).assertCountEquals(0)
    }

    @Test fun aConnectedCurrentEmptyOwnerAloneLeavesOnlyTheScreensOwnEmptyState() {
        val fixture = show(
            host(liveEmpty, LIVE_EMPTY, HostConnectionState.CONNECTED, emptySnapshot(RosterFreshness.CURRENT)),
        )

        // It was the only contributing host: with no card to draw the screen composes
        // no list at all, only its own whole-list empty state and header, so nothing
        // here can be offscreen — and no Connect action replaces the card's.
        compose.onNodeWithText(NO_ROWS).assertIsDisplayed()
        compose.onNodeWithText(NEW).assertIsDisplayed().assertIsEnabled()
        compose.onNodeWithText(SAVED).assertIsDisplayed().assertIsEnabled()
        compose.onAllNodesWithText(LIVE_EMPTY).assertCountEquals(0)
        compose.onAllNodesWithText(REPORTED_EMPTY).assertCountEquals(0)
        compose.onAllNodesWithText(CONNECT).assertCountEquals(0)
        compose.runOnIdle { assertTrue(fixture.connectIntents().isEmpty()) }
    }

    // -- what is preserved -----------------------------------------------------------------

    @Test fun disconnectedStaleAndUnknownOwnersKeepTheirCardsAndALiveEmptyOwnerHasNone() {
        show(
            host(disconnectedEmpty, DISCONNECTED_EMPTY, HostConnectionState.DISCONNECTED,
                emptySnapshot(RosterFreshness.CURRENT)),
            host(staleEmpty, STALE_EMPTY_OWNER, HostConnectionState.CONNECTED, emptySnapshot(RosterFreshness.STALE)),
            host(unknownOwner, UNKNOWN_OWNER, HostConnectionState.CONNECTED, null),
            // Added last, in saved order: the live host beside them stays omitted even
            // with three placeholders already in the list.
            host(liveEmpty, LIVE_EMPTY, HostConnectionState.CONNECTED, emptySnapshot(RosterFreshness.CURRENT)),
        )

        // Each preserved host is an item of the list, reached by its own key; arriving
        // there composes that card, so its label and reason are its own witness.
        scrollToCard(emptyCardKey(disconnectedEmpty))
        compose.onNodeWithText(DISCONNECTED_EMPTY).assertIsDisplayed()
        compose.onNodeWithText(REPORTED_EMPTY).assertIsDisplayed()
        scrollToCard(emptyCardKey(staleEmpty))
        compose.onNodeWithText(STALE_EMPTY_OWNER).assertIsDisplayed()
        compose.onNodeWithText(STALE_EMPTY).assertIsDisplayed()
        scrollToCard(emptyCardKey(unknownOwner))
        compose.onNodeWithText(UNKNOWN_OWNER).assertIsDisplayed()
        compose.onNodeWithText(NEVER_REPORTED).assertIsDisplayed()

        // Beside those three resolvable keys, the connected owner with a current
        // zero-row roster contributes no item to the same list.
        assertNoCardWithKey(emptyCardKey(liveEmpty))
    }

    @Test fun aDisconnectedEmptyOwnersPlaceholderStillDrawsAndSendsItsOneConnect() {
        assertPlaceholderDrawsAndSendsOneConnect(
            hostState = host(disconnectedEmpty, DISCONNECTED_EMPTY, HostConnectionState.DISCONNECTED,
                emptySnapshot(RosterFreshness.CURRENT)),
            label = DISCONNECTED_EMPTY,
            message = REPORTED_EMPTY,
            id = disconnectedEmpty,
        )
    }

    @Test fun aStaleEmptyOwnersPlaceholderStillDrawsAndSendsItsOneConnect() {
        assertPlaceholderDrawsAndSendsOneConnect(
            hostState = host(staleEmpty, STALE_EMPTY_OWNER, HostConnectionState.CONNECTED,
                emptySnapshot(RosterFreshness.STALE)),
            label = STALE_EMPTY_OWNER,
            message = STALE_EMPTY,
            id = staleEmpty,
        )
    }

    @Test fun aNeverReportedOwnersPlaceholderStillDrawsAndSendsItsOneConnect() {
        assertPlaceholderDrawsAndSendsOneConnect(
            hostState = host(unknownOwner, UNKNOWN_OWNER, HostConnectionState.CONNECTED, null),
            label = UNKNOWN_OWNER,
            message = NEVER_REPORTED,
            id = unknownOwner,
        )
    }
}
