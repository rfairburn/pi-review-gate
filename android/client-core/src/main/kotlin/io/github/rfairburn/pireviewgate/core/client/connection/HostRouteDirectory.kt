package io.github.rfairburn.pireviewgate.core.client.connection

import io.github.rfairburn.pireviewgate.core.hosts.HostCatalog
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.hosts.HostLabel
import io.github.rfairburn.pireviewgate.core.transport.PeerAppLane
import io.github.rfairburn.pireviewgate.core.transport.PeerByteChannel
import io.github.rfairburn.pireviewgate.core.transport.PeerKey
import io.github.rfairburn.pireviewgate.core.transport.PeerRouteAdvertisement
import io.github.rfairburn.pireviewgate.core.transport.PeerRouteSession
import io.github.rfairburn.pireviewgate.core.transport.PeerSendGuard
import io.github.rfairburn.pireviewgate.core.transport.PeerTransportException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalForInheritanceCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.FlowCollector
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/**
 * What the route directory needs from the direct connection registry.
 *
 * Production adapts [HostConnectionRegistry]; a test supplies a fake.
 */
internal interface DirectHostSource {
    val snapshot: StateFlow<ConnectionRegistrySnapshot>
    fun addListener(listener: HostConnectionListener)
    fun removeListener(listener: HostConnectionListener)
    suspend fun openContentChannel(hostId: HostId): HostContentChannelResult
    fun rememberedKeyId(hostId: HostId): String?
}

private fun HostConnectionRegistry.asDirectSource(): DirectHostSource {
    val registry = this
    return object : DirectHostSource {
        override val snapshot: StateFlow<ConnectionRegistrySnapshot> get() = registry.snapshot
        override fun addListener(listener: HostConnectionListener) = registry.addListener(listener)
        override fun removeListener(listener: HostConnectionListener) = registry.removeListener(listener)
        override suspend fun openContentChannel(hostId: HostId) = registry.openContentChannel(hostId)
        override fun rememberedKeyId(hostId: HostId): String? = registry.rememberedKeyId(hostId)
    }
}

/**
 * Every host this viewer can reach, by direct connection or through exactly one
 * relay, deduplicated by exact origin identity.
 *
 * The directory sits between the connection registry and its consumer and
 * presents the same observation and handoff vocabulary the registry does — a
 * [ConnectionRegistrySnapshot], [HostConnectionListener] events, and
 * [openContentChannel] — with relayed origins folded in:
 *
 * - A direct connection that negotiated routes contributes its coordinator's
 *   advertisements. Each advertised origin key is one host. Hosts are never
 *   chained: only direct registry connections act as relays, and an origin
 *   reached through a relay never advertises anything onward.
 * - A saved host whose remembered key equals an advertised origin key is that
 *   origin. While its direct route is connected it is used, and no relayed
 *   stream exists for it. While it is not — never dialed, lost, refused, revoked,
 *   or explicitly disconnected — an advertising relay serves it under its own
 *   saved id, name, and address. It never appears twice. Removing the saved host
 *   forgets only the direct association: the origin stays reachable as a
 *   relay-only host for as long as a relay advertises it.
 * - Any other advertised origin is a relay-only host with a stable local id
 *   derived from its key, its advertised name (disambiguated by fingerprint when
 *   names collide), a secondary "via" hint, and no address. It offers no address
 *   edit, connect, or removal because none of those exist for it.
 *
 * Route changes never replay anything. Switching an entry between routes
 * retires the old channel and hands off a new one under a strictly newer
 * generation; loss of a relay, of its advertisement, or of the foreground
 * withdraws every route it carried. A stream the coordinator refuses is not
 * retried until that origin is advertised again.
 *
 * Generations: a direct entry at registry epoch `g` is published as
 * `(g shl 20) or 0xFFFFF`; a relayed saved entry at registry epoch `g` uses
 * `(g shl 20) + n` for a fresh `n`. Every route switch therefore produces a
 * strictly newer generation for the same host id, and a direct connection at
 * the same epoch always outranks a relayed one.
 */
