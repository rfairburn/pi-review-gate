package io.github.rfairburn.pireviewgate.core.client.runtime

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.selects.select

/**
 * Send one lane signal unless its current driver has already completed.
 *
 * The owner and signal are suppliers so each lane keeps its own read and creation
 * timing. Cancellation is never converted into an ordinary refusal; other failures
 * retain the lanes' existing "not delivered" result.
 */
internal suspend fun <T> sendDriverRequest(
    driver: () -> Job?,
    signals: Channel<T>,
    signal: () -> T,
): Boolean = try {
    val owner = driver()
    if (owner == null) {
        false
    } else {
        // A queue the driver will never drain again is refused, not waited on.
        select<Boolean> {
            owner.onJoin { false }
            signals.onSend(signal()) { channel -> !channel.isClosedForSend }
        }
    }
} catch (cancellation: CancellationException) {
    throw cancellation
} catch (ignored: Throwable) {
    false
}

/** Await a lane reply, or its lane-specific refusal when the owner completes first. */
internal suspend fun <R> awaitDriverReply(
    owner: Job,
    reply: Deferred<R>,
    onStopped: () -> R,
): R = select<R> {
    reply.onAwait { it }
    owner.onJoin { onStopped() }
}
