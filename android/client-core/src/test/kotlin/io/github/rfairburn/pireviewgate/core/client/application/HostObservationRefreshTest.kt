package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.runtime.ALL_ROSTER_CAPABILITIES
import io.github.rfairburn.pireviewgate.core.client.runtime.ClientRuntimeEvent
import io.github.rfairburn.pireviewgate.core.client.runtime.HOST_A
import io.github.rfairburn.pireviewgate.core.client.runtime.RUN_ID
import io.github.rfairburn.pireviewgate.core.client.runtime.RuntimeHarness
import io.github.rfairburn.pireviewgate.core.client.ui.HostCapabilities
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.HostUiState
import io.github.rfairburn.pireviewgate.core.client.ui.RosterFreshness
import io.github.rfairburn.pireviewgate.core.client.ui.RosterSnapshot
import io.github.rfairburn.pireviewgate.core.hosts.ConfiguredHost
import io.github.rfairburn.pireviewgate.core.hosts.Endpoint
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.hosts.HostLabel
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterFrame
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlin.coroutines.CoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

class HostObservationRefreshTest {
    @Test
    fun `explicit refresh resyncs once and resubscribes only after confirmation`() = checkRefresh(true)

    @Test
    fun `refresh before the initial snapshot also waits for confirmed retirement`() = checkRefresh(false)

    private fun checkRefresh(initialSnapshot: Boolean) = runBlocking {
        val context: CoroutineContext = coroutineContext
        val harness = RuntimeHarness(context)
        val scope = CoroutineScope(context + Job())
        val refresh = HostObservationRefresh(harness.runtime, scope)
        var fed = 0
        suspend fun pump(rounds: Int = 4) {
            repeat(rounds) {
                harness.settle()
                while (fed < harness.events.size) {
                    val event: ClientRuntimeEvent = harness.events[fed++]
                    refresh.observe(event)
                }
            }
            harness.settle()
        }
        try {
            val (channel, _) = harness.attach(HOST_A)
            harness.subscribed(HOST_A, channel, ALL_ROSTER_CAPABILITIES + RosterWire.HOST_OBSERVATION_CAPABILITY)
            if (initialSnapshot) harness.publishSnapshot(channel, rows = emptyList())
            pump()
            val lane = requireNotNull(harness.hostState(HOST_A))
            val host = HostUiState(
                host = ConfiguredHost(HostId.parse(HOST_A), HostLabel.parse("Owner A"), Endpoint("owner-a.invalid", 8443)),
                connection = HostConnectionState.CONNECTED,
                roster = if (initialSnapshot) RosterSnapshot(RosterFreshness.CURRENT, RUN_ID, 1, emptyList()) else null,
                capabilities = HostCapabilities.fromAcknowledged(lane.roster.capabilities, lane.roster.minor ?: 0),
            )

            assertEquals(HostObservationRefresh.Outcome.STARTED, refresh.request(host, 1L, callerBusy = false))
            pump()
            assertEquals(1, channel.rosterFrames().count { it.type == "unsubscribe" })
            assertEquals(1, channel.rosterFrames().count { it.type == "subscribe" })
            channel.push(RosterFrame.Unsubscribed(harness.subscriptionIdOf(channel)))
            pump()
            assertEquals(2, channel.rosterFrames().count { it.type == "subscribe" })
            assertFalse(refresh.isRefreshing(HostId.parse(HOST_A)))

            pump(rounds = 8)
            assertEquals(1, channel.rosterFrames().count { it.type == "unsubscribe" })
            assertEquals(2, channel.rosterFrames().count { it.type == "subscribe" })
        } finally {
            scope.cancel()
            harness.closeRuntime()
        }
    }
}