public class HostRouteDirectory internal constructor(
    private val source: DirectHostSource,
    dispatcher: CoroutineDispatcher = Dispatchers.Default,
) {
    public constructor(registry: HostConnectionRegistry, dispatcher: CoroutineDispatcher = Dispatchers.Default) :
        this(registry.asDirectSource(), dispatcher)

    private val lock = Any()
    private val scope = CoroutineScope(SupervisorJob() + dispatcher)
    private val listeners = ArrayList<HostConnectionListener>()
    private val events = Channel<() -> Unit>(Channel.UNLIMITED)
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val version = MutableStateFlow(0L)

    private val sessions = LinkedHashMap<HostId, ViaSession>()
    private val routes = HashMap<HostId, ActiveRoute>()
    private val opening = HashSet<HostId>()
    private val relayOnly = LinkedHashMap<HostId, RelayOnlyEntry>()
    // A returning origin must never reuse a handoff generation, even after its
    // last visible generation has been discarded.
    private var nextRelayOnlyGeneration = 0L
    private val relayCounters = HashMap<HostId, Long>()
    private val savedRelayCounters = HashMap<HostId, Pair<Long, Long>>()
    private var started = false
    private var closed = false

    @Volatile
    private var cached: Pair<Pair<ConnectionRegistrySnapshot, Long>, ConnectionRegistrySnapshot>? = null

    /**
     * The merged observation. `value` is computed synchronously from the
     * registry's current snapshot, so it never lags a registry change.
     */
    public val snapshot: StateFlow<ConnectionRegistrySnapshot> = MergedSnapshot()

    private val directListener = object : HostConnectionListener {
        override fun onAppChannelAvailable(channel: HostAppChannel) = onDirectAvailable(channel)
        override fun onContentChannelAvailable(channel: HostContentChannel) {
            val mapped = HostContentChannel(
                channel.hostId,
                channel.endpoint,
                directGeneration(channel.generation),
                channel.peerFingerprint,
                channel.channel,
            )
            enqueue { listeners().forEach { it.onContentChannelAvailable(mapped) } }
        }
        override fun onChannelLost(lost: HostChannelLost) = onDirectLost(lost)
    }

    /** Begin observing the registry. Idempotent. */
    public fun start() {
        synchronized(lock) {
            if (started || closed) return
            started = true
        }
        source.addListener(directListener)
        scope.launch { for (event in events) runCatching { event() } }
        scope.launch {
            for (signal in wake) {
                try {
                    reconcile()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Throwable) {
                    // One failed pass changes nothing; the next signal retries.
                }
            }
        }
        scope.launch { source.snapshot.collect { wake.trySend(Unit) } }
    }

    /** Withdraw every relayed route and stop. The registry is not touched. */
    public fun close() {
        val owned = synchronized(lock) {
            if (closed) return
            closed = true
            val active = routes.values.toList()
            routes.clear()
            relayOnly.clear()
            relayCounters.clear()
            sessions.values.forEach { it.jobs.forEach(Job::cancel) }
            sessions.clear()
            active.forEach { it.live = false }
            active
        }
        source.removeListener(directListener)
        scope.cancel()
        // Streams end with their relay connections; these closes are bounded and
        // run outside the cancelled scope so a live relay is still told.
        if (owned.isNotEmpty()) {
            CoroutineScope(Dispatchers.Default).launch {
                for (route in owned) {
                    for (channel in route.content.toList() + route.channel) runCatching { channel.close() }
                }
            }
        }
    }

    public fun addListener(listener: HostConnectionListener) {
        synchronized(lock) { if (!listeners.contains(listener)) listeners += listener }
    }

    public fun removeListener(listener: HostConnectionListener) {
        synchronized(lock) { listeners -= listener }
    }

    /**
     * Open one content channel for [hostId] on the route that currently serves it.
     *
     * A relayed entry opens a relayed content stream through the same coordinator
     * its roster uses; a direct entry delegates to the registry unchanged. Either
     * way the returned generation is the entry's published generation.
     */
    public suspend fun openContentChannel(hostId: HostId): HostContentChannelResult {
        val active = synchronized(lock) {
            if (closed) return HostContentChannelResult.Refused(HostCommandRefusal.NOT_RUNNING)
            routes[hostId]?.takeIf { it.live && !directConnected(hostId) }
        }
        if (active == null) {
            if (isRelayOnly(hostId)) {
                return HostContentChannelResult.Refused(HostCommandRefusal.NOT_CONNECTED, HostConnectionReason.CONNECTION_LOST)
            }
            return when (val result = source.openContentChannel(hostId)) {
                is HostContentChannelResult.Opened -> HostContentChannelResult.Opened(
                    HostContentChannel(
                        result.channel.hostId,
                        result.channel.endpoint,
                        directGeneration(result.channel.generation),
                        result.channel.peerFingerprint,
                        result.channel.channel,
                    ),
                )
                else -> result
            }
        }
        val stream = try {
            active.via.routes.open(PeerAppLane.CONTENT, active.keyId, active.guard, active.adLifetime)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: PeerTransportException) {
            return HostContentChannelResult.Refused(HostCommandRefusal.NOT_CONNECTED, HostConnectionReason.CONNECTION_LOST)
        }
        val accepted = synchronized(lock) {
            if (!closed && routes[hostId] === active && active.live) {
                active.content += stream
                true
            } else {
                false
            }
        }
        if (!accepted) {
            runCatching { stream.close() }
            return HostContentChannelResult.Refused(HostCommandRefusal.NOT_CONNECTED, HostConnectionReason.CONNECTION_LOST)
        }
        scope.launch {
            try {
                stream.closed.await()
            } finally {
                synchronized(lock) { active.content.remove(stream) }
            }
        }
        val handoff = HostContentChannel(hostId, active.endpoint, active.generation, active.fingerprint, stream)
        enqueue { listeners().forEach { it.onContentChannelAvailable(handoff) } }
        return HostContentChannelResult.Opened(handoff)
    }

    // ------------------------------------------------------------ direct events

    private fun onDirectAvailable(channel: HostAppChannel) {
        val withdrawn = synchronized(lock) sync@{
            if (closed) return
            // The registry publishes before it notifies, outside its lock, so a late
            // handoff can arrive after a newer one. Only the registry's current
            // connected generation may change session ownership or withdraw a relay.
            val raw = source.snapshot.value.hosts.firstOrNull { it.hostId == channel.hostId }
            val existing = sessions[channel.hostId]
            val current = raw != null && raw.phase == HostConnectionPhase.CONNECTED && raw.generation == channel.generation &&
                (existing == null || existing.rawGeneration <= channel.generation)
            if (!current) {
                // Stale: forwarded below for the consumer's own generation fence only.
                return@sync null
            }
            if (existing != null && (existing.rawGeneration != channel.generation || existing.routes !== channel.routes)) {
                sessions.remove(channel.hostId)
                existing.jobs.forEach(Job::cancel)
            }
            val routesSession = channel.routes
            if (routesSession != null && sessions[channel.hostId] == null) {
                val via = ViaSession(channel.hostId, channel.generation, routesSession)
                sessions[channel.hostId] = via
                via.jobs += scope.launch { routesSession.advertisements.collect { wake.trySend(Unit) } }
                via.jobs += scope.launch {
                    try {
                        routesSession.closed.await()
                    } finally {
                        onSessionEnded(via)
                    }
                }
            }
            // The direct route is preferred: a relayed route for this same entry is
            // withdrawn before the direct handoff is published.
            val relayed = routes[channel.hostId]
            if (relayed != null) withdrawLocked(relayed) else null
        }
        withdrawn?.let(::emitWithdrawal)
        val mapped = HostAppChannel(
            hostId = channel.hostId,
            endpoint = channel.endpoint,
            generation = directGeneration(channel.generation),
            peerFingerprint = channel.peerFingerprint,
            channel = channel.channel,
        )
        enqueue { listeners().forEach { it.onAppChannelAvailable(mapped) } }
        wake.trySend(Unit)
    }

    private fun onDirectLost(lost: HostChannelLost) {
        val withdrawn = synchronized(lock) {
            if (closed) return
            val via = sessions[lost.hostId]
            if (via != null && via.rawGeneration == lost.generation) dropSessionLocked(via) else emptyList()
        }
        withdrawn.forEach(::emitWithdrawal)
        val mapped = lost.copy(generation = directGeneration(lost.generation))
        enqueue { listeners().forEach { it.onChannelLost(mapped) } }
        wake.trySend(Unit)
    }

    private fun onSessionEnded(via: ViaSession) {
        val withdrawn = synchronized(lock) {
            if (closed || sessions[via.hostId] !== via) return
            dropSessionLocked(via)
        }
        withdrawn.forEach(::emitWithdrawal)
        wake.trySend(Unit)
    }

    /** Remove one relay and every route it carried. Lock held. */
    private fun dropSessionLocked(via: ViaSession): List<ActiveRoute> {
        sessions.remove(via.hostId)
        via.jobs.forEach(Job::cancel)
        val carried = routes.values.filter { it.via === via }
        return carried.mapNotNull { withdrawLocked(it) }
    }

    // ---------------------------------------------------------------- reconcile

    private sealed interface Wanted {
        val target: HostId
        val via: ViaSession
        val ad: PeerRouteAdvertisement
    }

    private data class WantedSaved(override val target: HostId, override val via: ViaSession, override val ad: PeerRouteAdvertisement) : Wanted
    private data class WantedRelayOnly(override val target: HostId, override val via: ViaSession, override val ad: PeerRouteAdvertisement) : Wanted

    private suspend fun reconcile() {
        val (withdrawn, toOpen) = synchronized(lock) {
            if (closed) return
            // The desired view is computed without side effects and installed here,
            // together with its version bump, so no other reader of it (the open
            // completion check, say) can consume a change before it is published.
            val (wanted, nextRelayOnly) = desiredLocked(source.snapshot.value)
            relayCounters.keys.retainAll(nextRelayOnly.keys)
            for (via in sessions.values) via.failed.keys.retainAll(via.routes.advertisements.value.keys)
            val shownChanged = relayOnly != nextRelayOnly
            relayOnly.clear()
            relayOnly.putAll(nextRelayOnly)
            val gone = routes.values.filter { active ->
                val want = wanted[active.hostId]
                // A remove followed by an add is a new advertisement lifetime even when
                // only the final map was observed: the withdrawn streams retire.
                want == null || want.via !== active.via || want.ad.keyId != active.keyId ||
                    want.ad.lifetime != active.adLifetime
            }.mapNotNull { withdrawLocked(it) }
            val open = wanted.values.filter { it.target !in routes && it.target !in opening }
            open.forEach { opening += it.target }
            // Only a visible change republishes; a quiet pass leaves the snapshot alone.
            if (open.isNotEmpty() || shownChanged) version.value += 1
            gone to open
        }
        withdrawn.forEach(::emitWithdrawal)
        // Each open runs on its own, so an open stalled in a relay's writer never
        // holds up later withdrawals. The `opening` reservation stays until the open
        // settles, and the relay session still orders its open controls by id.
        for (want in toOpen) {
            scope.launch {
                try {
                    openRoute(want)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Throwable) {
                    synchronized(lock) { opening -= want.target }
                    wake.trySend(Unit)
                }
            }
        }
    }

    /**
     * Compute the wanted route for every reachable origin and the relay-only
     * entries to show, without publishing either. Lock held; read-only.
     */
    private fun desiredLocked(
        registry: ConnectionRegistrySnapshot,
    ): Pair<Map<HostId, Wanted>, Map<HostId, RelayOnlyEntry>> {
        val wanted = LinkedHashMap<HostId, Wanted>()
        val nextRelayOnly = LinkedHashMap<HostId, RelayOnlyEntry>()
        if (!registry.foreground) return wanted to nextRelayOnly
        val direct = registry.hosts.associateBy { it.hostId }
        // Every saved association pinned to the same origin key is one origin.
        val savedByKey = savedAliases(registry)
        // Candidates per origin, in saved order of the relays that advertise it.
        val candidates = LinkedHashMap<PeerKey, MutableList<Pair<ViaSession, PeerRouteAdvertisement>>>()
        for (host in registry.hosts) {
            val via = sessions[host.hostId] ?: continue
            if (host.phase != HostConnectionPhase.CONNECTED || host.generation != via.rawGeneration) continue
            val self = via.routes.peerKey
            for (ad in via.routes.advertisements.value.values.sortedBy { it.keyId }) {
                val key = keyOrNull(ad.keyId) ?: continue
                if (key == self) continue
                candidates.getOrPut(key) { ArrayList() } += via to ad
            }
        }
        for ((key, offers) in candidates) {
            val aliases = savedByKey[key]
            // A connected direct alias outranks every relay for this origin. Otherwise
            // the alias already relayed keeps its route, else the first saved alias.
            if (aliases != null && aliases.any { it.phase == HostConnectionPhase.CONNECTED }) continue
            val saved = aliases?.let(::preferredAlias)
            val target = saved?.hostId ?: relayHostId(key)
            val open = offers.filter { (via, ad) -> via.failed[ad.keyId] != ad.sequence }
            // A working route is kept rather than moved to another relay.
            val current = routes[target]?.via
            val usable = open.firstOrNull { it.first === current } ?: open.firstOrNull()
            if (saved != null) {
                // Only a connected direct route outranks the relay. An explicit
                // Disconnect or a revoked direct grant ends the direct route only;
                // the relay's authorization is independent of it.
                if (usable != null) wanted[saved.hostId] = WantedSaved(saved.hostId, usable.first, usable.second)
                continue
            }
            val id = target
            val shown = usable ?: offers.first()
            nextRelayOnly[id] = RelayOnlyEntry(
                hostId = id,
                keyId = shown.second.keyId,
                advertisedLabel = shown.second.label,
                fingerprint = key.fingerprint,
                viaHostId = shown.first.hostId,
                viaLabel = direct[shown.first.hostId]?.label ?: "",
            )
            if (usable != null) wanted[id] = WantedRelayOnly(id, usable.first, usable.second)
        }
        // Every saved destination owns one slot even when its roster comes
        // through a relay. Keep established routes stable as new offers arrive.
        // Overflow remains advertised and is reconsidered on the next change.
        val room = (HostCatalog.MAX_HOSTS - registry.hosts.size).coerceAtLeast(0)
        if (nextRelayOnly.size > room) {
            val admitted = nextRelayOnly.keys.sortedBy { id ->
                when (id) {
                    in routes -> 0
                    in opening -> 1
                    in wanted -> 2
                    else -> 3
                }
            }.take(room).toSet()
            for (id in nextRelayOnly.keys) if (id !in admitted) wanted.remove(id)
            nextRelayOnly.keys.retainAll(admitted)
        }
        return wanted to nextRelayOnly
    }

    private suspend fun openRoute(want: Wanted) {
        val holder = RouteGuard()
        val stream: PeerByteChannel? = try {
            want.via.routes.open(PeerAppLane.APP, want.ad.keyId, holder, want.ad.lifetime)
        } catch (cancellation: CancellationException) {
            synchronized(lock) { opening -= want.target }
            throw cancellation
        } catch (_: Throwable) {
            null
        }
        val handoff = synchronized(lock) sync@{
            opening -= want.target
            if (stream == null) {
                want.via.recordFailure(want.ad.keyId, want.ad.sequence)
                version.value += 1
                return@sync null
            }
            val registry = source.snapshot.value
            val stillWanted = !closed && sessions[want.via.hostId] === want.via &&
                desiredLocked(registry).first[want.target]?.let {
                    it.via === want.via && it.ad.keyId == want.ad.keyId && it.ad.lifetime == want.ad.lifetime
                } == true &&
                want.target !in routes
            if (!stillWanted) return@sync null
            val generation = nextGenerationLocked(want, registry) ?: return@sync null
            val endpoint = registry.hosts.firstOrNull { it.hostId == want.target }?.endpoint
            val origin = keyOrNull(want.ad.keyId) ?: return@sync null
            val active = ActiveRoute(
                hostId = want.target,
                via = want.via,
                keyId = want.ad.keyId,
                adSequence = want.ad.sequence,
                adLifetime = want.ad.lifetime,
                channel = stream,
                generation = generation,
                endpoint = endpoint,
                fingerprint = origin.fingerprint,
                guard = holder,
            )
            holder.route = active
            routes[want.target] = active
            version.value += 1
            active
        }
        if (handoff == null) {
            if (stream != null) runCatching { stream.close() }
            wake.trySend(Unit)
            return
        }
        scope.launch {
            try {
                stream!!.closed.await()
            } finally {
                onRouteEnded(handoff)
            }
        }
        val channel = HostAppChannel(handoff.hostId, handoff.endpoint, handoff.generation, handoff.fingerprint, handoff.channel)
        enqueue { listeners().forEach { it.onAppChannelAvailable(channel) } }
    }

    /** A relayed roster stream ended: refused, closed by its origin, or torn down. */
    private fun onRouteEnded(active: ActiveRoute) {
        val withdrawn = synchronized(lock) {
            if (closed || routes[active.hostId] !== active) return
            if (sessions[active.via.hostId] === active.via) {
                // Not retried until the coordinator advertises this origin again.
                active.via.recordFailure(active.keyId, active.adSequence)
            }
            withdrawLocked(active)
        }
        withdrawn?.let(::emitWithdrawal)
        wake.trySend(Unit)
    }

    private fun nextGenerationLocked(want: Wanted, registry: ConnectionRegistrySnapshot): Long? = when (want) {
        is WantedRelayOnly -> {
            val next = ++nextRelayOnlyGeneration
            relayCounters[want.target] = next
            next
        }
        is WantedSaved -> {
            val raw = registry.hosts.firstOrNull { it.hostId == want.target }?.generation
            if (raw == null) {
                null
            } else {
                val (epoch, used) = savedRelayCounters[want.target] ?: (raw to 0L)
                val n = if (epoch == raw) used + 1 else 1L
                if (n > MAX_RELAY_SLOT) {
                    null
                } else {
                    savedRelayCounters[want.target] = raw to n
                    (raw shl GENERATION_SHIFT) + n
                }
            }
        }
    }

    /** Retire one active route. Lock held; the caller emits the loss. */
    private fun withdrawLocked(active: ActiveRoute): ActiveRoute? {
        if (routes[active.hostId] !== active) return null
        routes.remove(active.hostId)
        active.live = false
        version.value += 1
        return active
    }

    private fun emitWithdrawal(active: ActiveRoute) {
        closeQuietly(active)
        val lost = HostChannelLost(
            hostId = active.hostId,
            endpoint = active.endpoint,
            generation = active.generation,
            reason = HostConnectionReason.CONNECTION_LOST,
            stale = false,
        )
        enqueue { listeners().forEach { it.onChannelLost(lost) } }
    }

    private fun closeQuietly(active: ActiveRoute) {
        val owned = synchronized(lock) { active.content.toList() + active.channel }
        scope.launch {
            for (channel in owned) {
                try {
                    channel.close()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Throwable) {
                    // Already ended.
                }
            }
        }
    }

    // ------------------------------------------------------------------ merge

    private fun merged(): ConnectionRegistrySnapshot {
        val registry = source.snapshot.value
        val stamp = version.value
        cached?.let { (inputs, value) -> if (inputs.first === registry && inputs.second == stamp) return value }
        val value = synchronized(lock) { mergeLocked(registry, stamp) }
        cached = (registry to stamp) to value
        return value
    }

    /** Saved associations grouped by their exact remembered origin key, in saved order. */
    private fun savedAliases(registry: ConnectionRegistrySnapshot): Map<PeerKey, List<HostConnectionSnapshot>> =
        registry.hosts
            .mapNotNull { host -> source.rememberedKeyId(host.hostId)?.let(::keyOrNull)?.let { it to host } }
            .groupBy({ it.first }, { it.second })

    /**
     * The one alias that owns an origin: a directly connected alias first, then
     * the alias already relayed, else the first saved. Lock held.
     */
    private fun preferredAlias(aliases: List<HostConnectionSnapshot>): HostConnectionSnapshot =
        aliases.firstOrNull { it.phase == HostConnectionPhase.CONNECTED }
            ?: aliases.firstOrNull { it.hostId in routes } ?: aliases.first()

    private fun mergeLocked(registry: ConnectionRegistrySnapshot, stamp: Long): ConnectionRegistrySnapshot {
        val labels = registry.hosts.associate { it.hostId to it.label }
        // Other aliases of the same exact origin stay listed for address management
        // but never own sessions, so one origin is never shown twice.
        val secondaryIds = savedAliases(registry).values.flatMapTo(HashSet()) { aliases ->
            val preferred = preferredAlias(aliases).hostId
            aliases.map { it.hostId }.filter { it != preferred }
        }
        val hosts = ArrayList<HostConnectionSnapshot>(registry.hosts.size + relayOnly.size)
        for (host in registry.hosts) {
            val active = routes[host.hostId]?.takeIf { it.live }
            hosts += (if (active != null && host.phase != HostConnectionPhase.CONNECTED) {
                host.copy(
                    phase = HostConnectionPhase.CONNECTED,
                    directPhase = host.phase,
                    reason = HostConnectionReason.NONE,
                    generation = active.generation,
                    peerFingerprint = active.fingerprint,
                    relay = HostRelayRoute(active.via.hostId, labels[active.via.hostId] ?: "", active.fingerprint),
                )
            } else {
                host.copy(generation = directGeneration(host.generation))
            }).copy(preferredOwner = host.hostId !in secondaryIds)
        }
        if (registry.foreground) {
            // A saved host can claim a slot before the dispatcher retires the
            // displaced stream. Project only the entries reconciliation will
            // keep, using the same registry snapshot and route priorities.
            val visible = if (registry.hosts.size + relayOnly.size > HostCatalog.MAX_HOSTS) {
                val admitted = desiredLocked(registry).second
                relayOnly.values.filter { it.hostId in admitted }
            } else relayOnly.values
            val bases = visible.associate { it.hostId to displayBase(it) }
            val taken = registry.hosts.mapTo(HashSet()) { it.label }
            val counts = bases.values.groupingBy { it }.eachCount()
            val ordered = visible.sortedWith(
                compareBy<RelayOnlyEntry>({ bases.getValue(it.hostId).lowercase() }, { it.keyId }),
            )
            for (entry in ordered) {
                val base = bases.getValue(entry.hostId)
                val label = if (base in taken || (counts[base] ?: 0) > 1) disambiguate(base, entry.fingerprint) else base
                val active = routes[entry.hostId]?.takeIf { it.live }
                val phase = when {
                    active != null -> HostConnectionPhase.CONNECTED
                    entry.hostId in opening -> HostConnectionPhase.CONNECTING
                    else -> HostConnectionPhase.DISCONNECTED
                }
                hosts += HostConnectionSnapshot(
                    hostId = entry.hostId,
                    endpoint = null,
                    label = label,
                    phase = phase,
                    reason = when (phase) {
                        HostConnectionPhase.CONNECTING -> HostConnectionReason.CONNECTING
                        HostConnectionPhase.DISCONNECTED -> HostConnectionReason.CONNECTION_LOST
                        else -> HostConnectionReason.NONE
                    },
                    generation = active?.generation ?: (relayCounters[entry.hostId] ?: 0L),
                    previouslyConnected = false,
                    reconnectSuppressed = false,
                    autoEligible = false,
                    peerFingerprint = if (active != null) entry.fingerprint else null,
                    relay = HostRelayRoute(
                        viaHostId = active?.via?.hostId ?: entry.viaHostId,
                        viaLabel = labels[active?.via?.hostId ?: entry.viaHostId] ?: entry.viaLabel,
                        originFingerprint = entry.fingerprint,
                    ),
                )
            }
        }
        return registry.copy(generation = registry.generation + stamp, hosts = hosts)
    }

    // ---------------------------------------------------------------- helpers

    /** An admitted display label close to the advertised one. */
    private fun displayBase(entry: RelayOnlyEntry): String = friendlyLabel(entry.advertisedLabel, entry.fingerprint)

    private fun directConnected(hostId: HostId): Boolean =
        source.snapshot.value.hosts.firstOrNull { it.hostId == hostId }?.phase == HostConnectionPhase.CONNECTED

    private fun isRelayOnly(hostId: HostId): Boolean = synchronized(lock) { hostId in relayOnly }

    private fun listeners(): List<HostConnectionListener> = synchronized(lock) { listeners.toList() }

    private fun enqueue(event: () -> Unit) {
        events.trySend(event)
    }

    @OptIn(ExperimentalForInheritanceCoroutinesApi::class)
    private inner class MergedSnapshot : StateFlow<ConnectionRegistrySnapshot> {
        override val value: ConnectionRegistrySnapshot
            get() = merged()

        override val replayCache: List<ConnectionRegistrySnapshot>
            get() = listOf(value)

        override suspend fun collect(collector: FlowCollector<ConnectionRegistrySnapshot>): Nothing {
            combine(source.snapshot, version) { _, _ -> merged() }
                .distinctUntilChanged { old, new -> old === new }
                .collect(collector)
            awaitCancellation()
        }
    }

    private class ViaSession(
        val hostId: HostId,
        val rawGeneration: Long,
        val routes: PeerRouteSession,
    ) {
        val jobs = ArrayList<Job>()

        /**
         * Refused origins by advertisement sequence. Sequences restart on every
         * coordinator connection, so a refusal is meaningful only to this session.
         * Guarded by the directory lock.
         */
        val failed = HashMap<String, Long>()

        fun recordFailure(keyId: String, sequence: Long) {
            // An open can finish after the origin was withdrawn or re-advertised.
            val current = routes.advertisements.value
            failed.keys.retainAll(current.keys)
            if (current[keyId]?.sequence == sequence) failed[keyId] = sequence
        }
    }

    private data class RelayOnlyEntry(
        val hostId: HostId,
        val keyId: String,
        val advertisedLabel: String,
        val fingerprint: String,
        val viaHostId: HostId,
        val viaLabel: String,
    )

    private class ActiveRoute(
        val hostId: HostId,
        val via: ViaSession,
        val keyId: String,
        val adSequence: Long,
        val adLifetime: Long,
        val channel: PeerByteChannel,
        val generation: Long,
        val endpoint: io.github.rfairburn.pireviewgate.core.hosts.Endpoint?,
        val fingerprint: String,
        val guard: PeerSendGuard,
    ) {
        @Volatile
        var live: Boolean = true
        val content = ArrayList<PeerByteChannel>()
    }

    /**
     * Send guard of every relayed stream of one route: admitted only while that
     * exact route is still the live route of its entry.
     */
    private class RouteGuard : PeerSendGuard {
        @Volatile
        var route: ActiveRoute? = null

        override fun allows(): Boolean = route?.live ?: true

        override fun epoch(): Long = route?.generation ?: 0L
    }

    public companion object {
        internal const val GENERATION_SHIFT: Int = 20
        private const val DIRECT_SLOT: Long = (1L shl GENERATION_SHIFT) - 1L
        private const val MAX_RELAY_SLOT: Long = DIRECT_SLOT - 1L
        private const val RELAY_ID_PREFIX = "relay-"

        /** Published generation of a direct entry at registry epoch [raw]. */
        public fun directGeneration(raw: Long): Long = (raw shl GENERATION_SHIFT) or DIRECT_SLOT

        /** Stable local id of a relay-only origin, derived only from its exact key. */
        public fun relayHostId(origin: PeerKey): HostId = HostId.parse(RELAY_ID_PREFIX + origin.fingerprint)

        private fun keyOrNull(keyId: String): PeerKey? = try {
            PeerKey.fromKeyId(keyId)
        } catch (_: PeerTransportException) {
            null
        }

        private val DISALLOWED = Regex("[^0-9A-Za-z ._@:()\\-]")
        private val SPACES = Regex(" {2,}")
        private const val SHORT_FINGERPRINT = 8

        /** Map an advertised label onto the admitted label alphabet and bound. */
        internal fun friendlyLabel(advertised: String, fingerprint: String): String {
            var text = advertised.replace(DISALLOWED, " ").replace(SPACES, " ").trim()
            text = fitLabel(text, HostLabel.MAX_LABEL_BYTES)
            return if (HostLabel.isValid(text)) text else "Host " + fingerprint.take(SHORT_FINGERPRINT)
        }

        /** Distinguish identical names by a stable short fingerprint suffix. */
        internal fun disambiguate(base: String, fingerprint: String): String {
            val suffix = " (" + fingerprint.take(SHORT_FINGERPRINT) + ")"
            val head = fitLabel(base, HostLabel.MAX_LABEL_BYTES - suffix.length).trimEnd()
            val text = head + suffix
            return if (HostLabel.isValid(text)) text else "Host" + suffix
        }

        private fun fitLabel(text: String, maxBytes: Int): String {
            // The admitted alphabet is ASCII, so one character is one byte.
            return if (text.length <= maxBytes) text else text.substring(0, maxBytes).trimEnd()
        }
    }
}
