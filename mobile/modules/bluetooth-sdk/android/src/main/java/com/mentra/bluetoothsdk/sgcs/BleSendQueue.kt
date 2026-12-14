package com.mentra.bluetoothsdk.sgcs

/**
 * The paced queue of BLE writes to the glasses, one entry per GATT write.
 *
 * A command that waits for a reply must not count the time it spends here: right after connect
 * the queue can hold a dozen writes paced 160 ms apart. So a write can carry callbacks that run
 * once when it leaves the queue — handed to GATT, or dropped with its BLE session — and whoever
 * waits for a reply starts its timer there. Because a dropped write runs them too, a timer armed
 * there always runs, and the wait always ends.
 */
internal class BleSendQueue<T> {
    class Entry<T>(
            val payload: T,
            val sessionGeneration: Long,
            onDequeued: (() -> Unit)? = null,
    ) {
        private val callbacks = mutableListOf<() -> Unit>().apply { onDequeued?.let(::add) }
        private var dequeued = false

        /** Runs [callback] when this write leaves the queue, or now if it already has. */
        fun whenDequeued(callback: () -> Unit) {
            val now = synchronized(this) { dequeued.also { if (!it) callbacks += callback } }
            if (now) callback()
        }

        /** The write left the queue; runs its callbacks the first time only. */
        fun leftQueue() {
            val toRun =
                    synchronized(this) {
                        if (dequeued) return
                        dequeued = true
                        callbacks.toList().also { callbacks.clear() }
                    }
            toRun.forEach { it() }
        }
    }

    private val entries = ArrayDeque<Entry<T>>()

    val size: Int
        get() = synchronized(entries) { entries.size }

    fun add(entry: Entry<T>) {
        synchronized(entries) { entries.addLast(entry) }
    }

    /** Puts [entry] back at the head, to leave the queue next. */
    fun addFirst(entry: Entry<T>) {
        synchronized(entries) { entries.addFirst(entry) }
    }

    fun peek(): T? = synchronized(entries) { entries.firstOrNull()?.payload }

    /**
     * Runs [callback] once every write queued so far has left the queue, or now if it is empty.
     * The queue is first in, first out, so that is when the last of them leaves.
     */
    fun afterQueuedWritesLeave(callback: () -> Unit) {
        val tail = synchronized(entries) { entries.lastOrNull() }
        if (tail == null) callback() else tail.whenDequeued(callback)
    }

    /** The queued writes, first to leave first. */
    fun snapshot(): List<Entry<T>> = synchronized(entries) { entries.toList() }

    /**
     * The first write of [currentGeneration] that [mayStart]. A write that may not start yet keeps
     * its place, and the writes behind it are not held up. Writes of an earlier BLE session leave
     * the queue unsent: [onStale] reports each, then they count as dequeued.
     */
    fun poll(
            currentGeneration: Long,
            onStale: (Entry<T>) -> Unit = {},
            mayStart: (T) -> Boolean = { true },
    ): Entry<T>? {
        val stale = mutableListOf<Entry<T>>()
        val taken =
                synchronized(entries) {
                    val iterator = entries.iterator()
                    var found: Entry<T>? = null
                    while (found == null && iterator.hasNext()) {
                        val entry = iterator.next()
                        if (entry.sessionGeneration != currentGeneration) {
                            iterator.remove()
                            stale += entry
                        } else if (mayStart(entry.payload)) {
                            iterator.remove()
                            found = entry
                        }
                    }
                    found
                }
        stale.forEach {
            onStale(it)
            it.leftQueue()
        }
        return taken
    }

    /** Drops every queued write, each counting as dequeued. */
    fun clear() {
        val dropped = synchronized(entries) { entries.toList().also { entries.clear() } }
        dropped.forEach { it.leftQueue() }
    }
}
