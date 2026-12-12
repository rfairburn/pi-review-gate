package io.github.rfairburn.pireviewgate.core.transport

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import javax.net.ssl.KeyManager
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Roster upgrade negotiation: routes is offered first and preferred, a legacy
 * host keeps the unchanged app lane, and only a negotiated routes connection
 * admits the 4-byte prefix beyond the unchanged payload bound.
 */
class PeerRoutesNegotiationTest {

    private val endpoint = PeerEndpoint("127.0.0.1", 65_002)
    private val serverKey = TestSupport.peerKey()
    private val clientKey = TestSupport.peerKey()
    private val identity = object : PeerClientIdentity {
        override val label: String = "test-phone"
        override val keyId: String = clientKey.keyId
        override val keyManagers: Array<KeyManager> = arrayOf(object : KeyManager {})
    }
    private val trust = PeerTrustSource { serverKey }

    private fun awaitUntil(timeoutMs: Long = 5_000, condition: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(5)
        }
        return condition()
    }

    @Test
    fun `the roster upgrade offers routes ahead of the legacy app lane`() = runBlocking(Dispatchers.IO) {
        val transport = PeerTransport()
        val connection = UpgradeConnection(serverKey) { APP_SUBPROTOCOL }
        transport.connector = { _, _, _ -> connection }
        val roster = transport.openRoster(endpoint, identity, trust)
        assertEquals("pi-peer-routes-v1, pi-peer-app-v1", connection.offered)
        transport.dispose()
    }

    @Test
    fun `a legacy host keeps the unchanged app channel and bounds`() = runBlocking(Dispatchers.IO) {
        val transport = PeerTransport()
        val connection = UpgradeConnection(serverKey) { APP_SUBPROTOCOL }
        transport.connector = { _, _, _ -> connection }
        val roster = transport.openRoster(endpoint, identity, trust)
        assertNull(roster.routes)
        assertEquals(PeerAppLane.APP, roster.channel.lane)
        // No hello and no prefix: nothing is written after the handshake.
        Thread.sleep(100)
        assertEquals(connection.handshakeBytes, connection.writtenBytes().size)
        roster.channel.send(byteArrayOf(1, 2, 3))
        val frame = TestSupport.decodeClientFrame(connection.writtenBytes(), connection.handshakeBytes)
        assertEquals(listOf<Byte>(1, 2, 3), frame.payload.toList())
        val failure = assertFailsWith<PeerTransportException> { roster.channel.send(ByteArray(65_537)) }
        assertEquals(PeerTransportErrorCode.MESSAGE_TOO_LARGE, failure.code)
        transport.dispose()
    }

    @Test
    fun `an exact single-lane open still offers exactly one protocol`() = runBlocking(Dispatchers.IO) {
        val transport = PeerTransport()
        val connection = UpgradeConnection(serverKey) { it }
        transport.connector = { _, _, _ -> connection }
        val channel = transport.open(endpoint, PeerAppLane.CONTENT, identity, trust)
        assertEquals(CONTENT_SUBPROTOCOL, connection.offered)
        assertEquals(PeerAppLane.CONTENT, channel.lane)
        transport.dispose()
    }

    @Test
    fun `a routes host gets the viewer hello first and the prefixed roster`() = runBlocking(Dispatchers.IO) {
        val transport = PeerTransport()
        val connection = UpgradeConnection(serverKey) { ROUTES_SUBPROTOCOL }
        transport.connector = { _, _, _ -> connection }
        val roster = transport.openRoster(endpoint, identity, trust)
        val routes = assertNotNull(roster.routes)
        assertEquals(serverKey, routes.peerKey)

        assertTrue(awaitUntil { connection.writtenBytes().size > connection.handshakeBytes })
        val hello = TestSupport.decodeClientFrame(connection.writtenBytes(), connection.handshakeBytes)
        val (helloId, helloPayload) = RouteTestWire.split(hello.payload)
        assertEquals(ROUTE_CONTROL_STREAM_ID, helloId)
        assertEquals(
            "{\"type\":\"hello\",\"label\":\"Android\",\"bidirectional\":false,\"reverse\":false,\"allowRelay\":false}",
            String(helloPayload, Charsets.UTF_8),
        )

        roster.channel.send(byteArrayOf(7))
        assertTrue(awaitUntil { connection.writtenBytes().size > hello.nextOffset })
        val rosterFrame = TestSupport.decodeClientFrame(connection.writtenBytes(), hello.nextOffset)
        assertEquals(listOf<Byte>(0, 0, 0, 0, 7), rosterFrame.payload.toList())

        // A full 65536-byte roster payload plus its prefix is admitted inbound.
        val full = ByteArray(65_536) { (it and 0x7F).toByte() }
        connection.feed(TestSupport.serverFrame(WsFrameCodec.OP_BINARY, RouteTestWire.prefixed(0, full)))
        val received = withTimeout(5_000) { roster.channel.receive() }
        assertEquals(65_536, received?.size)
        transport.dispose()
    }

    @Test
    fun `an unoffered or mismatched protocol is refused`() = runBlocking(Dispatchers.IO) {
        val transport = PeerTransport()
        transport.connector = { _, _, _ -> UpgradeConnection(serverKey) { CONTENT_SUBPROTOCOL } }
        val failure = assertFailsWith<PeerTransportException> { transport.openRoster(endpoint, identity, trust) }
        assertEquals(PeerTransportErrorCode.APP_REFUSED, failure.code)
        assertEquals(0, transport.activeOperationCount)
        transport.dispose()
    }

    /** Answers one upgrade with the protocol [choose] picks from the offer. */
    private class UpgradeConnection(
        override val peerKey: PeerKey,
        private val choose: (String) -> String,
    ) : PeerByteConnection {
        override val peerLabel: String? = "scripted-routes-peer"
        private val feedIn = QueueInputStream()
        private val sink = TestSupport.RecordingStream()

        @Volatile
        var offered: String? = null

        @Volatile
        var handshakeBytes: Int = 0

        override val input: InputStream = feedIn
        override val output: OutputStream get() = sink

        fun writtenBytes(): ByteArray = sink.bytes()

        fun feed(bytes: ByteArray) = feedIn.offer(bytes)

        init {
            val responder = Thread {
                try {
                    val deadline = System.currentTimeMillis() + 5_000
                    var headers: Map<String, String> = emptyMap()
                    while (System.currentTimeMillis() < deadline) {
                        val text = String(sink.bytes(), Charsets.ISO_8859_1)
                        val end = text.indexOf("\r\n\r\n")
                        if (end >= 0) {
                            handshakeBytes = end + 4
                            headers = text.substring(0, end).split("\r\n").drop(1).associate { line ->
                                val colon = line.indexOf(':')
                                line.substring(0, colon).lowercase() to line.substring(colon + 1).trim()
                            }
                            break
                        }
                        Thread.sleep(5)
                    }
                    val protocols = requireNotNull(headers["sec-websocket-protocol"])
                    offered = protocols
                    val response = "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n" +
                        "sec-websocket-accept: ${WsHandshake.expectedAccept(requireNotNull(headers["sec-websocket-key"]))}\r\n" +
                        "sec-websocket-protocol: ${choose(protocols)}\r\n\r\n"
                    feed(response.toByteArray(Charsets.ISO_8859_1))
                } catch (_: Throwable) {
                    // The transport ended the pipe.
                }
            }
            responder.isDaemon = true
            responder.start()
        }

        override fun terminate() = feedIn.close()
    }

    /** A blocking input fed by whole chunks from any thread; closing ends it. */
    private class QueueInputStream : InputStream() {
        private val queue = java.util.concurrent.LinkedBlockingQueue<ByteArray>()
        private var current: ByteArray = ByteArray(0)
        private var offset = 0

        @Volatile
        private var closed = false

        fun offer(bytes: ByteArray) {
            if (!closed) queue.put(bytes)
        }

        override fun read(): Int {
            val one = ByteArray(1)
            return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xFF
        }

        override fun read(target: ByteArray, off: Int, len: Int): Int {
            while (offset >= current.size) {
                if (closed) throw IOException("closed")
                val next = queue.poll(50, java.util.concurrent.TimeUnit.MILLISECONDS) ?: continue
                if (next === END) return -1
                current = next
                offset = 0
            }
            val take = minOf(len, current.size - offset)
            System.arraycopy(current, offset, target, off, take)
            offset += take
            return take
        }

        override fun close() {
            closed = true
            queue.offer(END)
        }

        private companion object {
            val END = ByteArray(0)
        }
    }
}
