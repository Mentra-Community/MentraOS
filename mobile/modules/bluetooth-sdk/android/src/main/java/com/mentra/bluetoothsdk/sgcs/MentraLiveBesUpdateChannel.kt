package com.mentra.bluetoothsdk.sgcs

import java.io.Closeable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * The BES update channel of the Mentra Live Bluetooth link: the BES's own update service (GATT
 * 6666/7777), which ends at the BES, not at the ASG client. It rides the link's one GATT client;
 * nothing else opens a GATT client for the glasses.
 *
 * Calls block, so a caller runs them off the link's threads. A dropped link fails every call in
 * progress and every later one.
 */
internal interface BesUpdateChannel : Closeable {
    /** The largest write the link carries (its ATT MTU less the header). */
    val maxWriteSize: Int
    val isConnected: Boolean

    /** Writes [frame] with a response. Returns once the BES took it; throws when it didn't or the link dropped. */
    fun write(frame: ByteArray)

    /** The next notification, or null after [timeoutMs]. Throws once the link has dropped. */
    fun nextNotification(timeoutMs: Long): ByteArray?

    /** Whether the link dropped within [timeoutMs], as the BES does to reboot. */
    fun awaitLinkLost(timeoutMs: Long): Boolean
}

/** How the channel reaches the link's GATT client: each operation joins the link's one queue of GATT operations. */
internal interface BesUpdateGatt {
    fun queueWrite(frame: ByteArray)
    fun queueSubscription(enable: Boolean)
    /** The channel closed: the link stops routing to it. */
    fun release(channel: MentraLiveBesUpdateChannel)
}

internal class MentraLiveBesUpdateChannel(
    private val gatt: BesUpdateGatt,
    override val maxWriteSize: Int,
    private val operationTimeoutMs: Long = 8_000,
) : BesUpdateChannel {
    private sealed class Completion {
        data class Written(val status: Int) : Completion()
        data class Subscribed(val status: Int) : Completion()
        object Lost : Completion()
    }

    private val completions = LinkedBlockingQueue<Completion>()
    private val notifications = LinkedBlockingQueue<ByteArray>()
    private val linkLost = CountDownLatch(1)
    @Volatile private var subscribed = false
    @Volatile private var closed = false

    override val isConnected: Boolean get() = linkLost.count != 0L

    /** Subscribes to the BES's notifications. */
    fun open() {
        gatt.queueSubscription(true)
        val status = (await("enable notifications") as Completion.Subscribed).status
        check(status == GATT_SUCCESS) { "Enabling BES update notifications failed (GATT $status)" }
        subscribed = true
    }

    override fun write(frame: ByteArray) {
        check(frame.size <= maxWriteSize) { "A ${frame.size}-byte frame is larger than one write ($maxWriteSize)" }
        check(isConnected) { "The Bluetooth link dropped" }
        gatt.queueWrite(frame)
        val status = (await("write") as Completion.Written).status
        check(status == GATT_SUCCESS) { "The BES refused a write (GATT $status)" }
    }

    override fun nextNotification(timeoutMs: Long): ByteArray? {
        val next = notifications.poll(timeoutMs, TimeUnit.MILLISECONDS) ?: return null
        check(next.isNotEmpty()) { "The Bluetooth link dropped" }
        return next
    }

    override fun awaitLinkLost(timeoutMs: Long): Boolean = linkLost.await(timeoutMs, TimeUnit.MILLISECONDS)

    override fun close() {
        if (closed) return
        closed = true
        try {
            // The link outlives the update: hand the BES's update datapath back.
            if (subscribed && isConnected) {
                runCatching {
                    gatt.queueSubscription(false)
                    await("release notifications", 3_000)
                }
            }
        } finally {
            gatt.release(this)
        }
    }

    private fun await(step: String, timeoutMs: Long = operationTimeoutMs): Completion {
        val result = completions.poll(timeoutMs, TimeUnit.MILLISECONDS)
        checkNotNull(result) { "Timed out: $step" }
        check(result !is Completion.Lost) { "The Bluetooth link dropped during $step" }
        return result
    }

    // The link's side, from its GATT callbacks.

    fun onWritten(status: Int) {
        completions.offer(Completion.Written(status))
    }

    fun onSubscribed(status: Int) {
        completions.offer(Completion.Subscribed(status))
    }

    fun onNotification(value: ByteArray) {
        if (value.isNotEmpty()) notifications.offer(value.copyOf())
    }

    fun onLinkLost() {
        if (linkLost.count == 0L) return
        linkLost.countDown()
        completions.offer(Completion.Lost)
        notifications.offer(byteArrayOf())
    }

    private companion object {
        const val GATT_SUCCESS = 0
    }
}
