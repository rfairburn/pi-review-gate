package io.github.rfairburn.pireviewgate.core.transport

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ClosedSendChannelException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The multiplexed coordinator roster transport (`pi-peer-routes-v1`).
 *
 * Every binary message on a negotiated routes connection starts with a 4-byte
 * big-endian uint32 stream id:
 *
 * - `0` carries the original roster payload, unmodified after the prefix;
 * - `0xffffffff` carries one exact UTF-8 JSON control object;
 * - any other id carries one virtual app or content payload, unmodified after
 *   the prefix.
 *
 * This client is a viewer only. It dials, announces a hello with every
 * permission flag off, consumes the coordinator's origin advertisements, and
 * opens relayed streams to advertised origins. It never serves a stream the
 * coordinator opens toward it (each one is refused with `close`), never relays,
 * and never re-advertises anything. Stream ids it allocates are strictly
 * increasing odd numbers starting at 1; the coordinator's are strictly
 * increasing even numbers starting at 2. A cancelled write can leave gaps,
 * including before the first open the peer receives. There is no acknowledgement: payload
 * follows an `open` immediately, and a refused stream is closed by its peer.
 *
 * The roster stream keeps the existing 65536-byte payload bound; only the
 * routes transport itself admits the extra 4 prefix bytes.
 */

/** Hello flags one side announces on a routes transport. */
data class PeerRouteHello(
    val label: String,
    val bidirectional: Boolean,
    val reverse: Boolean,
    val allowRelay: Boolean,
) {
    companion object {
        /** The phone viewer's fixed hello: it dials, views, and grants nothing. */
        val VIEWER: PeerRouteHello = PeerRouteHello(
            label = "Android",
            bidirectional = false,
            reverse = false,
            allowRelay = false,
        )
    }
}

/**
 * One direct origin the coordinator advertised as reachable through it.
 *
 * [keyId] is the origin's canonical SPKI base64 — its stable identity. [label]
 * is display text only. [sequence] increases on every advertisement of any
 * origin on this session, so a re-advertisement is distinguishable from the
 * one that preceded it. [lifetime] identifies one continuous advertisement of
 * the origin: a label update keeps it, while a `remove` followed by a new `add`
 * starts a new one, even when an observer only ever sees the final state.
 */
data class PeerRouteAdvertisement(
    val keyId: String,
    val label: String,
    val sequence: Long,
    val lifetime: Long = sequence,
)

/**
 * Result of [PeerTransport.openRoster]: the roster channel, plus the route
 * session when the routes protocol was negotiated. [routes] is null for a
 * legacy host, whose [channel] is the unchanged app lane.
 */
class PeerRosterChannel(
    val channel: PeerByteChannel,
    val routes: PeerRouteSession?,
)

/** Bounds of a negotiated routes transport: payload bound plus one prefix. */
internal fun routeTransportBounds(bounds: PeerTransportBounds): PeerTransportBounds =
    bounds.copy(maxWebSocketMessageBytes = bounds.maxWebSocketMessageBytes + ROUTE_PREFIX_BYTES)

/** One parsed control object. Anything else is a protocol violation. */
internal sealed interface RouteControl {
    data class Hello(val hello: PeerRouteHello) : RouteControl
    data class Add(val keyId: String, val label: String) : RouteControl
    data class Remove(val keyId: String) : RouteControl
    data class Open(val id: Long, val lane: PeerAppLane, val target: String, val forwarded: Boolean) : RouteControl
    data class Close(val id: Long) : RouteControl

