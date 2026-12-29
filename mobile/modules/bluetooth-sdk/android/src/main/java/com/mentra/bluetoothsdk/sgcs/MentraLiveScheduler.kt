package com.mentra.bluetoothsdk.sgcs

import android.os.Handler

/** A scheduled block that has not run yet; cancelling it after it ran does nothing. */
internal fun interface Cancellable {
    fun cancel()
}

/** Runs blocks later. Mentra Live's stateful units take one, so tests drive time themselves. */
internal fun interface MentraLiveScheduler {
    fun schedule(delayMs: Long, block: () -> Unit): Cancellable
}

/** Schedules on [handler]'s looper; clearing the handler's messages also drops these blocks. */
internal class HandlerScheduler(private val handler: Handler) : MentraLiveScheduler {
    override fun schedule(delayMs: Long, block: () -> Unit): Cancellable {
        val runnable = Runnable(block)
        handler.postDelayed(runnable, delayMs)
        return Cancellable { handler.removeCallbacks(runnable) }
    }
}
