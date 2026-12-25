package io.github.rfairburn.pireviewgate.ui

import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.rfairburn.pireviewgate.core.client.ui.CapabilityStatus
import io.github.rfairburn.pireviewgate.core.client.ui.ClientIntent
import io.github.rfairburn.pireviewgate.core.client.ui.ClientUiState
import io.github.rfairburn.pireviewgate.core.client.ui.HostCapabilities
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.HostUiState
import io.github.rfairburn.pireviewgate.core.client.ui.RosterFreshness
import io.github.rfairburn.pireviewgate.core.client.ui.RosterSnapshot
import io.github.rfairburn.pireviewgate.core.client.ui.SessionActionTarget
import io.github.rfairburn.pireviewgate.core.client.ui.SessionRecoveryNotice
import io.github.rfairburn.pireviewgate.core.client.ui.SessionRecoveryOutcome
import io.github.rfairburn.pireviewgate.core.client.ui.SessionRecoveryUiState
import io.github.rfairburn.pireviewgate.core.client.ui.SessionRowKey
import io.github.rfairburn.pireviewgate.core.client.ui.SessionUiState
import io.github.rfairburn.pireviewgate.core.hosts.ConfiguredHost
import io.github.rfairburn.pireviewgate.core.hosts.Endpoint
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.hosts.HostLabel
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteRecovery
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterLifecycle
import io.github.rfairburn.pireviewgate.ui.client.SessionsScreen
import io.github.rfairburn.pireviewgate.ui.client.UiCommitScope
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The Resume/Retry action on actual session cards (#922): drawn only for the owner's
 * own offer on a current row, one intent per tap with no dialog or navigation, disabled
 * while in progress, and followed by one plain dismissible outcome.
 * Invented component inputs only; fixtures are local to this file.
 */
@RunWith(AndroidJUnit4::class)
class SessionRecoveryComponentTest {
    @get:Rule val compose = createAndroidComposeRule<UiVerificationActivity>()

    private val host = HostId.parse("recovery-a")
    private val run = "66666666-6666-4666-8666-666666666666"
    private val reason = "The saved conversation could not start because its workspace is unavailable on the host right now"
    private val intents = mutableListOf<ClientIntent>()

    private var shown by mutableStateOf(state(row(RemoteRecovery.RETRY)))

    private fun row(recovery: RemoteRecovery?, stale: Boolean = false) = SessionUiState(
        hostId = host, hostLabel = "Recovery owner", hostRunId = run, stale = stale, rosterRevision = 1,
        metadata = RemoteSessionMetadata(
            id = "row-1", label = "Quiet work", workspace = "/synthetic/recovery", lifecycle = RosterLifecycle.ERROR,
            hasLiveProcess = false, inputSurface = false, rosterSlotId = "slot-1", activity = listOf(reason),
            recovery = recovery,
        ),
    )

    private fun state(
        row: SessionUiState,
        recover: CapabilityStatus = CapabilityStatus.SUPPORTED,
        connection: HostConnectionState = HostConnectionState.CONNECTED,
        recovery: SessionRecoveryUiState = SessionRecoveryUiState.NONE,
    ) = ClientUiState(
        hostStates = listOf(HostUiState(
            host = ConfiguredHost(host, HostLabel.parse("Recovery owner"), Endpoint("recovery-a.invalid", 8443)),
            connection = connection,
            roster = RosterSnapshot(if (row.stale) RosterFreshness.STALE else RosterFreshness.CURRENT, run, 1, listOf(row)),
            capabilities = HostCapabilities(negotiated = true, recover = recover),
        )),
        recovery = recovery,
    )

    private fun show() = compose.setContent {
        MaterialTheme {
            UiCommitScope {
                SessionsScreen(state = shown, onIntent = { intents += it }, listState = rememberLazyListState())
            }
        }
    }

    private fun recoveries() = intents.filterIsInstance<ClientIntent.RecoverSession>()

    @Test fun eachOfferDrawsItsOwnActionAndOneTapNamesExactlyThatRow() {
        show()
        for ((recovery, label, other) in listOf(
            Triple(RemoteRecovery.RETRY, "Retry", "Resume"),
            Triple(RemoteRecovery.RESUME, "Resume", "Retry"),
        )) {
            val row = row(recovery)
            compose.runOnIdle { intents.clear(); shown = state(row) }
            compose.onNodeWithText(other).assertDoesNotExist()
            compose.onNodeWithText(label).assertIsDisplayed().assertIsEnabled().performClick()
            compose.waitForIdle()
            assertEquals(listOf(ClientIntent.RecoverSession(SessionActionTarget.of(row))), recoveries())
            assertTrue(intents.none {
                it is ClientIntent.EnterTerminal || it is ClientIntent.ShowSaved || it is ClientIntent.RequestSessionCreate
            })
        }
    }

    @Test fun theRetryCardShowsItsWholeReasonAndNoUsableTerminal() {
        show()
        compose.onNodeWithText(reason).assertIsDisplayed()
        compose.onNodeWithText("Open terminal").assertIsNotEnabled()
    }

    @Test fun anInFlightActionIsDisabledAndSaysSo() {
        show()
        for ((recovery, label, progress) in listOf(
            Triple(RemoteRecovery.RETRY, "Retry", "Retrying…"),
            Triple(RemoteRecovery.RESUME, "Resume", "Resuming…"),
        )) {
            val row = row(recovery)
            compose.runOnIdle {
                shown = state(row, recovery = SessionRecoveryUiState(mapOf(SessionRowKey.of(row) to recovery)))
            }
            compose.onNodeWithText(label).assertDoesNotExist()
            compose.onNodeWithText(progress).assertIsDisplayed().assertIsNotEnabled()
                .performTouchInput { click(center) }
        }
        compose.waitForIdle()
        assertTrue(recoveries().isEmpty())
    }

    @Test fun nothingIsOfferedWithoutACurrentNegotiatedOffer() {
        show()
        for (withheld in listOf(
            state(row(null)),
            state(row(RemoteRecovery.RETRY, stale = true)),
            state(row(RemoteRecovery.RETRY), connection = HostConnectionState.DISCONNECTED),
            state(row(RemoteRecovery.RETRY), recover = CapabilityStatus.UNSUPPORTED),
            state(row(RemoteRecovery.RETRY), recover = CapabilityStatus.UNKNOWN),
        )) {
            compose.runOnIdle { shown = withheld }
            compose.onNodeWithText("Quiet work").assertIsDisplayed()
            compose.onNodeWithText("Retry").assertDoesNotExist()
            compose.onNodeWithText("Dismiss").assertDoesNotExist()
        }
    }

    @Test fun everyOutcomeIsAnnouncedNamesTheSessionAndCanBeDismissed() {
        show()
        val texts = mapOf(
            SessionRecoveryOutcome.REOPENED to "Quiet work is open again.",
            SessionRecoveryOutcome.FAILED to "Quiet work did not reopen. It was kept; its card shows the reason.",
            SessionRecoveryOutcome.REFUSED to "The host declined to reopen Quiet work. Nothing was attempted.",
            SessionRecoveryOutcome.BUSY to "Quiet work is already being reopened.",
            SessionRecoveryOutcome.UNKNOWN to "No confirmed result for Quiet work. Check its card. Nothing was sent again.",
            SessionRecoveryOutcome.STALE to "Quiet work changed or is no longer available. Nothing was sent.",
            SessionRecoveryOutcome.NOT_SENT to "The request for Quiet work could not be sent. Nothing was attempted.",
        )
        assertEquals(SessionRecoveryOutcome.entries.toSet(), texts.keys)
        for ((outcome, text) in texts) {
            compose.runOnIdle {
                shown = state(row(RemoteRecovery.RETRY),
                    recovery = SessionRecoveryUiState(notice = SessionRecoveryNotice("Quiet work", outcome)))
            }
            compose.onNodeWithText(text).assertIsDisplayed()
                .assert(SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, LiveRegionMode.Polite))
            // The row stays exactly where the owner put it, still offering its action.
            compose.onNodeWithText("Retry").assertIsDisplayed().assertIsEnabled()
        }
        compose.onNodeWithText("Dismiss").performClick()
        compose.waitForIdle()
        assertEquals(1, intents.count { it is ClientIntent.DismissRecoveryNotice })
    }
}
