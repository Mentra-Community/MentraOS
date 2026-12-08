package com.mentra.bluetoothsdk.sgcs

import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The paced queue of BLE writes to the glasses, one entry per GATT write.
 *
 * A command that waits for a reply must not count the time it spends here: right after connect
 * the queue can hold a dozen writes paced 160 ms apart. So a write can carry [Entry.onDequeued],
 * which runs once when the write leaves the queue — handed to GATT, or dropped with its BLE
 * session — and whoever waits for a reply starts its timer there. Because a dropped write runs it
 * too, a timer armed there always runs, and the wait always ends.
 */
internal class BleSendQueue<T> {
    class Entry<T>(
            val payload: T,
            val sessionGeneration: Long,
            private val onDequeued: (() -> Unit)? = null,
    ) {
        private val dequeued = AtomicBoolean(false)

        /** The write left the queue; runs [onDequeued] the first time only. */
        fun leftQueue() {
            if (dequeued.compareAndSet(false, true)) onDequeued?.invoke()
        }
    }

    private val entries = ConcurrentLinkedQueue<Entry<T>>()

    val size: Int
        get() = entries.size

    fun add(entry: Entry<T>) {
        entries.add(entry)
    }

    fun peek(): T? = entries.peek()?.payload

    /** The queued writes, first to leave first. */
    fun snapshot(): List<Entry<T>> = entries.toList()

    /**
     * The next write of [currentGeneration]. Writes of an earlier BLE session leave the queue
     * unsent: [onStale] reports each, then they count as dequeued.
     */
    fun poll(currentGeneration: Long, onStale: (Entry<T>) -> Unit = {}): Entry<T>? {
        while (true) {
            val entry = entries.poll() ?: return null
            if (entry.sessionGeneration == currentGeneration) return entry
            onStale(entry)
            entry.leftQueue()
        }
    }

    /** Drops every queued write, each counting as dequeued. */
    fun clear() {
        while (true) {
            val entry = entries.poll() ?: return
            entry.leftQueue()
        }
    }
}