    companion object {
        /** Bound on any label carried in a control object, in UTF-8 bytes. */
        const val MAX_CONTROL_LABEL_BYTES: Int = 256

        const val MIN_STREAM_ID: Long = 1L
        const val MAX_STREAM_ID: Long = 0xFFFF_FFFEL

        private val JSON = Json { isLenient = false }

        fun encode(control: RouteControl): ByteArray {
            val element: JsonObject = when (control) {
                is Hello -> buildJsonObject {
                    put("type", "hello")
                    put("label", control.hello.label)
                    put("bidirectional", control.hello.bidirectional)
                    put("reverse", control.hello.reverse)
                    put("allowRelay", control.hello.allowRelay)
                }
                is Add -> buildJsonObject {
                    put("type", "add")
                    put("keyId", control.keyId)
                    put("label", control.label)
                }
                is Remove -> buildJsonObject {
                    put("type", "remove")
                    put("keyId", control.keyId)
                }
                is Open -> buildJsonObject {
                    put("type", "open")
                    put("id", control.id)
                    put("lane", laneName(control.lane))
                    put("target", control.target)
                    put("forwarded", control.forwarded)
                }
                is Close -> buildJsonObject {
                    put("type", "close")
                    put("id", control.id)
                }
            }
            return element.toString().toByteArray(Charsets.UTF_8)
        }

        /** Parse exactly one known control object, or null when it is not exact. */
        fun decode(bytes: ByteArray): RouteControl? {
            val text = strictUtf8(bytes) ?: return null
            val root = try {
                JSON.parseToJsonElement(text)
            } catch (_: Throwable) {
                return null
            } as? JsonObject ?: return null
            return when (root.string("type")) {
                "hello" -> {
                    if (!root.hasExactly("type", "label", "bidirectional", "reverse", "allowRelay")) return null
                    val label = root.string("label")?.takeIf(::isControlLabel) ?: return null
                    Hello(
                        PeerRouteHello(
                            label = label,
                            bidirectional = root.boolean("bidirectional") ?: return null,
                            reverse = root.boolean("reverse") ?: return null,
                            allowRelay = root.boolean("allowRelay") ?: return null,
                        ),
                    )
                }
                "add" -> {
                    if (!root.hasExactly("type", "keyId", "label")) return null
                    val keyId = root.string("keyId")?.takeIf(::isCanonicalKeyId) ?: return null
                    val label = root.string("label")?.takeIf(::isControlLabel) ?: return null
                    Add(keyId, label)
                }
                "remove" -> {
                    if (!root.hasExactly("type", "keyId")) return null
                    Remove(root.string("keyId")?.takeIf(::isCanonicalKeyId) ?: return null)
                }
                "open" -> {
                    if (!root.hasExactly("type", "id", "lane", "target", "forwarded")) return null
                    val id = root.streamId("id") ?: return null
                    val lane = when (root.string("lane")) {
                        "app" -> PeerAppLane.APP
                        "content" -> PeerAppLane.CONTENT
                        else -> return null
                    }
                    val target = root.string("target") ?: return null
                    if (target.isNotEmpty() && !isCanonicalKeyId(target)) return null
                    Open(id, lane, target, root.boolean("forwarded") ?: return null)
                }
                "close" -> {
                    if (!root.hasExactly("type", "id")) return null
                    Close(root.streamId("id") ?: return null)
                }
                else -> null
            }
        }

        fun laneName(lane: PeerAppLane): String = when (lane) {
            PeerAppLane.APP -> "app"
            PeerAppLane.CONTENT -> "content"
        }

        /** An exact canonical SPKI base64 key id: re-encoding reproduces it. */
        fun isCanonicalKeyId(value: String): Boolean = try {
            PeerKey.fromKeyId(value).keyId == value
        } catch (_: PeerTransportException) {
            false
        }

        private fun isControlLabel(value: String): Boolean {
            if (value.toByteArray(Charsets.UTF_8).size > MAX_CONTROL_LABEL_BYTES) return false
            return value.none { it.isISOControl() || it == ' ' || it == ' ' }
        }

        private fun strictUtf8(bytes: ByteArray): String? = try {
            Charsets.UTF_8.newDecoder()
                .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
                .decode(java.nio.ByteBuffer.wrap(bytes))
                .toString()
        } catch (_: java.nio.charset.CharacterCodingException) {
            null
        }

        private fun JsonObject.hasExactly(vararg names: String): Boolean =
            keys.size == names.size && names.all { it in keys }

        private fun JsonObject.string(name: String): String? {
            val element = this[name] as? JsonPrimitive ?: return null
            return if (element.isString) element.content else null
        }

        private fun JsonObject.boolean(name: String): Boolean? {
            val element = this[name] as? JsonPrimitive ?: return null
            if (element.isString) return null
            return element.booleanOrNull
        }

        private fun JsonObject.streamId(name: String): Long? {
            val element: JsonElement = this[name] ?: return null
            val primitive = element as? JsonPrimitive ?: return null
            if (primitive.isString) return null
            val text = primitive.content
            if (text.isEmpty() || text.length > 10 || !text.all { it in '0'..'9' }) return null
            if (text.length > 1 && text[0] == '0') return null
            val value = text.toLongOrNull() ?: return null
            return value.takeIf { it in MIN_STREAM_ID..MAX_STREAM_ID }
        }
    }
}

