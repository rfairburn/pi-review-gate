package io.github.rfairburn.pireviewgate.core.client.roster

import io.github.rfairburn.pireviewgate.core.client.runtime.ClientRuntimeConfig
import io.github.rfairburn.pireviewgate.core.protocol.roster.HostObservation
import io.github.rfairburn.pireviewgate.core.protocol.roster.HostObservationCodec
import io.github.rfairburn.pireviewgate.core.protocol.roster.HostResourceObservation
import io.github.rfairburn.pireviewgate.core.protocol.roster.HostVolume
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterFrame
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

internal class HostObservationClientTest {
    private val observation = HostObservation(
        platform = "linux", arch = "x64",
        resources = HostResourceObservation(
            freeMemoryBytes = 2_048,
            volumes = listOf(HostVolume("/mnt/one", 1_024), HostVolume("/mnt/two", 4_096)),
        ),
    )

    @Test
    fun `chunked observation publishes atomically with two volumes and no cpu zero`() {
        val harness = RosterClientHarness(offeredCapabilities = listOf(RosterWire.HOST_OBSERVATION_CAPABILITY))
        harness.start()
        harness.deliver(RosterFrame.HelloAck(
            RosterWire.SERVICE, RosterWire.MAJOR, RosterWire.MINOR,
            listOf(RosterWire.REQUIRED_CAPABILITY, RosterWire.HOST_OBSERVATION_CAPABILITY),
        ))
        harness.push(harness.endpoint.subscribe())
        val subscription = harness.subscriptionId()
        harness.deliver(RosterFrame.SnapshotBegin(subscription, "transfer-1", RosterClientHarness.RUN_ID, 1, 0, 0))
        val json = requireNotNull(HostObservationCodec.encode(observation)).toByteArray()
        val split = 19
        val parts = listOf(json.copyOfRange(0, split), json.copyOfRange(split, json.size))
        parts.forEachIndexed { index, part ->
            harness.deliver(RosterFrame.SnapshotObservation(
                subscription, "transfer-1", index.toLong(), index == parts.lastIndex,
                Base64.getEncoder().encodeToString(part),
            ))
        }
        harness.deliver(RosterFrame.SnapshotEnd(subscription, "transfer-1", 1, 0))

        val projection = harness.endpoint.state().projection
        assertEquals(RosterProjectionState.CURRENT, projection.state)
        assertEquals(observation, projection.hostObservation)
        assertNull(projection.hostObservation?.resources?.cpuUsagePercent)
        assertEquals(listOf("/mnt/one", "/mnt/two"), projection.hostObservation?.resources?.volumes?.map { it.mount })
    }

    @Test
    fun `an observation without negotiation fails the channel`() {
        val harness = RosterClientHarness()
        harness.start()
        harness.acknowledgeHandshake(listOf(RosterWire.REQUIRED_CAPABILITY))
        harness.push(harness.endpoint.subscribe())
        val subscription = harness.subscriptionId()
        harness.deliver(RosterFrame.SnapshotBegin(subscription, "transfer-1", RosterClientHarness.RUN_ID, 1, 0, 0))
        harness.deliver(RosterFrame.SnapshotEnd(
            subscription, "transfer-1", 1, 0, hostObservation = observation,
        ))
        assertTrue(harness.closeChannelCount > 0)
        assertTrue(harness.endpoint.state().projection.hostObservation == null)
    }

    @Test
    fun `the default runtime offers observation in an ordinary bounded hello`() {
        val harness = RosterClientHarness(offeredCapabilities = ClientRuntimeConfig.DEFAULT_ROSTER_CAPABILITIES)
        harness.start()
        val hello = harness.sends.single().frame as RosterFrame.Hello
        assertTrue(RosterWire.HOST_OBSERVATION_CAPABILITY in hello.capabilities)
        assertEquals(RosterWire.MINOR, hello.minor)
        assertTrue(hello.capabilities.size <= RosterWire.LEGACY_HELLO_CAPABILITIES)
    }

    @Test
    fun `a full hello carries observation beside recovery in its minor`() {
        val offered = ClientRuntimeConfig.DEFAULT_ROSTER_CAPABILITIES +
            listOf("future-one-v1", "future-two-v1", "future-three-v1")
        val harness = RosterClientHarness(offeredCapabilities = offered)
        harness.start()
        val hello = harness.sends.single().frame as RosterFrame.Hello
        assertEquals(RosterWire.RECOVER_MINOR or RosterWire.CALLBACK_PAUSE_MINOR or RosterWire.HOST_OBSERVATION_MINOR,
            hello.minor)
        assertTrue(hello.capabilities.size <= RosterWire.LEGACY_HELLO_CAPABILITIES)
        assertTrue(RosterWire.HOST_OBSERVATION_CAPABILITY !in hello.capabilities)
        harness.deliver(RosterFrame.HelloAck(
            RosterWire.SERVICE, RosterWire.MAJOR, hello.minor,
            listOf(RosterWire.REQUIRED_CAPABILITY, RosterWire.CALLBACK_HEALTH_CAPABILITY),
        ))
        val state = harness.endpoint.state()
        assertTrue(state.supportsRecover)
        assertTrue(state.supportsCallbackPause)
        assertTrue(state.supportsHostObservation)
    }
}
