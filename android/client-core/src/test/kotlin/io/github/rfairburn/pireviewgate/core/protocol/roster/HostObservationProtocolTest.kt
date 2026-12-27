package io.github.rfairburn.pireviewgate.core.protocol.roster

import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class HostObservationProtocolTest {
    private val observation = HostObservation(
        platform = "linux",
        arch = "x64",
        resources = HostResourceObservation(
            freeMemoryBytes = 2_048,
            cpuUsagePercent = null,
            volumes = listOf(HostVolume("/mnt/one", 1_024), HostVolume("/mnt/two", 4_096)),
        ),
    )

    @Test
    fun `inline observation preserves two volumes and missing cpu`() {
        val frame = RosterFrame.SnapshotEnd("sub", "transfer", 1, 0, hostObservation = observation)
        val decoded = RosterProtocol.decode(RosterProtocol.encode(frame)) as RosterFrame.SnapshotEnd
        assertEquals(observation, decoded.hostObservation)
        assertNull(decoded.hostObservation?.resources?.cpuUsagePercent)
        assertEquals(2, decoded.hostObservation?.resources?.volumes?.size)
    }

    @Test
    fun `observation codec rejects unknown fields instead of inventing values`() {
        val invalid = """{"platform":"linux","resources":{"cpuUsagePercent":12,"extra":true}}"""
        assertNull(HostObservationCodec.parseText(invalid))
        assertNull(HostObservationCodec.parseText("""{"platform":"not-a-platform"}"""))
        assertNull(HostObservationCodec.parseText("""{"resources":{"volumes":[{"mount":"/","freeBytes":1,"extra":0}]}}"""))
    }

    @Test
    fun `observation fragments use canonical base64 and reject noncanonical data`() {
        val bytes = "observation".toByteArray()
        val frame = RosterFrame.SnapshotObservation("sub", "transfer", 0, true,
            Base64.getEncoder().encodeToString(bytes))
        assertEquals(frame, RosterProtocol.decode(RosterProtocol.encode(frame)))
        val canonical = """{"type":"snapshot_observation","subscriptionId":"sub","transferId":"transfer","partIndex":0,"last":true,"data":"b2JzZXJ2YXRpb24="}"""
        // Missing padding is not canonical even when a decoder accepts it.
        val bad = canonical.replace("b2JzZXJ2YXRpb24=", "b2JzZXJ2YXRpb24")
        assertTrue(runCatching { RosterProtocol.decode(bad.toByteArray()) }.isFailure)
    }
}
