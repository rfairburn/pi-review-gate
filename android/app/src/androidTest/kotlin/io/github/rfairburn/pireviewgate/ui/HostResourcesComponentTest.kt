package io.github.rfairburn.pireviewgate.ui

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.rfairburn.pireviewgate.core.client.ui.ClientIntent
import io.github.rfairburn.pireviewgate.core.client.ui.ClientRoute
import io.github.rfairburn.pireviewgate.core.client.ui.HostRelayUi
import io.github.rfairburn.pireviewgate.core.protocol.roster.HostObservation
import io.github.rfairburn.pireviewgate.core.protocol.roster.HostResourceObservation
import io.github.rfairburn.pireviewgate.core.protocol.roster.HostVolume
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Instrumented component coverage for the actual host menu and resources route.
 * The fixture supplies invented observations; it does not claim a live transport.
 * Run on a disposable emulator after integration; no emulator is started here.
 */
@RunWith(AndroidJUnit4::class)
class HostResourcesComponentTest {
    @get:Rule val compose = createAndroidComposeRule<UiVerificationActivity>()

    @Test fun menuScreenRefreshAndDismissUseRealControls() {
        val fixture = NativeUiFixture(hostsFixture())
        compose.setContent { fixture.Content() }

        compose.onAllNodesWithText("Actions").onFirst().performClick()
        compose.onNodeWithText("Host resources").performClick()
        compose.runOnIdle {
            val intent = fixture.intents.last { it.intent is ClientIntent.ShowHostResources }.intent
            assertEquals(ClientIntent.ShowHostResources(NativeUiFixtures.hostA), intent)
            // The controller owns this route transition in production. Drive the
            // same committed state here so the real route composable is exercised.
            fixture.state = fixture.state.copy(route = ClientRoute.HostResources(NativeUiFixtures.hostA))
        }

        compose.onNodeWithText("OS family").assertIsDisplayed()
        compose.onNodeWithText("linux").assertIsDisplayed()
        compose.onNodeWithText("x64").assertIsDisplayed()
        compose.onNodeWithText("2.0 KiB").assertIsDisplayed()
        compose.onNodeWithText("/mnt/one").assertIsDisplayed()
        compose.onNodeWithText("1.0 KiB").assertIsDisplayed()
        compose.onNodeWithText("/mnt/two").assertIsDisplayed()
        compose.onNodeWithText("4.0 KiB").assertIsDisplayed()
        compose.onAllNodesWithText("Unavailable").assertCountEquals(1)

        compose.onNodeWithText("Refresh").performClick()
        compose.runOnIdle {
            assertEquals(ClientIntent.RefreshHostResources(NativeUiFixtures.hostA),
                fixture.intents.last { it.intent is ClientIntent.RefreshHostResources }.intent)
            fixture.state = fixture.state.withObservation(
                NativeUiFixtures.hostA,
                observation.copy(resources = observation.resources?.copy(
                    freeMemoryBytes = 8_192, cpuUsagePercent = 12.5,
                )),
            )
        }
        compose.onNodeWithText("8.0 KiB").assertIsDisplayed()
        compose.onNodeWithText("12.5%").assertIsDisplayed()

        // Use the scaffold's Back control; the screen also has an explicit Back
        // action, so select the first (the actual navigation affordance).
        compose.onAllNodesWithText("Back").onFirst().performClick()
        compose.runOnIdle {
            assertEquals(ClientIntent.DismissHostResources(NativeUiFixtures.hostA),
                fixture.intents.last { it.intent is ClientIntent.DismissHostResources }.intent)
            fixture.state = fixture.state.copy(route = ClientRoute.Hosts)
        }
        compose.onNodeWithText("Owner A").assertIsDisplayed()
    }

    @Test fun relayOnlyRemoteHostAlsoHasResourcesAction() {
        val base = NativeUiFixtures.host(
            NativeUiFixtures.hostB, "Remote", NativeUiFixtures.RUN_B, emptyList(),
        )
        val remote = base.copy(
            host = base.host.copy(endpoint = null),
            relay = HostRelayUi("Synthetic relay", NativeUiFixtures.FINGERPRINT),
            roster = base.roster?.copy(hostObservation = observation),
        )
        val fixture = NativeUiFixture(io.github.rfairburn.pireviewgate.core.client.ui.ClientUiState(
            route = ClientRoute.Hosts, hostStates = listOf(remote),
        ))
        compose.setContent { fixture.Content() }
        compose.onNodeWithText("Actions").performClick()
        compose.onNodeWithText("Host resources").performClick()
        compose.runOnIdle {
            assertEquals(ClientIntent.ShowHostResources(NativeUiFixtures.hostB),
                fixture.intents.last { it.intent is ClientIntent.ShowHostResources }.intent)
        }
    }

    private val observation = HostObservation(
        platform = "linux", arch = "x64",
        resources = HostResourceObservation(
            freeMemoryBytes = 2_048,
            volumes = listOf(HostVolume("/mnt/one", 1_024), HostVolume("/mnt/two", 4_096)),
        ),
    )

    private fun hostsFixture() = NativeUiFixtures.sessions().let { initial ->
        val hosts = initial.hostStates.toMutableList()
        val host = hosts.first()
        hosts[0] = host.copy(roster = host.roster?.copy(hostObservation = observation))
        initial.copy(route = ClientRoute.Hosts, hostStates = hosts)
    }

    private fun io.github.rfairburn.pireviewgate.core.client.ui.ClientUiState.withObservation(
        hostId: io.github.rfairburn.pireviewgate.core.hosts.HostId,
        next: HostObservation,
    ) = copy(hostStates = hostStates.map { host ->
        if (host.host.id == hostId) host.copy(roster = host.roster?.copy(hostObservation = next)) else host
    })
}