/**
 * One negotiated routes connection.
 *
 * The session is the single reader of the underlying connection. It hands the
 * roster stream to the existing roster consumer as [roster], publishes the
 * coordinator's current [advertisements], and opens relayed streams with [open].
 * Losing the underlying connection ends every stream and withdraws every
 * advertisement at once; nothing is replayed onto any later connection.
 */
class PeerRouteSession internal constructor(
    private val underlying: PeerByteChannel,
    private val maxPayloadBytes: Int,
    private val abort: () -> Unit,
    private val maxStreams: Int = DEFAULT_MAX_STREAMS,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val lock = Any()
    private val streams = HashMap<Long, RouteStreamChannel>()
    private val openOrder = kotlinx.coroutines.sync.Mutex()
    private var nextLocalId = 1L
    private var lastRemoteId = 0L
    private var sequence = 0L
    private var ended = false

    private val adsFlow = MutableStateFlow<Map<String, PeerRouteAdvertisement>>(emptyMap())
    private val helloFlow = MutableStateFlow<PeerRouteHello?>(null)

    /** Exact identity of the coordinator this session is connected to. */
    val peerKey: PeerKey
        get() = underlying.peerKey

    /** The coordinator's current direct-origin advertisements, by exact key id. */
    val advertisements: StateFlow<Map<String, PeerRouteAdvertisement>> = adsFlow.asStateFlow()

    /** The coordinator's latest hello, or null before one arrived. */
    val remoteHello: StateFlow<PeerRouteHello?> = helloFlow.asStateFlow()

    /** Completes when the underlying routes connection ended. */
    val closed: Deferred<PeerChannelClose>
        get() = underlying.closed

    /** The original roster payload stream (id 0). Closing it ends the session. */
    val roster: PeerByteChannel = RouteStreamChannel(
        id = ROUTE_ROSTER_STREAM_ID,
        lane = PeerAppLane.APP,
        peerKey = underlying.peerKey,
        label = underlying.label,
        guard = PeerSendGuard.NONE,
    )

    /** Live relayed streams, for teardown checks. */
    internal val openStreamCount: Int
        get() = synchronized(lock) { streams.size }

    /**
     * Open one relayed stream to the advertised origin [targetKeyId] on [lane].
     *
     * The `open` control is handed to the connection writer before this returns,
     * so any payload the caller sends afterwards follows it in order. The origin
     * must currently be advertised; a stale target is refused locally without
     * writing anything. A refusal by the coordinator arrives later as a `close`,
     * which ends the returned channel.
     *
     * The stream is bound to one advertisement lifetime: [lifetime] when given (the
     * lifetime the caller chose this origin under), else the current one. Once that
     * lifetime ends (a `remove`, even if an `add` follows at once) a still-queued
     * open is never written and the stream's queued and later writes are dropped.
     */
    suspend fun open(
        lane: PeerAppLane,
        targetKeyId: String,
        sendGuard: PeerSendGuard = PeerSendGuard.NONE,
        lifetime: Long? = null,
    ): PeerByteChannel {
        val advertised = adsFlow.value[targetKeyId]
            ?.takeIf { lifetime == null || it.lifetime == lifetime }
            ?: throw PeerTransportException(PeerTransportErrorCode.APP_REFUSED)
        val originKey = PeerKey.fromKeyId(targetKeyId)
        // Allocation and submission of the matching open are one ordered step, so
        // open controls reach the writer in strictly increasing id order even when
        // several opens race (a roster open and a terminal content open, say).
        return openOrder.withLock {
            allocateAndOpen(lane, targetKeyId, originKey, advertised.label, advertised.lifetime, sendGuard)
        }
    }

    /** True while [keyId] is still advertised under [lifetime]. */
    private fun advertisedUnder(keyId: String, lifetime: Long): Boolean = adsFlow.value[keyId]?.lifetime == lifetime

    private suspend fun allocateAndOpen(
        lane: PeerAppLane,
        targetKeyId: String,
        originKey: PeerKey,
        label: String,
        lifetime: Long,
        sendGuard: PeerSendGuard,
    ): PeerByteChannel {
        val stream = synchronized(lock) {
            if (ended) throw PeerTransportException(PeerTransportErrorCode.CHANNEL_CLOSED)
            // Queued behind another open while the advertisement was removed (and
            // perhaps re-added): refused without allocating or writing anything.
            if (!advertisedUnder(targetKeyId, lifetime)) throw PeerTransportException(PeerTransportErrorCode.APP_REFUSED)
            if (streams.size >= maxStreams) throw PeerTransportException(PeerTransportErrorCode.CLIENT_LIMIT_REACHED)
            if (nextLocalId > RouteControl.MAX_STREAM_ID) {
                throw PeerTransportException(PeerTransportErrorCode.CLIENT_LIMIT_REACHED)
            }
            val id = nextLocalId
            nextLocalId += 2
            RouteStreamChannel(id, lane, originKey, label, sendGuard, targetKeyId to lifetime).also { streams[id] = it }
        }
        try {
            // Fenced at the write itself: an open still queued in the writer when its
            // advertisement lifetime ends is dropped, and its id is never used.
            sendControl(
                RouteControl.Open(stream.id, lane, targetKeyId, forwarded = false),
                StreamWriteGuard(stream::writable, sendGuard, PeerSendGuard.NONE),
            )
        } catch (failure: Throwable) {
            stream.finish(PeerChannelClose(CLOSE_NORMAL, "route open failed"), sendClose = false)
            if (failure is CancellationException) throw failure
            throw PeerTransportException(PeerTransportErrorCode.APP_REFUSED)
        }
        return stream
    }

    /** Announce a changed hello. The viewer never changes its own in practice. */
    suspend fun updateHello(hello: PeerRouteHello) {
        sendControl(RouteControl.Hello(hello), PeerSendGuard.NONE)
    }

    /** Polite close of the whole routes connection. */
    suspend fun close() {
        underlying.close()
    }

    // ------------------------------------------------------------ internals

    /** Begin the single reader and the end-of-connection watcher. */
    internal fun begin() {
        scope.launch { readerLoop() }
        scope.launch {
            try {
                underlying.closed.await()
            } finally {
                endAll()
            }
        }
    }

    private suspend fun readerLoop() {
        try {
            while (true) {
                val message = underlying.receive() ?: break
                if (!dispatch(message)) {
                    protocolViolation()
                    break
                }
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            protocolViolation()
        } finally {
            endAll()
        }
    }

    private suspend fun dispatch(message: ByteArray): Boolean {
        if (message.size < ROUTE_PREFIX_BYTES) return false
        if (message.size - ROUTE_PREFIX_BYTES > maxPayloadBytes) return false
        val id = ((message[0].toLong() and 0xFF) shl 24) or
            ((message[1].toLong() and 0xFF) shl 16) or
            ((message[2].toLong() and 0xFF) shl 8) or
            (message[3].toLong() and 0xFF)
        val payload = message.copyOfRange(ROUTE_PREFIX_BYTES, message.size)
        return when (id) {
            ROUTE_ROSTER_STREAM_ID -> {
                (roster as RouteStreamChannel).deliver(payload)
                true
            }
            ROUTE_CONTROL_STREAM_ID -> {
                val control = RouteControl.decode(payload) ?: return false
                handleControl(control)
            }
            else -> {
                val stream = synchronized(lock) {
                    streams[id] ?: if (wasAllocated(id)) null else return false
                }
                // A late payload for a stream that already closed is discarded. The
                // single reader never suspends on one virtual stream's queue.
                stream?.deliverVirtual(payload)
                true
            }
        }
    }

    /** True when [id] belongs to a stream either side already opened. */
    private fun wasAllocated(id: Long): Boolean =
        if (id % 2L == 1L) id < nextLocalId else id <= lastRemoteId

    private suspend fun handleControl(control: RouteControl): Boolean {
        when (control) {
            is RouteControl.Hello -> helloFlow.value = control.hello
            is RouteControl.Add -> synchronized(lock) {
                if (!ended) {
                    // Bound retained origins independently of active virtual channels.
                    val previous = adsFlow.value[control.keyId]
                    if (previous == null && adsFlow.value.size >= MAX_ADVERTISEMENTS) return false
                    sequence += 1
                    // A label update continues the same advertisement lifetime; an add
                    // after a remove (or a first add) begins a new one.
                    val lifetime = previous?.lifetime ?: sequence
                    adsFlow.value = adsFlow.value +
                        (control.keyId to PeerRouteAdvertisement(control.keyId, control.label, sequence, lifetime))
                }
            }
            is RouteControl.Remove -> synchronized(lock) {
                if (!ended) adsFlow.value = adsFlow.value - control.keyId
            }
            is RouteControl.Open -> {
                // The coordinator is the acceptor: its ids are even and strictly
                // increasing. This viewer serves nothing, so every open is refused.
                val admitted = synchronized(lock) {
                    if (control.id % 2L != 0L || control.id <= lastRemoteId) {
                        false
                    } else {
                        lastRemoteId = control.id
                        true
                    }
                }
                if (!admitted) return false
                try {
                    sendControl(RouteControl.Close(control.id), PeerSendGuard.NONE)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Throwable) {
                    // The connection is ending; the refusal is implied.
                }
            }
            is RouteControl.Close -> {
                val stream = synchronized(lock) {
                    streams[control.id] ?: if (wasAllocated(control.id)) null else return false
                }
                stream?.finish(PeerChannelClose(CLOSE_NORMAL, "route closed"), sendClose = false)
            }
        }
        return true
    }

    private suspend fun sendControl(control: RouteControl, guard: PeerSendGuard) {
        underlying.send(frame(ROUTE_CONTROL_STREAM_ID, RouteControl.encode(control)), guard)
    }

    private fun protocolViolation() {
        try {
            abort()
        } catch (_: Throwable) {
            // The connection is unusable either way.
        }
    }

    private fun endAll() {
        val owned = synchronized(lock) {
            if (ended) return
            ended = true
            adsFlow.value = emptyMap()
            val snapshot = streams.values.toList()
            streams.clear()
            snapshot
        }
        val reason = if (underlying.closed.isCompleted) {
            @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
            underlying.closed.getCompleted()
        } else {
            PeerChannelClose(CLOSE_ABNORMAL, "route transport ended")
        }
        for (stream in owned) stream.finish(reason, sendClose = false)
        (roster as RouteStreamChannel).finish(reason, sendClose = false)
        scope.cancel()
    }

    private fun frame(id: Long, payload: ByteArray): ByteArray {
        val out = ByteArray(ROUTE_PREFIX_BYTES + payload.size)
        out[0] = (id ushr 24).toByte()
        out[1] = (id ushr 16).toByte()
        out[2] = (id ushr 8).toByte()
        out[3] = id.toByte()
        System.arraycopy(payload, 0, out, ROUTE_PREFIX_BYTES, payload.size)
        return out
    }

    /**
     * One stream over the routes connection: the roster (id 0) or a relayed lane.
     *
     * A relayed stream's [peerKey] is the advertised origin identity it was opened
     * to and its [label] the advertised label; both are display and association
     * facts, and the coordinator remains the only authenticated peer.
     */
    private inner class RouteStreamChannel(
        val id: Long,
        override val lane: PeerAppLane,
        override val peerKey: PeerKey,
        override val label: String?,
        private val guard: PeerSendGuard,
        /** The advertisement (key id, lifetime) a relayed stream is bound to; null for the roster. */
        private val advertisement: Pair<String, Long>? = null,
    ) : PeerByteChannel {
        private val inbound = Channel<ByteArray>(MAX_QUEUED_INBOUND_MESSAGES)
        private val closedDeferred = CompletableDeferred<PeerChannelClose>()
        private val open = java.util.concurrent.atomic.AtomicBoolean(true)

        override val bufferedAmount: Int
            get() = underlying.bufferedAmount

        override val closed: Deferred<PeerChannelClose>
            get() = closedDeferred

        override suspend fun send(bytes: ByteArray, writeGuard: PeerSendGuard, receipt: PeerSendReceipt) {
            if (!open.get()) {
                receipt.record(PeerDelivery.NOT_SENT)
                throw PeerTransportException(PeerTransportErrorCode.CHANNEL_NOT_OPEN)
            }
            if (bytes.size > maxPayloadBytes) {
                receipt.record(PeerDelivery.NOT_SENT)
                throw PeerTransportException(PeerTransportErrorCode.MESSAGE_TOO_LARGE)
            }
            underlying.send(frame(id, bytes), StreamWriteGuard(::writable, guard, writeGuard), receipt)
        }

        /** Open, and still under the advertisement lifetime it was opened for. */
        fun writable(): Boolean =
            open.get() && (advertisement == null || advertisedUnder(advertisement.first, advertisement.second))

        override suspend fun receive(): ByteArray? = inbound.receiveCatching().getOrNull()

        override suspend fun close() {
            if (id == ROUTE_ROSTER_STREAM_ID) {
                underlying.close()
                return
            }
            finish(PeerChannelClose(CLOSE_NORMAL, "route closed"), sendClose = true)
        }

        /**
         * Enqueue without suspending the shared reader. A stream whose consumer has
         * fallen [MAX_QUEUED_INBOUND_MESSAGES] behind is retired on its own, never
         * silently missing a payload, so controls and other streams keep flowing.
         */
        fun deliverVirtual(payload: ByteArray) {
            val result = inbound.trySend(payload)
            if (result.isFailure && !result.isClosed) {
                finish(PeerChannelClose(CLOSE_POLICY, "route inbound queue full"), sendClose = true)
            }
        }

        suspend fun deliver(payload: ByteArray) {
            try {
                inbound.send(payload)
            } catch (_: ClosedSendChannelException) {
                // Closed locally while the payload was in flight: discarded.
            }
        }

        fun finish(reason: PeerChannelClose, sendClose: Boolean) {
            if (!open.compareAndSet(true, false)) return
            synchronized(lock) { streams.remove(id) }
            inbound.close()
            closedDeferred.complete(reason)
            if (sendClose && id != ROUTE_ROSTER_STREAM_ID) {
                scope.launch {
                    try {
                        sendControl(RouteControl.Close(id), PeerSendGuard.NONE)
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Throwable) {
                        // The connection already ended, which closes the stream too.
                    }
                }
            }
        }
    }

    /**
     * The per-message fence of one stream write: the stream must still be open
     * under its advertisement lifetime, and the stream's and caller's guards must
     * both still allow it under the epochs captured at admission.
     */
    private class StreamWriteGuard(
        private val writable: () -> Boolean,
        private val stream: PeerSendGuard,
        private val message: PeerSendGuard,
    ) : PeerSendGuard {
        private val streamEpoch = stream.epoch()
        private val messageEpoch = message.epoch()

        override fun allows(): Boolean =
            writable() &&
                stream.epoch() == streamEpoch && stream.allows() &&
                message.epoch() == messageEpoch && message.allows()
    }

    companion object {
        /** Matches PEER_ROUTE_MAX_ADS_PER_CONNECTION in the host protocol. */
        private const val MAX_ADVERTISEMENTS = 64

        /** Bound on concurrently open relayed streams on one routes connection. */
        const val DEFAULT_MAX_STREAMS: Int = 256

        private const val CLOSE_NORMAL = 1000
        private const val CLOSE_POLICY = 1008
        private const val CLOSE_ABNORMAL = 1006

        /**
         * Start a session over a negotiated routes channel: the viewer hello is
         * written before any roster byte can be sent, and only then does reading
         * begin.
         */
        internal suspend fun start(
            channel: DefaultPeerByteChannel,
            bounds: PeerTransportBounds,
            hello: PeerRouteHello,
        ): PeerRouteSession = startOver(channel, bounds.maxWebSocketMessageBytes, hello) { channel.closeNow() }

        /** Test and composition seam over any byte channel. */
        internal suspend fun startOver(
            channel: PeerByteChannel,
            maxPayloadBytes: Int,
            hello: PeerRouteHello,
            abort: () -> Unit,
        ): PeerRouteSession {
            val session = PeerRouteSession(channel, maxPayloadBytes, abort)
            // The hello is handed to the writer first, so it precedes every roster
            // byte; a failure here fails the open instead of leaving a mute session.
            session.sendControl(RouteControl.Hello(hello), PeerSendGuard.NONE)
            session.begin()
            return session
        }
    }
}
