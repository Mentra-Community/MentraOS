package com.mentra.bluetoothsdk.sgcs

/** A [MentraLiveScheduler] on a fake clock: [advanceBy] runs what falls due, in time order. */
internal class FakeMentraLiveScheduler : MentraLiveScheduler {
    private class Task(val dueAt: Long, val order: Long, val block: () -> Unit) {
        var cancelled = false
    }

    var now = 0L
        private set
    private var nextOrder = 0L
    private val tasks = mutableListOf<Task>()

    val clock: () -> Long = { now }

    /** Blocks scheduled and neither run nor cancelled. */
    val pending: Int
        get() = tasks.count { !it.cancelled }

    override fun schedule(delayMs: Long, block: () -> Unit): Cancellable {
        val task = Task(now + delayMs, nextOrder++, block)
        tasks += task
        return Cancellable { task.cancelled = true }
    }

    fun advanceBy(ms: Long) {
        val until = now + ms
        while (true) {
            val next =
                    tasks.filter { !it.cancelled && it.dueAt <= until }
                            .minWithOrNull(compareBy<Task>({ it.dueAt }, { it.order }))
                            ?: break
            tasks.remove(next)
            now = next.dueAt
            next.block()
        }
        tasks.removeAll { it.cancelled }
        now = until
    }
}
