package com.mentra.bluetoothsdk.sgcs

import java.util.concurrent.ConcurrentHashMap

/**
 * Mentra Live messages waiting for their `msg_ack`, and the callers waiting on their outcome. A
 * message is retried on each ACK timeout ([MentraLiveDeliveryPolicy.ackTimeoutAction]) until
 * [maxRetries], then given up on; one whose BLE session ended is dropped. Either way it leaves
 * tracking undelivered. Safe to call from any thread.
 */
internal class MentraLiveAckTracker(
        private val scheduler: MentraLiveScheduler,
        /** The current BLE session's generation. */
        private val currentGeneration: () -> Long,
        private val maxRetries: Int,
        /** The ACK timeout of a retry, from when it left the send queue. */
        private val retryAckTimeoutMs: Long,
        /** Sends [data] again; [onSent] runs once it left the send queue. */
        private val resend: (data: String, wakeup: Boolean, generation: Long, onSent: () -> Unit) -> Unit,
        /** Every retry of message [messageId] went unacknowledged. */
        private val gaveUp: (messageId: Long, data: String) -> Unit,
        private val log: (String) -> Unit,
        private val warn: (String) -> Unit,
) {
    private class Pending(
            val data: String,
            val retryCount: Int,
            val sessionGeneration: Long,
            /** A retry is the same message: it wakes the glasses as the first send did. */
            val wakeup: Boolean,
    )

    private val pending = ConcurrentHashMap<Long, Pending>()

    // Callers waiting until a message was delivered or given up on, by mId, and the outcomes of
    // recently finished messages, for a caller that registers after its message finished.
    // Guarded by outcomesLock.
    private val outcomesLock = Any()
    private val waiters = HashMap<Long, MutableList<(Boolean) -> Unit>>()
    private val recentOutcomes =
            object : LinkedHashMap<Long, Boolean>() {
                override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Long, Boolean>) = size > 64
            }

    /** Messages waiting for their ACK. */
    val size: Int
        get() = pending.size

    fun isTracking(messageId: Long): Boolean = pending.containsKey(messageId)

    /** Waits for message [messageId]'s ACK; its first timer starts with [armTimeout]. */
    fun track(messageId: Long, data: String, sessionGeneration: Long, wakeup: Boolean) {
        pending[messageId] = Pending(data, 0, sessionGeneration, wakeup)
    }

    /** Checks for message [messageId]'s ACK [timeoutMs] from now, for its send in [sessionGeneration]. */
    fun armTimeout(messageId: Long, sessionGeneration: Long, timeoutMs: Long) {
        scheduler.schedule(timeoutMs) { checkAck(messageId, sessionGeneration) }
    }

    /** The message was not sent: it leaves tracking undelivered. */
    fun drop(messageId: Long) {
        if (pending.remove(messageId) != null) finish(messageId, false)
    }

    /** Its ACK arrived. Returns how many retries it took, or null for an untracked message. */
    fun acknowledge(messageId: Long): Int? {
        val message = pending.remove(messageId) ?: return null
        finish(messageId, true)
        return message.retryCount
    }

    /** Every tracked message leaves tracking undelivered. Returns how many there were. */
    fun clear(): Int {
        val count = pending.size
        pending.keys.toList().forEach { id -> if (pending.remove(id) != null) finish(id, false) }
        return count
    }

    /** Runs [delivered] with message [messageId]'s outcome once known, or now if it already is. */
    fun whenFinished(messageId: Long, delivered: (Boolean) -> Unit) {
        val outcome =
                synchronized(outcomesLock) {
                    recentOutcomes[messageId]
                            ?: run {
                                waiters.getOrPut(messageId) { mutableListOf() } += delivered
                                null
                            }
                }
        outcome?.let(delivered)
    }

    private fun finish(messageId: Long, delivered: Boolean) {
        val waiting =
                synchronized(outcomesLock) {
                    recentOutcomes[messageId] = delivered
                    waiters.remove(messageId)
                }
        waiting?.forEach { it(delivered) }
    }

    private fun checkAck(messageId: Long, sessionGeneration: Long) {
        val message = pending[messageId] ?: return
        val action =
                MentraLiveDeliveryPolicy.ackTimeoutAction(
                        messageGeneration = message.sessionGeneration,
                        timerGeneration = sessionGeneration,
                        currentGeneration = currentGeneration(),
                        retryCount = message.retryCount,
                        maxRetries = maxRetries,
                )
        when (action) {
            MentraLiveDeliveryPolicy.AckTimeoutAction.NONE -> Unit
            MentraLiveDeliveryPolicy.AckTimeoutAction.RETRY -> {
                warn("⏰ ACK timeout for message $messageId (attempt ${message.retryCount})")
                log("LIVE: 🔄 Retrying message $messageId (attempt ${message.retryCount + 1}/$maxRetries)")
                retry(messageId, sessionGeneration)
            }
            MentraLiveDeliveryPolicy.AckTimeoutAction.GIVE_UP -> {
                warn("⏰ ACK timeout for message $messageId (attempt ${message.retryCount})")
                if (pending.remove(messageId, message)) finish(messageId, false)
                gaveUp(messageId, message.data)
            }
            MentraLiveDeliveryPolicy.AckTimeoutAction.DROP_STALE -> {
                if (pending.remove(messageId, message)) finish(messageId, false)
            }
        }
    }

    private fun retry(messageId: Long, sessionGeneration: Long) {
        val message = pending[messageId]
        if (message == null) {
            warn("Message $messageId no longer tracked for retry")
            return
        }
        if (message.sessionGeneration != sessionGeneration || sessionGeneration != currentGeneration()) {
            if (pending.remove(messageId, message)) finish(messageId, false)
            log("LIVE: Dropping stale ACK retry for message $messageId")
            return
        }
        if (message.retryCount >= maxRetries) {
            if (pending.remove(messageId, message)) finish(messageId, false)
            gaveUp(messageId, message.data)
            return
        }

        val retried = Pending(message.data, message.retryCount + 1, sessionGeneration, message.wakeup)
        // Replace only the entry inspected above. An ACK or disconnect may have removed it.
        if (!pending.replace(messageId, message, retried)) return
        if (sessionGeneration != currentGeneration()) {
            if (pending.remove(messageId, retried)) finish(messageId, false)
            return
        }

        log("LIVE: 📤 Retrying message $messageId (attempt ${retried.retryCount})")
        // The next ACK check starts once the retry has left the send queue.
        resend(message.data, message.wakeup, sessionGeneration) {
            armTimeout(messageId, sessionGeneration, retryAckTimeoutMs)
        }
    }
}
