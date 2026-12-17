package io.github.rfairburn.pireviewgate.core.client.connection

import io.github.rfairburn.pireviewgate.core.client.application.ClientProjection
import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientEndpoint
import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientPhase
import io.github.rfairburn.pireviewgate.core.client.roster.RosterProjection
import io.github.rfairburn.pireviewgate.core.client.roster.RosterProjectionState
import io.github.rfairburn.pireviewgate.core.client.runtime.ClientRuntime
import io.github.rfairburn.pireviewgate.core.client.runtime.ClientRuntimeState
import io.github.rfairburn.pireviewgate.core.client.runtime.ContentChannelOpener
import io.github.rfairburn.pireviewgate.core.client.runtime.HostAttachResult
import io.github.rfairburn.pireviewgate.core.client.runtime.HostChannelBinding
import io.github.rfairburn.pireviewgate.core.client.runtime.HostLanePhase
import io.github.rfairburn.pireviewgate.core.client.runtime.HostRuntimeState
import io.github.rfairburn.pireviewgate.core.client.ui.ClientUiState
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterMetadataRow
import kotlinx.serialization.json.Json
import io.github.rfairburn.pireviewgate.core.client.runtime.VisibilitySnapshot
import io.github.rfairburn.pireviewgate.core.client.content.ContentInputPolicy
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.hosts.Endpoint
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.transport.PeerAppLane
import io.github.rfairburn.pireviewgate.core.transport.PeerKey
import io.github.rfairburn.pireviewgate.core.transport.PeerRouteSession
import io.github.rfairburn.pireviewgate.core.transport.RouteTestWire
import io.github.rfairburn.pireviewgate.core.transport.TestSupport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.withTimeout
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ConcurrentHashMap
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The viewer's merged host view: relayed origins folded in, deduplicated by
 * exact origin key, direct preferred, and every route withdrawn on loss.
 */
class HostRouteDirectoryTest {

    private val b = HostId.parse("saved-b")
    private val c = HostId.parse("saved-c")
    private val endpointB = Endpoint("b.invalid", 8443)
    private val endpointC = Endpoint("c.invalid", 8443)
    private val keyB = TestSupport.peerKey()
    private val keyC = TestSupport.peerKey()
    private val keyD = TestSupport.peerKey()

    private val source = FakeSource()
    private val events = Recorder()
    private val directory = HostRouteDirectory(source).also {
        it.addListener(events)
        it.start()
    }
    private val wires = ArrayList<RouteTestWire>()

    @AfterTest
    fun tearDown() {
        directory.close()
        wires.forEach { it.end() }
    }

    // ------------------------------------------------------------- fixtures

    private fun host(
        id: HostId,
        endpoint: Endpoint,
        label: String,
        phase: HostConnectionPhase,
        generation: Long,
        suppressed: Boolean = false,
    ) = HostConnectionSnapshot(
        hostId = id,
        endpoint = endpoint,
        label = label,
        phase = phase,
        reason = HostConnectionReason.NONE,
        generation = generation,
        previouslyConnected = true,
        reconnectSuppressed = suppressed,
        autoEligible = false,
        peerFingerprint = null,
    )

    private fun publish(vararg hosts: HostConnectionSnapshot, foreground: Boolean = true) {
        val current = source.flow.value
        source.flow.value = current.copy(generation = current.generation + 1, foreground = foreground, hosts = hosts.toList())
    }

    /** Connect saved relay B directly with a negotiated routes session. */
    private fun connectRelay(generation: Long = 3L, label: String = "Relay B"): Pair<RouteTestWire, PeerRouteSession> {
        val wire = RouteTestWire(keyB).also { wires += it }
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        source.keys[b] = keyB.keyId
        publish(*(source.flow.value.hosts.filter { it.hostId != b } +
            host(b, endpointB, label, HostConnectionPhase.CONNECTED, generation)).toTypedArray())
        source.emitAvailable(HostAppChannel(b, endpointB, generation, keyB.fingerprint, session.roster, session))
        return wire to session
    }

    private fun entry(id: HostId): HostConnectionSnapshot? = directory.snapshot.value.hosts.firstOrNull { it.hostId == id }

