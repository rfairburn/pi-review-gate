package io.github.rfairburn.pireviewgate.core.transport

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull

/**
 * An in-memory routes connection: the coordinator side of one negotiated
 * `pi-peer-routes-v1` channel, scripted by a test.
 *
 * [channel] is what the client-side [PeerRouteSession] reads and writes. Every
 * message the session writes lands in [written]; the test feeds coordinator
 * messages with [fromCoordinator].
 */
internal class RouteTestWire(
    val peerKey: PeerKey = TestSupport.peerKey(),
    private val maxMessageBytes: Int = 65_536 + ROUTE_PREFIX_BYTES,
) {
    val written = Channel<ByteArray>(Channel.UNLIMITED)
    private val inbound = Channel<ByteArray>(Channel.UNLIMITED)
    private val closedDeferred = CompletableDeferred<PeerChannelClose>()

    @Volatile
    var aborted: Boolean = false
        private set

    /**
     * When set, every send waits here as if queued in the connection writer, and
     * its guard is evaluated again at release, exactly as the real writer does at
     * the write boundary. [held] counts sends that reached the queue.
     */
    @Volatile
    var writerGate: CompletableDeferred<Unit>? = null
    val held = java.util.concurrent.atomic.AtomicInteger()

    /**
     * When set, every send that was written waits here before returning, so the
     * sender's continuation resumes only after the test releases it.
     */
    @Volatile
    var afterWriteGate: CompletableDeferred<Unit>? = null

    val channel: PeerByteChannel = object : PeerByteChannel {
        override val peerKey: PeerKey = this@RouteTestWire.peerKey
        override val lane: PeerAppLane = PeerAppLane.APP
        override val label: String? = "coordinator"
        override val bufferedAmount: Int = 0
        override val closed: Deferred<PeerChannelClose> = closedDeferred

        override suspend fun send(bytes: ByteArray, writeGuard: PeerSendGuard, receipt: PeerSendReceipt) {
            if (closedDeferred.isCompleted || !writeGuard.allows()) {
                receipt.record(PeerDelivery.NOT_SENT)
                throw PeerTransportException(PeerTransportErrorCode.CHANNEL_NOT_OPEN)
            }
            if (bytes.size > maxMessageBytes) {
                receipt.record(PeerDelivery.NOT_SENT)
                throw PeerTransportException(PeerTransportErrorCode.MESSAGE_TOO_LARGE)
            }
            writerGate?.let { gate ->
                held.incrementAndGet()
                gate.await()
                if (closedDeferred.isCompleted || !writeGuard.allows()) {
                    receipt.record(PeerDelivery.NOT_SENT)
                    throw PeerTransportException(PeerTransportErrorCode.CHANNEL_NOT_OPEN)
                }
            }
            written.send(bytes.copyOf())
            receipt.record(PeerDelivery.WRITTEN)
            afterWriteGate?.await()
        }

        override suspend fun receive(): ByteArray? = inbound.receiveCatching().getOrNull()

        override suspend fun close() = end(1000)
    }

    fun abort() {
        aborted = true
        end(1006)
    }

    fun end(code: Int = 1006) {
        inbound.close()
        closedDeferred.complete(PeerChannelClose(code, ""))
    }

    fun fromCoordinator(id: Long, payload: ByteArray) {
        inbound.trySend(prefixed(id, payload))
    }

    fun raw(bytes: ByteArray) {
        inbound.trySend(bytes)
    }

    fun control(json: String) = fromCoordinator(ROUTE_CONTROL_STREAM_ID, json.toByteArray(Charsets.UTF_8))

    fun advertise(key: PeerKey, label: String) = control("{\"type\":\"add\",\"keyId\":\"${key.keyId}\",\"label\":\"$label\"}")

    fun withdraw(key: PeerKey) = control("{\"type\":\"remove\",\"keyId\":\"${key.keyId}\"}")

    fun closeStream(id: Long) = control("{\"type\":\"close\",\"id\":$id}")

    /** Next written message, split into its stream id and payload. */
    fun next(timeoutMs: Long = 5_000): Pair<Long, ByteArray> = runBlocking {
        val bytes = withTimeout(timeoutMs) { written.receive() }
        split(bytes)
    }

    /** Next written control object, as text. */
    fun nextControl(timeoutMs: Long = 5_000): String {
        val (id, payload) = next(timeoutMs)
        check(id == ROUTE_CONTROL_STREAM_ID) { "expected control, got stream $id" }
        return String(payload, Charsets.UTF_8)
    }

    /** True when nothing more is written within [quietMs]. */
    fun quiet(quietMs: Long = 200): Boolean = runBlocking {
        withTimeoutOrNull(quietMs) { written.receive() } == null
    }

    companion object {
        fun prefixed(id: Long, payload: ByteArray): ByteArray {
            val out = ByteArray(ROUTE_PREFIX_BYTES + payload.size)
            out[0] = (id ushr 24).toByte()
            out[1] = (id ushr 16).toByte()
            out[2] = (id ushr 8).toByte()
            out[3] = id.toByte()
            System.arraycopy(payload, 0, out, ROUTE_PREFIX_BYTES, payload.size)
            return out
        }

        fun split(bytes: ByteArray): Pair<Long, ByteArray> {
            val id = ((bytes[0].toLong() and 0xFF) shl 24) or ((bytes[1].toLong() and 0xFF) shl 16) or
                ((bytes[2].toLong() and 0xFF) shl 8) or (bytes[3].toLong() and 0xFF)
            return id to bytes.copyOfRange(ROUTE_PREFIX_BYTES, bytes.size)
        }

        /** Start a viewer session over [wire], consuming its hello. */
        fun session(wire: RouteTestWire): PeerRouteSession = runBlocking {
            PeerRouteSession.startOver(wire.channel, 65_536, PeerRouteHello.VIEWER) { wire.abort() }
        }
    }
}
