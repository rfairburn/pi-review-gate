package io.github.rfairburn.pireviewgate.core.transport

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The viewer half of the multiplexed routes transport: the agreed wire, exactly.
 */
class PeerRouteSessionTest {

    private fun openText(id: Long, lane: String, key: PeerKey) =
        "{\"type\":\"open\",\"id\":$id,\"lane\":\"$lane\",\"target\":\"${key.keyId}\",\"forwarded\":false}"

    private fun awaitUntil(timeoutMs: Long = 5_000, condition: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(5)
        }
        return condition()
    }

    @Test
    fun `control objects encode exactly the agreed shapes`() {
        val key = TestSupport.peerKey()
        assertEquals(
            "{\"type\":\"hello\",\"label\":\"Android\",\"bidirectional\":false,\"reverse\":false,\"allowRelay\":false}",
            String(RouteControl.encode(RouteControl.Hello(PeerRouteHello.VIEWER)), Charsets.UTF_8),
        )
        assertEquals(
            "{\"type\":\"open\",\"id\":1,\"lane\":\"app\",\"target\":\"${key.keyId}\",\"forwarded\":false}",
            String(RouteControl.encode(RouteControl.Open(1, PeerAppLane.APP, key.keyId, false)), Charsets.UTF_8),
        )
        assertEquals(
            "{\"type\":\"open\",\"id\":3,\"lane\":\"content\",\"target\":\"\",\"forwarded\":true}",
            String(RouteControl.encode(RouteControl.Open(3, PeerAppLane.CONTENT, "", true)), Charsets.UTF_8),
        )
        assertEquals("{\"type\":\"close\",\"id\":7}", String(RouteControl.encode(RouteControl.Close(7)), Charsets.UTF_8))
        assertEquals(
            "{\"type\":\"add\",\"keyId\":\"${key.keyId}\",\"label\":\"C\"}",
            String(RouteControl.encode(RouteControl.Add(key.keyId, "C")), Charsets.UTF_8),
        )
        assertEquals(
            "{\"type\":\"remove\",\"keyId\":\"${key.keyId}\"}",
            String(RouteControl.encode(RouteControl.Remove(key.keyId)), Charsets.UTF_8),
        )
    }

    @Test
    fun `control decoding admits only exact objects`() {
        val key = TestSupport.peerKey().keyId
        fun decode(text: String) = RouteControl.decode(text.toByteArray(Charsets.UTF_8))
        assertEquals(RouteControl.Add(key, "C host"), decode("{\"type\":\"add\",\"keyId\":\"$key\",\"label\":\"C host\"}"))
        assertEquals(RouteControl.Close(4), decode("{\"type\":\"close\",\"id\":4}"))
        assertEquals(
            RouteControl.Open(2, PeerAppLane.CONTENT, "", false),
            decode("{\"type\":\"open\",\"id\":2,\"lane\":\"content\",\"target\":\"\",\"forwarded\":false}"),
        )
        // Extra or missing members, wrong types, and out-of-range ids are not exact.
        assertNull(decode("{\"type\":\"add\",\"keyId\":\"$key\",\"label\":\"C\",\"extra\":1}"))
        assertNull(decode("{\"type\":\"add\",\"keyId\":\"$key\"}"))
        assertNull(decode("{\"type\":\"close\",\"id\":\"4\"}"))
        assertNull(decode("{\"type\":\"close\",\"id\":4.0}"))
        assertNull(decode("{\"type\":\"close\",\"id\":0}"))
        assertNull(decode("{\"type\":\"close\",\"id\":4294967295}"))
        assertNull(decode("{\"type\":\"close\",\"id\":-2}"))
        assertNull(decode("{\"type\":\"hello\",\"label\":\"B\",\"bidirectional\":\"false\",\"reverse\":false,\"allowRelay\":false}"))
        assertNull(decode("{\"type\":\"open\",\"id\":2,\"lane\":\"metadata\",\"target\":\"\",\"forwarded\":false}"))
        assertNull(decode("{\"type\":\"open\",\"id\":2,\"lane\":\"app\",\"target\":\"not a key\",\"forwarded\":false}"))
        assertNull(decode("{\"type\":\"future\"}"))
        assertNull(decode("[]"))
        assertNull(RouteControl.decode(byteArrayOf(0xC3.toByte(), 0x28)))
    }

    @Test
    fun `hello precedes every roster byte and the roster payload is unmodified on stream zero`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        assertEquals(
            "{\"type\":\"hello\",\"label\":\"Android\",\"bidirectional\":false,\"reverse\":false,\"allowRelay\":false}",
            wire.nextControl(),
        )
        val payload = byteArrayOf(0, 1, 2, 3, 0xFF.toByte())
        session.roster.send(payload)
        val (id, written) = wire.next()
        assertEquals(ROUTE_ROSTER_STREAM_ID, id)
        assertContentEquals(payload, written)

        wire.fromCoordinator(ROUTE_ROSTER_STREAM_ID, byteArrayOf(9, 8, 7))
        assertContentEquals(byteArrayOf(9, 8, 7), withTimeout(5_000) { session.roster.receive() })
        assertEquals(PeerAppLane.APP, session.roster.lane)
        assertEquals(wire.peerKey, session.roster.peerKey)
    }

    @Test
    fun `at the 64 origin bound updates are allowed but overflow retires the session`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val keys = List(64) { TestSupport.peerKey() }
        keys.forEachIndexed { index, key -> wire.advertise(key, "Host $index") }
        assertTrue(awaitUntil { session.advertisements.value.size == 64 })
        val first = keys.first()
        val lifetime = session.advertisements.value.getValue(first.keyId).lifetime
        wire.advertise(first, "Updated")
        assertTrue(awaitUntil { session.advertisements.value[first.keyId]?.label == "Updated" })
        assertEquals(lifetime, session.advertisements.value.getValue(first.keyId).lifetime)
        val stream = session.open(PeerAppLane.APP, first.keyId)
        wire.advertise(TestSupport.peerKey(), "Overflow")
        assertTrue(awaitUntil { wire.aborted && session.roster.closed.isCompleted && stream.closed.isCompleted })
        assertTrue(session.advertisements.value.isEmpty())
    }

    @Test
    fun `advertisements are published, replaced, withdrawn, and cleared on loss`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        val d = TestSupport.peerKey()
        wire.control("{\"type\":\"hello\",\"label\":\"Coordinator\",\"bidirectional\":true,\"reverse\":false,\"allowRelay\":true}")
        wire.advertise(c, "C")
        wire.advertise(d, "D")
        assertTrue(awaitUntil { session.advertisements.value.size == 2 })
        assertEquals("Coordinator", session.remoteHello.value?.label)
        val first = session.advertisements.value.getValue(c.keyId).sequence
        wire.advertise(c, "C renamed")
        assertTrue(awaitUntil { session.advertisements.value[c.keyId]?.label == "C renamed" })
        assertTrue(session.advertisements.value.getValue(c.keyId).sequence > first)
        wire.withdraw(d)
        assertTrue(awaitUntil { session.advertisements.value.keys == setOf(c.keyId) })
        wire.end()
        assertTrue(awaitUntil { session.advertisements.value.isEmpty() })
    }

    @Test
    fun `relayed streams use strictly increasing odd ids and open precedes payload`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        wire.advertise(c, "C")
        assertTrue(awaitUntil { c.keyId in session.advertisements.value })

        val app = session.open(PeerAppLane.APP, c.keyId)
        assertEquals("{\"type\":\"open\",\"id\":1,\"lane\":\"app\",\"target\":\"${c.keyId}\",\"forwarded\":false}", wire.nextControl())
        app.send(byteArrayOf(42))
        val (appId, appPayload) = wire.next()
        assertEquals(1L, appId)
        assertContentEquals(byteArrayOf(42), appPayload)
        assertEquals(c, app.peerKey)
        assertEquals("C", app.label)

        val content = session.open(PeerAppLane.CONTENT, c.keyId)
        assertEquals("{\"type\":\"open\",\"id\":3,\"lane\":\"content\",\"target\":\"${c.keyId}\",\"forwarded\":false}", wire.nextControl())
        assertEquals(PeerAppLane.CONTENT, content.lane)

        wire.fromCoordinator(3, byteArrayOf(5, 5))
        assertContentEquals(byteArrayOf(5, 5), withTimeout(5_000) { content.receive() })

        // A locally closed stream tells the coordinator and later payloads are dropped.
        content.close()
        assertEquals("{\"type\":\"close\",\"id\":3}", wire.nextControl())
        wire.fromCoordinator(3, byteArrayOf(1))
        assertNull(withTimeout(5_000) { content.receive() })
        assertFailsWith<PeerTransportException> { content.send(byteArrayOf(1)) }
        assertTrue(!wire.aborted)

        val next = session.open(PeerAppLane.APP, c.keyId)
        assertTrue(wire.nextControl().contains("\"id\":5,"))
        next.close()
    }

    @Test
    fun `racing opens reach the writer in strictly increasing id order`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        wire.advertise(c, "C")
        assertTrue(awaitUntil { c.keyId in session.advertisements.value })
        // The first open's submission is deliberately delayed inside the writer's
        // admission check; the second open must not overtake it on the wire.
        val entered = java.util.concurrent.CountDownLatch(1)
        val slow = object : PeerSendGuard {
            private val first = java.util.concurrent.atomic.AtomicBoolean(true)
            override fun allows(): Boolean {
                if (first.getAndSet(false)) {
                    entered.countDown()
                    Thread.sleep(300)
                }
                return true
            }
        }
        val app = async(Dispatchers.IO) { session.open(PeerAppLane.APP, c.keyId, slow) }
        assertTrue(entered.await(5, java.util.concurrent.TimeUnit.SECONDS))
        val content = async(Dispatchers.IO) { session.open(PeerAppLane.CONTENT, c.keyId) }
        app.await()
        content.await()
        assertEquals(openText(1, "app", c), wire.nextControl())
        assertEquals(openText(3, "content", c), wire.nextControl())
        assertTrue(!wire.aborted)
    }

    @Test
    fun `a remove then add starts a new advertisement lifetime but a label update does not`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        wire.advertise(c, "C")
        assertTrue(awaitUntil { c.keyId in session.advertisements.value })
        val first = session.advertisements.value.getValue(c.keyId)
        wire.advertise(c, "C renamed")
        assertTrue(awaitUntil { session.advertisements.value[c.keyId]?.label == "C renamed" })
        assertEquals(first.lifetime, session.advertisements.value.getValue(c.keyId).lifetime)
        wire.withdraw(c)
        wire.advertise(c, "C again")
        assertTrue(awaitUntil { session.advertisements.value[c.keyId]?.label == "C again" })
        assertTrue(session.advertisements.value.getValue(c.keyId).lifetime > first.lifetime)
    }

    @Test
    fun `an unread stream that overflows is retired alone and never stalls the shared reader`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        val d = TestSupport.peerKey()
        wire.advertise(c, "C")
        wire.advertise(d, "D")
        assertTrue(awaitUntil { session.advertisements.value.size == 2 })
        val stalled = session.open(PeerAppLane.APP, c.keyId)
        assertEquals(openText(1, "app", c), wire.nextControl())
        val other = session.open(PeerAppLane.APP, d.keyId)
        assertEquals(openText(3, "app", d), wire.nextControl())

        // Nobody reads stream 1: fill its queue and one more.
        repeat(MAX_QUEUED_INBOUND_MESSAGES + 1) { wire.fromCoordinator(1, byteArrayOf(it.toByte())) }
        // Controls and other streams still flow through the one reader.
        wire.withdraw(c)
        wire.fromCoordinator(3, byteArrayOf(77))
        assertContentEquals(byteArrayOf(77), withTimeout(5_000) { other.receive() })
        assertTrue(awaitUntil { c.keyId !in session.advertisements.value })
        assertEquals(1008, withTimeout(5_000) { stalled.closed.await() }.code)
        assertEquals("{\"type\":\"close\",\"id\":1}", wire.nextControl())
        // Late payloads for the retired stream are dropped, not a protocol error.
        wire.fromCoordinator(1, byteArrayOf(1))
        wire.fromCoordinator(3, byteArrayOf(78))
        assertContentEquals(byteArrayOf(78), withTimeout(5_000) { other.receive() })
        assertTrue(!wire.aborted)
        assertEquals(1, session.openStreamCount)
    }

    @Test
    fun `an open queued in the writer is never written once its advertisement lifetime ends`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        wire.advertise(c, "C")
        assertTrue(awaitUntil { c.keyId in session.advertisements.value })
        val first = session.advertisements.value.getValue(c.keyId).lifetime

        val gate = CompletableDeferred<Unit>()
        wire.writerGate = gate
        val queued = async(Dispatchers.IO) { runCatching { session.open(PeerAppLane.APP, c.keyId) } }
        assertTrue(awaitUntil { wire.held.get() == 1 })
        // Removed and re-added while the open waits in the writer: a new lifetime.
        wire.withdraw(c)
        wire.advertise(c, "C")
        assertTrue(awaitUntil { (session.advertisements.value[c.keyId]?.lifetime ?: first) != first })
        wire.writerGate = null
        gate.complete(Unit)
        val failure = assertIs<PeerTransportException>(queued.await().exceptionOrNull())
        assertEquals(PeerTransportErrorCode.APP_REFUSED, failure.code)
        assertTrue(wire.quiet(), "no open and no close for the dropped id")
        assertEquals(0, session.openStreamCount)
        // The current lifetime opens normally on the next id; nothing is replayed.
        session.open(PeerAppLane.APP, c.keyId)
        assertEquals(openText(3, "app", c), wire.nextControl())
        assertTrue(!wire.aborted)
    }

    @Test
    fun `an open queued behind another open is refused once its advertisement lifetime ends`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        val d = TestSupport.peerKey()
        wire.advertise(c, "C")
        wire.advertise(d, "D")
        assertTrue(awaitUntil { session.advertisements.value.size == 2 })
        val first = session.advertisements.value.getValue(c.keyId).lifetime

        val gate = CompletableDeferred<Unit>()
        wire.writerGate = gate
        val ahead = async(Dispatchers.IO) { session.open(PeerAppLane.APP, d.keyId) }
        assertTrue(awaitUntil { wire.held.get() == 1 })
        // Admitted under C's first lifetime, then waits for the open ahead of it.
        val behind = async(Dispatchers.IO) { runCatching { session.open(PeerAppLane.CONTENT, c.keyId) } }
        Thread.sleep(100)
        wire.withdraw(c)
        wire.advertise(c, "C")
        assertTrue(awaitUntil { (session.advertisements.value[c.keyId]?.lifetime ?: first) != first })
        wire.writerGate = null
        gate.complete(Unit)
        ahead.await()
        assertEquals(openText(1, "app", d), wire.nextControl())
        val failure = assertIs<PeerTransportException>(behind.await().exceptionOrNull())
        assertEquals(PeerTransportErrorCode.APP_REFUSED, failure.code)
        assertTrue(wire.quiet())
        // A caller holding an older lifetime is refused up front, too.
        val stale = assertFailsWith<PeerTransportException> { session.open(PeerAppLane.APP, c.keyId, lifetime = first) }
        assertEquals(PeerTransportErrorCode.APP_REFUSED, stale.code)
        assertTrue(wire.quiet())
        assertTrue(!wire.aborted)
    }

    @Test
    fun `queued writes are dropped when the stream's advertisement lifetime ends but survive a label update`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        wire.advertise(c, "C")
        assertTrue(awaitUntil { c.keyId in session.advertisements.value })
        val first = session.advertisements.value.getValue(c.keyId).lifetime
        val stream = session.open(PeerAppLane.APP, c.keyId)
        assertEquals(openText(1, "app", c), wire.nextControl())

        // A label update keeps the lifetime: the queued write goes out.
        var gate = CompletableDeferred<Unit>()
        wire.writerGate = gate
        val kept = async(Dispatchers.IO) { stream.send(byteArrayOf(1)) }
        assertTrue(awaitUntil { wire.held.get() == 1 })
        wire.advertise(c, "C renamed")
        assertTrue(awaitUntil { session.advertisements.value[c.keyId]?.label == "C renamed" })
        wire.writerGate = null
        gate.complete(Unit)
        kept.await()
        val (id, payload) = wire.next()
        assertEquals(1L, id)
        assertContentEquals(byteArrayOf(1), payload)

        // Remove then add: the queued write belongs to the ended lifetime.
        gate = CompletableDeferred()
        wire.writerGate = gate
        val receipt = PeerSendReceipt()
        val dropped = async(Dispatchers.IO) { runCatching { stream.send(byteArrayOf(2), receipt = receipt) } }
        assertTrue(awaitUntil { wire.held.get() == 2 })
        wire.withdraw(c)
        wire.advertise(c, "C")
        assertTrue(awaitUntil { (session.advertisements.value[c.keyId]?.lifetime ?: first) != first })
        wire.writerGate = null
        gate.complete(Unit)
        assertIs<PeerTransportException>(dropped.await().exceptionOrNull())
        assertEquals(PeerDelivery.NOT_SENT, receipt.delivery)
        // Later writes on the old stream are refused at admission.
        assertFailsWith<PeerTransportException> { stream.send(byteArrayOf(3)) }
        assertTrue(wire.quiet())
        assertTrue(!wire.aborted)
    }

    @Test
    fun `an unadvertised target is refused without writing anything`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val failure = assertFailsWith<PeerTransportException> { session.open(PeerAppLane.APP, TestSupport.peerKey().keyId) }
        assertEquals(PeerTransportErrorCode.APP_REFUSED, failure.code)
        assertTrue(wire.quiet())
    }

    @Test
    fun `a coordinator close ends the stream as a refusal`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        wire.advertise(c, "C")
        assertTrue(awaitUntil { c.keyId in session.advertisements.value })
        val stream = session.open(PeerAppLane.APP, c.keyId)
        wire.nextControl()
        wire.closeStream(1)
        withTimeout(5_000) { stream.closed.await() }
        assertNull(withTimeout(5_000) { stream.receive() })
        // No echo: close is one-way and ids are never reused.
        assertTrue(wire.quiet())
        assertEquals(0, session.openStreamCount)
    }

    @Test
    fun `streams the coordinator opens toward the viewer are refused with close`() = runBlocking {
        val wire = RouteTestWire()
        RouteTestWire.session(wire)
        wire.nextControl()
        // Direct reverse view, then a forwarded request: the viewer serves neither.
        wire.control("{\"type\":\"open\",\"id\":2,\"lane\":\"app\",\"target\":\"\",\"forwarded\":false}")
        wire.fromCoordinator(2, byteArrayOf(1, 2, 3))
        assertEquals("{\"type\":\"close\",\"id\":2}", wire.nextControl())
        wire.control("{\"type\":\"open\",\"id\":4,\"lane\":\"content\",\"target\":\"\",\"forwarded\":true}")
        assertEquals("{\"type\":\"close\",\"id\":4}", wire.nextControl())
        assertTrue(!wire.aborted)
    }

    @Test
    fun `id discipline violations fail the whole connection closed`() = runBlocking {
        for (script in listOf<(RouteTestWire) -> Unit>(
            // An odd id from the acceptor.
            { it.control("{\"type\":\"open\",\"id\":3,\"lane\":\"app\",\"target\":\"\",\"forwarded\":false}") },
            // A non-increasing acceptor id.
            {
                it.control("{\"type\":\"open\",\"id\":4,\"lane\":\"app\",\"target\":\"\",\"forwarded\":false}")
                it.control("{\"type\":\"open\",\"id\":2,\"lane\":\"app\",\"target\":\"\",\"forwarded\":false}")
            },
            // Payload on a stream nobody opened.
            { it.fromCoordinator(9, byteArrayOf(1)) },
            // A message shorter than the prefix.
            { it.raw(byteArrayOf(0, 0, 1)) },
            // A malformed control object.
            { it.control("{\"type\":\"add\",\"keyId\":\"x\",\"label\":\"C\"}") },
        )) {
            val wire = RouteTestWire()
            RouteTestWire.session(wire)
            wire.nextControl()
            script(wire)
            assertTrue(awaitUntil { wire.aborted }, "protocol violation must abort")
        }
    }

    @Test
    fun `payload bounds stay 65536 on every stream`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        session.roster.send(ByteArray(65_536))
        val (_, payload) = wire.next()
        assertEquals(65_536, payload.size)
        val failure = assertFailsWith<PeerTransportException> { session.roster.send(ByteArray(65_537)) }
        assertEquals(PeerTransportErrorCode.MESSAGE_TOO_LARGE, failure.code)
        assertEquals(65_540, routeTransportBounds(PeerTransportBounds.DEFAULT).maxWebSocketMessageBytes)
        assertEquals(65_536, PeerTransportBounds.DEFAULT.maxWebSocketMessageBytes)
    }

    @Test
    fun `losing the connection ends every stream and the roster`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        wire.advertise(c, "C")
        assertTrue(awaitUntil { c.keyId in session.advertisements.value })
        val stream = session.open(PeerAppLane.APP, c.keyId)
        wire.end()
        withTimeout(5_000) { stream.closed.await() }
        withTimeout(5_000) { session.roster.closed.await() }
        assertFailsWith<PeerTransportException> { session.open(PeerAppLane.APP, c.keyId) }
        Unit
    }

    @Test
    fun `a stream write is fenced by its route guard`() = runBlocking {
        val wire = RouteTestWire()
        val session = RouteTestWire.session(wire)
        wire.nextControl()
        val c = TestSupport.peerKey()
        wire.advertise(c, "C")
        assertTrue(awaitUntil { c.keyId in session.advertisements.value })
        var allowed = true
        val guard = object : PeerSendGuard {
            override fun allows(): Boolean = allowed
        }
        val stream = session.open(PeerAppLane.APP, c.keyId, guard)
        wire.nextControl()
        allowed = false
        val receipt = PeerSendReceipt()
        assertFailsWith<PeerTransportException> { stream.send(byteArrayOf(1), receipt = receipt) }
        assertEquals(PeerDelivery.NOT_SENT, receipt.delivery)
    }
}