    private fun awaitUntil(timeoutMs: Long = 5_000, condition: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(5)
        }
        return condition()
    }

    private fun openText(id: Long, lane: String, key: PeerKey) =
        "{\"type\":\"open\",\"id\":$id,\"lane\":\"$lane\",\"target\":\"${key.keyId}\",\"forwarded\":false}"

    // ---------------------------------------------------------------- tests

    @Test
    fun `saving a host at capacity hides the displaced relay before reconciliation`() {
        // Drive the same fixture with a paused directory and a live transport.
        directory.close()
        val scheduler = TestCoroutineScheduler()
        val paused = HostRouteDirectory(source, StandardTestDispatcher(scheduler))
        paused.addListener(events)
        paused.start()
        try {
            val (wire, session) = connectRelay()
            val hub = source.flow.value.hosts.single()
            repeat(63) { wire.advertise(TestSupport.peerKey(), "Origin $it") }
            assertTrue(awaitUntil { session.advertisements.value.size == 63 })
            assertTrue(awaitUntil(15_000) {
                scheduler.runCurrent()
                events.available.size == 64
            })
            val original = paused.snapshot.value.hosts.map { it.hostId }.toSet()
            assertEquals(64, original.size)

            publish(hub, host(c, endpointC, "New direct", HostConnectionPhase.CONNECTED, 1))
            val immediate = paused.snapshot.value.hosts.map { it.hostId }
            assertEquals(64, immediate.size)
            assertTrue(c in immediate)
            val displaced = (original - immediate.toSet()).single()
            assertEquals(63, session.openStreamCount)
            assertTrue(events.lost.isEmpty())

            scheduler.runCurrent()
            assertEquals(displaced, events.lost.single().hostId)
            assertTrue(awaitUntil { session.openStreamCount == 62 })
            assertEquals(immediate, paused.snapshot.value.hosts.map { it.hostId })
        } finally {
            paused.close()
            scheduler.advanceUntilIdle()
        }
    }

    @Test
    fun `saved destinations and relay rosters share 64 slots and pending offers fill vacancies`() {
        val (wire, session) = connectRelay()
        val hub = source.flow.value.hosts.single()
        val keys = List(64) { TestSupport.peerKey() }
        keys.forEachIndexed { index, key -> wire.advertise(key, "Origin $index") }
        fun full() = directory.snapshot.value.hosts.count { it.phase == HostConnectionPhase.CONNECTED } == 64
        assertTrue(awaitUntil(15_000) { session.advertisements.value.size == 64 && session.openStreamCount == 63 && full() })
        val first = directory.snapshot.value.hosts.map { it.hostId }.toSet()
        assertEquals(64, first.size)
        val direct = host(c, endpointC, "New direct", HostConnectionPhase.CONNECTED, 1)
        publish(hub, direct)
        assertTrue(awaitUntil { session.openStreamCount == 62 && full() && events.lost.size == 1 })
        assertEquals(64, directory.snapshot.value.hosts.size)
        assertTrue(events.lost.single().hostId in first)
        publish(hub)
        assertTrue(awaitUntil { session.openStreamCount == 63 && full() })
        assertEquals(64, session.advertisements.value.size)
        // An existing saved alias can switch to a relay without consuming a second slot.
        val alias = keys.first { entry(HostRouteDirectory.relayHostId(it)) != null }
        source.keys[c] = alias.keyId
        publish(hub, direct.copy(phase = HostConnectionPhase.DISCONNECTED, generation = 2))
        assertTrue(awaitUntil { entry(c)?.relay != null && session.openStreamCount == 63 && full() })
        assertNull(entry(HostRouteDirectory.relayHostId(alias)))
    }

    @Test
    fun `sequential relay withdrawals release roster lanes and returning keys get fresh generations`() = runBlocking {
        val (wire, session) = connectRelay()
        val runtime = ClientRuntime(ContentChannelOpener { _, _, _ -> error("unexpected content open") })
        val drain = launch(Dispatchers.Default) { for (event in runtime.events) Unit }
        try {
            // A saved host retains its detached observation and its generation fence.
            val saved = RouteTestWire(keyD).also { wires += it }
            val binding = HostChannelBinding(c, saved.channel, 1L)
            assertEquals(HostAttachResult.Accepted, runtime.attachHost(binding))
            saved.end()
            assertTrue(runtime.detachHost(c))
            assertEquals(HostLanePhase.DETACHED, runtime.hostState(c)?.lane)
            assertIs<HostAttachResult.Refused>(runtime.attachHost(binding))

            var previousGeneration = 0L
            // One continuous hub connection, one live advertisement at a time.
            val keys = listOf(keyC) + List(65) { TestSupport.peerKey() } + keyC
            for (key in keys) {
                val id = HostRouteDirectory.relayHostId(key)
                wire.advertise(key, "Studio")
                assertTrue(awaitUntil { events.available.any { it.hostId == id && it.generation > previousGeneration } })
                val channel = events.available.last { it.hostId == id }
                assertNull(channel.endpoint)
                previousGeneration = channel.generation
                assertEquals(HostAttachResult.Accepted, runtime.attachHost(HostChannelBinding(
                    id, channel.channel, channel.generation, relayOnly = channel.endpoint == null,
                )))
                assertEquals(2, runtime.state.value.hosts.size)
                wire.withdraw(key)
                assertTrue(awaitUntil { events.lost.any { it.hostId == id && it.generation == channel.generation } })
                withTimeout(5_000) { channel.channel.closed.await() }
                assertTrue(runtime.detachHost(id))
                assertNull(runtime.hostState(id))
                assertEquals(listOf(c), runtime.state.value.hosts.map { it.hostId })
                assertTrue(session.advertisements.value.isEmpty())
                assertNull(entry(id))
            }
            assertTrue(!wire.aborted)
        } finally {
            runtime.close()
            drain.join()
        }
    }

    @Test
    fun `a relay-only origin appears under its own identity with no address`() = runBlocking {
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "Studio Mac")
        assertEquals(openText(1, "app", keyC), wire.nextControl())

        val relayId = HostRouteDirectory.relayHostId(keyC)
        assertTrue(awaitUntil { entry(relayId)?.phase == HostConnectionPhase.CONNECTED })
        val shown = entry(relayId)!!
        assertNull(shown.endpoint)
        assertTrue(shown.relayOnly)
        assertEquals("Studio Mac", shown.label)
        assertEquals(HostRelayRoute(b, "Relay B", keyC.fingerprint), shown.relay)
        assertEquals(keyC.fingerprint, shown.peerFingerprint)
        assertEquals(false, shown.autoEligible)

        assertTrue(awaitUntil { events.available.any { it.hostId == relayId } })
        val handoff = events.available.first { it.hostId == relayId }
        assertEquals(shown.generation, handoff.generation)
        assertEquals(keyC, handoff.channel.peerKey)
        assertEquals(PeerAppLane.APP, handoff.channel.lane)
        assertNull(handoff.endpoint)
        // The relay itself is forwarded as an ordinary direct host.
        assertTrue(events.available.any { it.hostId == b && it.generation == HostRouteDirectory.directGeneration(3) })

        // Content rides a relayed stream to the same origin.
        val content = directory.openContentChannel(relayId)
        assertIs<HostContentChannelResult.Opened>(content)
        assertEquals(shown.generation, content.channel.generation)
        assertEquals(openText(3, "content", keyC), wire.nextControl())

        // The projection presents it without an address or saved association.
        val ui = ClientProjection().hosts(directory.snapshot.value, emptyRuntime()).first { it.host.id == relayId }
        assertTrue(ui.relayOnly)
        assertNull(ui.host.saved)
        assertEquals("via Relay B", ui.locatorText)
        assertEquals("Relay B", ui.relay?.viaLabel)

        // Withdrawal of the advertisement removes the host and closes its streams.
        wire.withdraw(keyC)
        assertTrue(awaitUntil { entry(relayId) == null })
        assertTrue(awaitUntil { events.lost.any { it.hostId == relayId && it.generation == shown.generation } })
        val closes = setOf(wire.nextControl(), wire.nextControl())
        assertEquals(setOf("{\"type\":\"close\",\"id\":1}", "{\"type\":\"close\",\"id\":3}"), closes)
    }

    @Test
    fun `a direct connection to the same origin is preferred and the host appears once`() = runBlocking {
        source.keys[c] = keyC.keyId
        publish(host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 5))
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "Studio Mac")
        assertTrue(wire.quiet(300), "no relayed stream while the direct route is connected")
        val hosts = directory.snapshot.value.hosts
        assertEquals(listOf(c, b), hosts.map { it.hostId })
        val shown = entry(c)!!
        assertNull(shown.relay)
        assertEquals(endpointC, shown.endpoint)
        assertEquals(HostRouteDirectory.directGeneration(5), shown.generation)
    }

    @Test
    fun `direct loss falls back to the relay and direct return wins without replay`() = runBlocking {
        source.keys[c] = keyC.keyId
        publish(host(c, endpointC, "Studio", HostConnectionPhase.DISCONNECTED, 6))
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "Studio Mac")
        assertEquals(openText(1, "app", keyC), wire.nextControl())
        assertTrue(awaitUntil { entry(c)?.phase == HostConnectionPhase.CONNECTED })
        val relayed = entry(c)!!
        // Same saved id, name, and address: never a second entry.
        assertEquals("Studio", relayed.label)
        assertEquals(endpointC, relayed.endpoint)
        assertEquals(HostRelayRoute(b, "Relay B", keyC.fingerprint), relayed.relay)
        assertNull(entry(HostRouteDirectory.relayHostId(keyC)))
        assertEquals(2, directory.snapshot.value.hosts.size)
        assertTrue(awaitUntil { events.available.any { it.hostId == c && it.generation == relayed.generation } })

        // The direct route returns: the relayed route is withdrawn first.
        val directWire = RouteTestWire(keyC).also { wires += it }
        publish(host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 7),
            host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3))
        source.emitAvailable(HostAppChannel(c, endpointC, 7, keyC.fingerprint, directWire.channel, null))
        assertTrue(awaitUntil { events.available.any { it.hostId == c && it.generation == HostRouteDirectory.directGeneration(7) } })
        val order = events.log.filter { it.first == c }.map { it.second }
        val lostAt = order.indexOf("lost:${relayed.generation}")
        val directAt = order.indexOf("available:${HostRouteDirectory.directGeneration(7)}")
        assertTrue(lostAt in 0 until directAt, "relay loss precedes direct handoff: $order")
        assertTrue(HostRouteDirectory.directGeneration(7) > relayed.generation)
        assertEquals("{\"type\":\"close\",\"id\":1}", wire.nextControl())
        val now = entry(c)!!
        assertNull(now.relay)
        assertEquals(HostRouteDirectory.directGeneration(7), now.generation)
        // Nothing was re-sent on the relay after the switch.
        assertTrue(wire.quiet())
    }

    @Test
    fun `a direct generation always outranks a relayed one at the same epoch`() {
        assertTrue(HostRouteDirectory.directGeneration(6) > (6L shl HostRouteDirectory.GENERATION_SHIFT) + 1)
        assertTrue(HostRouteDirectory.directGeneration(6) < (7L shl HostRouteDirectory.GENERATION_SHIFT) + 1)
    }

    @Test
    fun `losing the relay withdraws every route it carried`() = runBlocking {
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "C")
        wire.advertise(keyD, "D")
        val relayC = HostRouteDirectory.relayHostId(keyC)
        val relayD = HostRouteDirectory.relayHostId(keyD)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED && entry(relayD)?.phase == HostConnectionPhase.CONNECTED })
        val genC = entry(relayC)!!.generation
        val genD = entry(relayD)!!.generation
        wire.end()
        publish(host(b, endpointB, "Relay B", HostConnectionPhase.DISCONNECTED, 4))
        source.emitLost(HostChannelLost(b, endpointB, 3, HostConnectionReason.CONNECTION_LOST, stale = false))
        assertTrue(awaitUntil { entry(relayC) == null && entry(relayD) == null }, "both routes withdrawn: ${directory.snapshot.value.hosts}")
        // Withdrawal changes the snapshot under the directory lock, but each loss is
        // delivered afterwards, one at a time, from the directory's event queue, and
        // the session end, the route ends, reconciliation and the registry loss can
        // enqueue them in any order. Seeing one loss says nothing about the others:
        // await each one with its exact identity and generation.
        val expected = listOf(relayC to genC, relayD to genD, b to HostRouteDirectory.directGeneration(3))
        for ((id, generation) in expected) {
            assertTrue(
                awaitUntil { events.lost.any { it.hostId == id && it.generation == generation } },
                "loss of $id at generation $generation: ${events.log}",
            )
        }
        // Each route is withdrawn once; nothing is reported twice.
        for ((id, _) in expected) assertEquals(1, events.lost.count { it.hostId == id }, "single loss of $id: ${events.log}")
    }

    @Test
    fun `identical names stay distinct and ids are derived only from the origin key`() = runBlocking {
        source.keys[c] = keyB.keyId // irrelevant saved pin; C saved host is named "Mac"
        publish(host(c, endpointC, "Mac", HostConnectionPhase.DISCONNECTED, 1))
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "Mac")
        wire.advertise(keyD, "Mac")
        val relayC = HostRouteDirectory.relayHostId(keyC)
        val relayD = HostRouteDirectory.relayHostId(keyD)
        assertTrue(awaitUntil { entry(relayC) != null && entry(relayD) != null })
        val labelC = entry(relayC)!!.label
        val labelD = entry(relayD)!!.label
        assertNotEquals(labelC, labelD)
        assertEquals("Mac (${keyC.fingerprint.take(8)})", labelC)
        assertEquals("Mac (${keyD.fingerprint.take(8)})", labelD)
        assertEquals("Mac", entry(c)!!.label)
        assertEquals(HostId.parse("relay-" + keyC.fingerprint), relayC)
        // Labels outside the admitted alphabet stay friendly and valid.
        assertEquals("Rob s Mac", HostRouteDirectory.friendlyLabel("Rob's Mac", keyC.fingerprint))
        assertEquals("Host " + keyC.fingerprint.take(8), HostRouteDirectory.friendlyLabel("☃", keyC.fingerprint))
    }

    @Test
    fun `a refused stream is not retried until the origin is advertised again`() = runBlocking {
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "C")
        assertEquals(openText(1, "app", keyC), wire.nextControl())
        val relayC = HostRouteDirectory.relayHostId(keyC)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        wire.closeStream(1)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.DISCONNECTED })
        assertTrue(awaitUntil { events.lost.any { it.hostId == relayC } })
        assertTrue(wire.quiet(300), "no automatic re-open of a refused route")
        wire.advertise(keyC, "C")
        assertEquals(openText(3, "app", keyC), wire.nextControl())
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
    }

    @Test
    fun `dropping the direct route never removes the independently authorized relay route`() = runBlocking {
        // A->C direct is connected while B also advertises C: one entry, direct.
        source.keys[c] = keyC.keyId
        publish(host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 2))
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "Studio Mac")
        assertTrue(wire.quiet(300))

        // Explicit Disconnect (or C revoking the direct grant) ends only the direct route.
        publish(host(c, endpointC, "Studio", HostConnectionPhase.DISCONNECTED, 3, suppressed = true),
            host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3))
        source.emitLost(HostChannelLost(c, endpointC, 2, HostConnectionReason.NONE, stale = false))
        assertEquals(openText(1, "app", keyC), wire.nextControl())
        assertTrue(awaitUntil { entry(c)?.relay != null && entry(c)?.phase == HostConnectionPhase.CONNECTED })
        publish(host(c, endpointC, "Studio", HostConnectionPhase.ERROR, 4),
            host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3))
        assertTrue(wire.quiet(300), "a refused direct grant does not disturb the relayed route")
        assertTrue(entry(c)?.relay != null)

        // Removing the saved destination forgets the direct association and its pin;
        // the origin stays reachable as a relay-only host under its advertised name.
        source.keys.remove(c)
        publish(host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3))
        val relayC = HostRouteDirectory.relayHostId(keyC)
        // The saved-id route is retired and the relay-only route opened; the close is
        // written asynchronously, so the two controls may arrive in either order.
        assertEquals(
            setOf("{\"type\":\"close\",\"id\":1}", openText(3, "app", keyC)),
            setOf(wire.nextControl(), wire.nextControl()),
        )
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        assertEquals("Studio Mac", entry(relayC)!!.label)
        assertNull(entry(relayC)!!.endpoint)
        assertNull(entry(c))
    }

    @Test
    fun `the relay's own key and a non-connected relay are never routes`() = runBlocking {
        val (wire, _) = connectRelay()
        wire.advertise(keyB, "Relay itself")
        assertTrue(wire.quiet(300))
        assertNull(entry(HostRouteDirectory.relayHostId(keyB)))
        // A relay whose direct route is no longer connected carries nothing.
        publish(host(b, endpointB, "Relay B", HostConnectionPhase.RETRYING, 3))
        wire.advertise(keyC, "C")
        assertTrue(wire.quiet(300))
        assertNull(entry(HostRouteDirectory.relayHostId(keyC)))
    }

    @Test
    fun `backgrounding withdraws relayed routes`() = runBlocking {
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "C")
        val relayC = HostRouteDirectory.relayHostId(keyC)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        wire.nextControl()
        publish(host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3), foreground = false)
        assertTrue(awaitUntil { entry(relayC) == null })
        assertTrue(awaitUntil { events.lost.any { it.hostId == relayC } })
        assertEquals("{\"type\":\"close\",\"id\":1}", wire.nextControl())
    }

    @Test
    fun `a legacy direct host passes through unchanged apart from its generation`() = runBlocking {
        val legacy = RouteTestWire(keyC).also { wires += it }
        publish(host(c, endpointC, "Legacy", HostConnectionPhase.CONNECTED, 9))
        source.emitAvailable(HostAppChannel(c, endpointC, 9, keyC.fingerprint, legacy.channel, null))
        assertTrue(awaitUntil { events.available.any { it.hostId == c } })
        val handoff = events.available.first { it.hostId == c }
        assertTrue(handoff.channel === legacy.channel)
        assertEquals(HostRouteDirectory.directGeneration(9), handoff.generation)
        assertEquals(HostRouteDirectory.directGeneration(9), entry(c)!!.generation)
        assertNull(entry(c)!!.relay)

        source.contentChannel = legacy.channel
        val content = directory.openContentChannel(c)
        assertIs<HostContentChannelResult.Opened>(content)
        assertEquals(HostRouteDirectory.directGeneration(9), content.channel.generation)
        assertEquals(1, source.contentOpens)

        source.emitLost(HostChannelLost(c, endpointC, 9, HostConnectionReason.CONNECTION_LOST, stale = false))
        assertTrue(awaitUntil { events.lost.any { it.hostId == c && it.generation == HostRouteDirectory.directGeneration(9) } })
        // Everything else in the snapshot is the registry's own.
        val merged = directory.snapshot.value
        assertEquals(source.flow.value.foreground, merged.foreground)
        assertEquals(source.flow.value.viewerRemoteInputEnabled, merged.viewerRemoteInputEnabled)
    }

    @Test
    fun `direct Disconnect while relayed keeps the host usable and Connect restores direct without duplication`() = runBlocking {
        source.keys[c] = keyC.keyId
        publish(host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 2))
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "Studio Mac")
        assertTrue(wire.quiet(300))
        val direct = ClientProjection().hosts(directory.snapshot.value, emptyRuntime()).single { it.host.id == c }
        assertTrue(direct.directConnected)

        // Disconnect C directly: the relayed route keeps it reachable, but the direct
        // controls follow the direct state, so Connect is offered again.
        publish(host(c, endpointC, "Studio", HostConnectionPhase.DISCONNECTED, 3, suppressed = true),
            host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3))
        source.emitLost(HostChannelLost(c, endpointC, 2, HostConnectionReason.NONE, stale = false))
        assertEquals(openText(1, "app", keyC), wire.nextControl())
        assertTrue(awaitUntil { entry(c)?.relay != null && entry(c)?.phase == HostConnectionPhase.CONNECTED })
        assertEquals(HostConnectionPhase.DISCONNECTED, entry(c)!!.directPhase)
        assertTrue(entry(c)!!.restoreReachable)
        val relayed = ClientProjection().hosts(directory.snapshot.value, emptyRuntime()).filter { it.host.id == c }.single()
        assertEquals(HostConnectionState.CONNECTED, relayed.connection)
        assertEquals(HostConnectionState.DISCONNECTED, relayed.directConnection)
        assertTrue(!relayed.directConnected, "Connect is enabled and Disconnect hidden while only relayed")
        assertEquals(endpointC, relayed.host.endpoint)

        // Connect: the direct route returns and replaces the relayed one in place.
        val directWire = RouteTestWire(keyC).also { wires += it }
        publish(host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 4),
            host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3))
        source.emitAvailable(HostAppChannel(c, endpointC, 4, keyC.fingerprint, directWire.channel, null))
        assertEquals("{\"type\":\"close\",\"id\":1}", wire.nextControl())
        assertTrue(awaitUntil { entry(c)?.relay == null })
        val restored = ClientProjection().hosts(directory.snapshot.value, emptyRuntime())
        assertEquals(1, restored.count { it.host.id == c })
        assertNull(restored.firstOrNull { it.host.id == HostRouteDirectory.relayHostId(keyC) })
        assertTrue(restored.single { it.host.id == c }.directConnected)
        assertNull(entry(c)!!.directPhase)
        assertEquals(HostRouteDirectory.directGeneration(4), entry(c)!!.generation)
    }

    @Test
    fun `a connected alias of the same pinned origin suppresses the relay for every alias`() = runBlocking {
        val alias = HostId.parse("saved-c2")
        source.keys[c] = keyC.keyId
        source.keys[alias] = keyC.keyId
        publish(host(c, endpointC, "Studio", HostConnectionPhase.DISCONNECTED, 2),
            host(alias, Endpoint("c2.invalid", 8443), "Studio LAN", HostConnectionPhase.CONNECTED, 5))
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "Studio Mac")
        assertTrue(wire.quiet(300), "the origin is already reachable directly through its second alias")
        assertNull(entry(c)!!.relay)
        assertNull(entry(alias)!!.relay)
        assertEquals(HostConnectionPhase.DISCONNECTED, entry(c)!!.phase)
        assertNull(entry(HostRouteDirectory.relayHostId(keyC)))

        // When that alias drops, exactly one relayed route serves the origin.
        publish(host(c, endpointC, "Studio", HostConnectionPhase.DISCONNECTED, 2),
            host(alias, Endpoint("c2.invalid", 8443), "Studio LAN", HostConnectionPhase.DISCONNECTED, 6),
            host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3))
        assertEquals(openText(1, "app", keyC), wire.nextControl())
        assertTrue(awaitUntil { directory.snapshot.value.hosts.count { it.relay != null } == 1 })
        assertTrue(wire.quiet(300))
    }

    @Test
    fun `a back-to-back remove and add retires the old streams and opens a fresh generation`() = runBlocking {
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "C")
        assertEquals(openText(1, "app", keyC), wire.nextControl())
        val relayC = HostRouteDirectory.relayHostId(keyC)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        val old = entry(relayC)!!.generation
        val content = directory.openContentChannel(relayC)
        assertIs<HostContentChannelResult.Opened>(content)
        assertEquals(openText(3, "content", keyC), wire.nextControl())

        // No reconcile may observe the gap between the two control objects.
        wire.withdraw(keyC)
        wire.advertise(keyC, "C")
        assertEquals(
            setOf("{\"type\":\"close\",\"id\":1}", "{\"type\":\"close\",\"id\":3}", openText(5, "app", keyC)),
            setOf(wire.nextControl(), wire.nextControl(), wire.nextControl()),
        )
        withTimeout(5_000) { content.channel.channel.closed.await() }
        assertTrue(awaitUntil { events.lost.any { it.hostId == relayC && it.generation == old } })
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED && entry(relayC)!!.generation > old })
        val fresh = entry(relayC)!!.generation
        assertTrue(awaitUntil { events.available.any { it.hostId == relayC && it.generation == fresh } })
        assertTrue(wire.quiet(300))
    }

    @Test
    fun `an older direct handoff delivered late never replaces the newer relay session`() = runBlocking {
        val (oldWire, oldSession) = connectRelay(generation = 3)
        // The relay reconnects: the registry publishes generation 4 and hands it off.
        val newWire = RouteTestWire(keyB).also { wires += it }
        val newSession = RouteTestWire.session(newWire)
        newWire.nextControl()
        publish(host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 4))
        source.emitAvailable(HostAppChannel(b, endpointB, 4, keyB.fingerprint, newSession.roster, newSession))
        // The generation-3 handoff arrives after it.
        source.emitAvailable(HostAppChannel(b, endpointB, 3, keyB.fingerprint, oldSession.roster, oldSession))

        newWire.advertise(keyC, "C")
        assertEquals(openText(1, "app", keyC), newWire.nextControl())
        val relayC = HostRouteDirectory.relayHostId(keyC)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        oldWire.advertise(keyD, "D")
        assertTrue(oldWire.quiet(300), "the stale session carries nothing")
        assertNull(entry(HostRouteDirectory.relayHostId(keyD)))
        // Both handoffs are still forwarded for the consumer's own generation fence.
        assertTrue(awaitUntil { events.available.count { it.hostId == b } == 3 })
    }

    @Test
    fun `an established relay-only host is restore-reachable again after background and return`() = runBlocking {
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "C")
        assertEquals(openText(1, "app", keyC), wire.nextControl())
        val relayC = HostRouteDirectory.relayHostId(keyC)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        val before = entry(relayC)!!
        assertTrue(before.restoreReachable)
        assertTrue(!before.previouslyConnected, "relay-only entries have no saved history")

        publish(host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3), foreground = false)
        assertEquals("{\"type\":\"close\",\"id\":1}", wire.nextControl())
        assertTrue(awaitUntil { entry(relayC) == null })
        assertTrue(awaitUntil { events.lost.any { it.hostId == relayC && it.generation == before.generation } })

        publish(host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3), foreground = true)
        // A fresh stream, never a replay of anything sent on the old one.
        assertEquals(openText(3, "app", keyC), wire.nextControl())
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        val after = entry(relayC)!!
        assertTrue(after.generation > before.generation)
        assertTrue(after.restoreReachable)
        assertTrue(awaitUntil { events.available.any { it.hostId == relayC && it.generation == after.generation } })
        assertTrue(wire.quiet(300))
    }

    @Test
    fun `restore reachability admits relayed routes and keeps the direct history rule`() {
        val base = host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 1)
        val route = HostRelayRoute(b, "Relay B", keyC.fingerprint)
        assertTrue(base.restoreReachable)
        assertTrue(!base.copy(reconnectSuppressed = true).restoreReachable)
        assertTrue(!base.copy(previouslyConnected = false).restoreReachable)
        assertTrue(base.copy(reconnectSuppressed = true, relay = route).restoreReachable)
        assertTrue(base.copy(endpoint = null, previouslyConnected = false, relay = route).restoreReachable)
        assertTrue(!base.copy(phase = HostConnectionPhase.DISCONNECTED, relay = route).restoreReachable)
        assertTrue(!base.copy(phase = HostConnectionPhase.RETRYING).restoreReachable)
    }

    @Test
    fun `a coordinator reconnect never inherits the old connection's refusals`() = runBlocking {
        val (oldWire, _) = connectRelay(generation = 3)
        oldWire.advertise(keyC, "C")
        assertEquals(openText(1, "app", keyC), oldWire.nextControl())
        val relayC = HostRouteDirectory.relayHostId(keyC)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        // The old coordinator refuses C's first advertisement.
        oldWire.closeStream(1)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.DISCONNECTED })

        // The new connection is handed off before the old one's loss arrives, and its
        // advertisement sequences restart: C is again its first advertisement.
        val newWire = RouteTestWire(keyB).also { wires += it }
        val newSession = RouteTestWire.session(newWire)
        newWire.nextControl()
        publish(host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 4))
        source.emitAvailable(HostAppChannel(b, endpointB, 4, keyB.fingerprint, newSession.roster, newSession))
        newWire.advertise(keyC, "C")
        assertEquals(openText(1, "app", keyC), newWire.nextControl())
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        oldWire.end()
        source.emitLost(HostChannelLost(b, endpointB, 3, HostConnectionReason.CONNECTION_LOST, stale = true))
        assertTrue(oldWire.quiet(300))
        assertTrue(entry(relayC)?.phase == HostConnectionPhase.CONNECTED)
    }

    @Test
    fun `two connected aliases of one origin present one owner and keep both addresses manageable`() = runBlocking {
        val alias = HostId.parse("saved-c2")
        source.keys[c] = keyC.keyId
        source.keys[alias] = keyC.keyId
        publish(host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 2),
            host(alias, Endpoint("c2.invalid", 8443), "Studio LAN", HostConnectionPhase.CONNECTED, 5))
        val merged = directory.snapshot.value
        assertEquals(listOf(true, false), merged.hosts.map { it.preferredOwner })
        // Both lanes report the same owner's roster.
        val runtime = emptyRuntime().copy(hosts = listOf(
            rosterLane(c, merged.hosts[0].generation, "row-1"),
            rosterLane(alias, merged.hosts[1].generation, "row-1"),
        ))
        val owned = ClientProjection().ownedHosts(merged, runtime)
        assertEquals(listOf(c), owned.owners.map { it.host.id })
        assertEquals(listOf(alias), owned.secondary.map { it.host.id })
        assertEquals(listOf(c, alias), owned.all.map { it.host.id })
        val ui = ClientUiState(hostStates = owned.owners, secondaryAssociations = owned.secondary)
        assertEquals(listOf(c to "row-1"), ui.sessions.map { it.hostId to it.metadata.id })
        assertTrue(ui.emptyHosts.none { it.host.host.id == alias })
        // Hosts-screen management still resolves the secondary address.
        assertEquals(Endpoint("c2.invalid", 8443), ui.associationState(alias)?.host?.endpoint)
        assertNull(ui.hostState(alias))
    }

    @Test
    fun `a relayed alias yields ownership to a direct alias without a stale duplicate`() = runBlocking {
        val alias = HostId.parse("saved-c2")
        val aliasEndpoint = Endpoint("c2.invalid", 8443)
        source.keys[c] = keyC.keyId
        source.keys[alias] = keyC.keyId
        publish(host(c, endpointC, "Studio", HostConnectionPhase.DISCONNECTED, 2),
            host(alias, aliasEndpoint, "Studio LAN", HostConnectionPhase.DISCONNECTED, 5))
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "Studio Mac")
        assertEquals(openText(1, "app", keyC), wire.nextControl())
        assertTrue(awaitUntil { entry(c)?.relay != null })
        val relayedGeneration = entry(c)!!.generation
        val projection = ClientProjection()
        val relayedLane = rosterLane(c, relayedGeneration, "row-1")
        val first = projection.ownedHosts(directory.snapshot.value, emptyRuntime().copy(hosts = listOf(relayedLane)))
        assertEquals(listOf(c, b), first.owners.map { it.host.id })
        assertEquals(listOf(alias), first.secondary.map { it.host.id })
        assertEquals(listOf(c to "row-1"), ClientUiState(hostStates = first.owners).sessions.map { it.hostId to it.metadata.id })

        // The second alias connects directly: it becomes the owner, the relay is withdrawn.
        publish(host(c, endpointC, "Studio", HostConnectionPhase.DISCONNECTED, 2),
            host(alias, aliasEndpoint, "Studio LAN", HostConnectionPhase.CONNECTED, 6),
            host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3))
        assertEquals("{\"type\":\"close\",\"id\":1}", wire.nextControl())
        assertTrue(awaitUntil { entry(c)?.relay == null })
        val merged = directory.snapshot.value
        val directLane = rosterLane(alias, merged.hosts.first { it.hostId == alias }.generation, "row-1")
        // The relayed lane is retained by the projection as a stale copy of the same rows.
        val second = projection.ownedHosts(merged, emptyRuntime().copy(hosts = listOf(relayedLane, directLane)))
        assertEquals(listOf(alias, b), second.owners.map { it.host.id })
        assertEquals(listOf(c), second.secondary.map { it.host.id })
        val ui = ClientUiState(hostStates = second.owners, secondaryAssociations = second.secondary)
        assertEquals(listOf(alias to "row-1"), ui.sessions.map { it.hostId to it.metadata.id })
        assertTrue(ui.sessions.none { it.stale })
        assertEquals(endpointC, ui.associationState(c)?.host?.endpoint)
        assertTrue(wire.quiet(300))
    }

    @Test
    fun `connecting an earlier alias demotes the later alias's terminal host while its socket stays attached`() = runBlocking {
        val alias = HostId.parse("saved-c2")
        val aliasEndpoint = Endpoint("c2.invalid", 8443)
        source.keys[c] = keyC.keyId
        source.keys[alias] = keyC.keyId
        // The later-saved alias holds the terminal over its own direct connection.
        publish(host(c, endpointC, "Studio", HostConnectionPhase.DISCONNECTED, 2),
            host(alias, aliasEndpoint, "Studio LAN", HostConnectionPhase.CONNECTED, 5))
        val before = directory.snapshot.value
        assertTrue(before.ownsOrigin(alias))
        assertEquals(emptyList(), before.demotedAliases(listOf(alias)))

        // The earlier-saved alias connects: it owns the origin from now on.
        publish(host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 3),
            host(alias, aliasEndpoint, "Studio LAN", HostConnectionPhase.CONNECTED, 5))
        val after = directory.snapshot.value
        assertEquals(HostConnectionPhase.CONNECTED, after.hosts.first { it.hostId == alias }.phase,
            "the demoted alias's direct socket is still attached")
        assertTrue(!after.ownsOrigin(alias), "no input, pending open, or restore for the demoted alias")
        assertTrue(after.ownsOrigin(c))
        val relayOnly = HostRouteDirectory.relayHostId(keyD)
        // Selection, pending navigation, and established restore all name the old alias.
        assertEquals(listOf(alias), after.demotedAliases(listOf(alias, alias, c, relayOnly)))
        // Unaliased, relay-only, and unknown ids are never demoted by this rule.
        assertEquals(emptyList(), after.demotedAliases(listOf(c, relayOnly, HostId.parse("unknown"))))
        assertTrue(!after.ownsOrigin(HostId.parse("unknown")))
    }

    @Test
    fun `host management admits secondary saved aliases but never relay-only origins`() = runBlocking {
        val alias = HostId.parse("saved-c2")
        val aliasEndpoint = Endpoint("c2.invalid", 8443)
        source.keys[c] = keyC.keyId
        source.keys[alias] = keyC.keyId
        publish(host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 2),
            host(alias, aliasEndpoint, "Studio LAN", HostConnectionPhase.DISCONNECTED, 5))
        val (wire, _) = connectRelay()
        wire.advertise(keyD, "Laptop")
        val relayD = HostRouteDirectory.relayHostId(keyD)
        assertTrue(awaitUntil { entry(relayD)?.phase == HostConnectionPhase.CONNECTED })

        fun frame(): ClientUiState {
            val owned = ClientProjection().ownedHosts(directory.snapshot.value, emptyRuntime())
            return ClientUiState(hostStates = owned.owners, secondaryAssociations = owned.secondary)
        }
        val drawn = frame()
        assertNull(drawn.hostState(alias), "the secondary alias owns nothing")
        // Connect, Disconnect, Edit address, and permission taps on the secondary alias.
        assertTrue(frame().admitsHostManagement(drawn, alias))
        assertTrue(frame().managesSavedHost(alias))
        assertTrue(frame().admitsHostManagement(drawn, c))
        assertTrue(frame().admitsHostManagement(drawn, b))
        // A relay-only origin is drawn and owned, but has no saved address to manage.
        assertTrue(drawn.hostState(relayD) != null)
        assertTrue(!frame().admitsHostManagement(drawn, relayD))
        assertTrue(!frame().managesSavedHost(relayD))
        // The drawn identity must still hold: a changed address retires the tap.
        publish(host(c, endpointC, "Studio", HostConnectionPhase.CONNECTED, 2),
            host(alias, Endpoint("c3.invalid", 8443), "Studio LAN", HostConnectionPhase.DISCONNECTED, 6),
            host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3))
        assertTrue(!frame().admitsHostManagement(drawn, alias))
        assertTrue(!frame().admitsHostManagement(drawn, HostId.parse("unknown")))
    }

    @Test
    fun `an open stalled in the relay's writer never delays withdrawing another route`() = runBlocking {
        val (wire, _) = connectRelay()
        wire.advertise(keyC, "C")
        assertEquals(openText(1, "app", keyC), wire.nextControl())
        val relayC = HostRouteDirectory.relayHostId(keyC)
        val relayD = HostRouteDirectory.relayHostId(keyD)
        assertTrue(awaitUntil { entry(relayC)?.phase == HostConnectionPhase.CONNECTED })
        assertTrue(awaitUntil { events.available.any { it.hostId == relayC } })
        val streamC = events.available.first { it.hostId == relayC }.channel
        val genC = entry(relayC)!!.generation

        // D's open is held in the writer; C is withdrawn meanwhile.
        val gate = CompletableDeferred<Unit>()
        wire.writerGate = gate
        wire.advertise(keyD, "D")
        assertTrue(awaitUntil { wire.held.get() == 1 })
        wire.withdraw(keyC)
        assertTrue(awaitUntil { entry(relayC) == null }, "C is retired while D's open is still queued")
        assertTrue(awaitUntil { events.lost.any { it.hostId == relayC && it.generation == genC } })
        withTimeout(5_000) { streamC.closed.await() }
        assertEquals(HostConnectionPhase.CONNECTING, entry(relayD)?.phase)
        assertTrue(!gate.isCompleted)

        // Releasing the writer completes D's open and C's close; nothing else.
        wire.writerGate = null
        gate.complete(Unit)
        assertEquals(
            setOf(openText(3, "app", keyD), "{\"type\":\"close\",\"id\":1}"),
            setOf(wire.nextControl(), wire.nextControl()),
        )
        assertTrue(awaitUntil { entry(relayD)?.phase == HostConnectionPhase.CONNECTED })
        assertTrue(wire.quiet(300))
    }

    @Test
    fun `a withdrawal racing a written open's completion is still published`() = runBlocking {
        // The directory runs on a paused dispatcher; the relay session reads on its own.
        val scheduler = TestCoroutineScheduler()
        val local = FakeSource()
        val recorder = Recorder()
        val paused = HostRouteDirectory(local, StandardTestDispatcher(scheduler))
        paused.addListener(recorder)
        paused.start()
        scheduler.runCurrent()
        val wire = RouteTestWire(keyB).also { wires += it }
        try {
            val session = RouteTestWire.session(wire)
            wire.nextControl()
            local.keys[b] = keyB.keyId
            local.flow.value = local.flow.value.copy(generation = 2,
                hosts = listOf(host(b, endpointB, "Relay B", HostConnectionPhase.CONNECTED, 3)))
            local.emitAvailable(HostAppChannel(b, endpointB, 3, keyB.fingerprint, session.roster, session))
            scheduler.runCurrent()
            val relayC = HostRouteDirectory.relayHostId(keyC)
            fun shown() = paused.snapshot.value.hosts.firstOrNull { it.hostId == relayC }

            // C's open is written, but its sender has not resumed yet.
            val afterWrite = CompletableDeferred<Unit>()
            wire.afterWriteGate = afterWrite
            wire.advertise(keyC, "C")
            assertTrue(awaitUntil { keyC.keyId in session.advertisements.value })
            scheduler.runCurrent()
            assertEquals(openText(1, "app", keyC), wire.nextControl())
            assertEquals(HostConnectionPhase.CONNECTING, shown()?.phase)

            // Release the open's completion first, then deliver the remove; both wait
            // on the paused dispatcher, the open's continuation ahead of the reconcile.
            wire.afterWriteGate = null
            afterWrite.complete(Unit)
            wire.withdraw(keyC)
            assertTrue(awaitUntil { keyC.keyId !in session.advertisements.value })
            scheduler.advanceUntilIdle()

            // With no further registry or advertisement change, C is gone and nothing
            // was handed off; the written stream is closed rather than kept.
            assertNull(shown(), "the withdrawal is published, not left Connecting")
            assertTrue(recorder.available.none { it.hostId == relayC })
            assertEquals("{\"type\":\"close\",\"id\":1}", wire.nextControl())
            assertTrue(wire.quiet(300))
        } finally {
            paused.close()
            scheduler.advanceUntilIdle()
        }
    }

    // ---------------------------------------------------------------- fakes

    /** One attached, subscribed roster lane reporting a CURRENT snapshot of [rowIds]. */
    private fun rosterLane(hostId: HostId, generation: Long, vararg rowIds: String): HostRuntimeState {
        val empty = RosterClientEndpoint(hostId.value, generation, clock = { 0 }, idFactory = { "id" }).state()
        val rows = rowIds.map { id ->
            requireNotNull(RosterMetadataRow.parse(Json.parseToJsonElement(
                """{"id":"$id","rosterSlotId":"slot-$id","label":"Row $id","workspace":"/srv/owner/work-$id",""" +
                    """"lifecycle":"alive","hasLiveProcess":true,"busy":false,"pendingInput":false,""" +
                    """"inputSurface":false,"activity":["Ready"],"nativeSession":null,""" +
                    """"backgroundTasks":null,"backgroundShells":null,"activeTasks":null,"activeShells":null}""",
            )))
        }
        return HostRuntimeState(hostId, generation, HostLanePhase.ATTACHED, empty.copy(
            phase = RosterClientPhase.SUBSCRIBED,
            projection = RosterProjection(RosterProjectionState.CURRENT, rows, "run-1", 4, "subscription-opaque", null),
        ))
    }

    private fun emptyRuntime() = ClientRuntimeState(
        hosts = emptyList(),
        selection = null,
        pendingSelection = null,
        rememberedTarget = null,
        restoreArmed = false,
        visibility = VisibilitySnapshot(appForeground = true, terminalInputCovered = true),
        viewport = null,
        inputPolicy = ContentInputPolicy(false, 0),
        terminalInputAdmissionOpen = false,
        closed = false,
    )

    private class Recorder : HostConnectionListener {
        val available = CopyOnWriteArrayList<HostAppChannel>()
        val lost = CopyOnWriteArrayList<HostChannelLost>()
        val log = CopyOnWriteArrayList<Pair<HostId, String>>()

        override fun onAppChannelAvailable(channel: HostAppChannel) {
            available += channel
            log += channel.hostId to "available:${channel.generation}"
        }

        override fun onChannelLost(lost: HostChannelLost) {
            this.lost += lost
            log += lost.hostId to "lost:${lost.generation}"
        }
    }

    private class FakeSource : DirectHostSource {
        val flow = MutableStateFlow(
            ConnectionRegistrySnapshot(
                generation = 1,
                settingsGeneration = 1,
                foreground = true,
                autoReconnectEnabled = false,
                viewerRemoteInputEnabled = true,
                identity = DeviceIdentityObservation.NeverInitialized,
                storage = StorageObservation(StorageHandleState(true), StorageHandleState(true)),
                hosts = emptyList(),
                pendingConsents = emptyList(),
                notice = null,
            ),
        )
        val listeners = CopyOnWriteArrayList<HostConnectionListener>()
        val keys = ConcurrentHashMap<HostId, String>()

        @Volatile
        var contentChannel: io.github.rfairburn.pireviewgate.core.transport.PeerByteChannel? = null

        @Volatile
        var contentOpens = 0

        override val snapshot: StateFlow<ConnectionRegistrySnapshot> get() = flow
        override fun addListener(listener: HostConnectionListener) { listeners += listener }
        override fun removeListener(listener: HostConnectionListener) { listeners -= listener }
        override fun rememberedKeyId(hostId: HostId): String? = keys[hostId]

        override suspend fun openContentChannel(hostId: HostId): HostContentChannelResult {
            contentOpens += 1
            val host = flow.value.hosts.firstOrNull { it.hostId == hostId }
            val channel = contentChannel
            return if (host == null || channel == null) {
                HostContentChannelResult.Refused(HostCommandRefusal.NOT_CONNECTED)
            } else {
                HostContentChannelResult.Opened(HostContentChannel(hostId, host.endpoint, host.generation, "fp", channel))
            }
        }

        fun emitAvailable(channel: HostAppChannel) = listeners.forEach { it.onAppChannelAvailable(channel) }
        fun emitLost(lost: HostChannelLost) = listeners.forEach { it.onChannelLost(lost) }
    }
}
