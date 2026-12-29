package com.mentra.bluetoothsdk.sgcs

/**
 * The one wait in reconnecting: listen for the glasses again after [delayMs]. Retries already
 * waiting all run; [cancel] drops them, as a user scan, a connect by ID or leaving the link does.
 */
internal class MentraLiveReconnectRetry(
        private val scheduler: MentraLiveScheduler,
        val delayMs: Long,
) {
    private val waiting = mutableSetOf<Cancellable>()

    fun schedule(retry: () -> Unit) {
        lateinit var scheduled: Cancellable
        scheduled =
                scheduler.schedule(delayMs) {
                    synchronized(waiting) { waiting.remove(scheduled) }
                    retry()
                }
        synchronized(waiting) { waiting += scheduled }
    }

    fun cancel() {
        val dropped = synchronized(waiting) { waiting.toList().also { waiting.clear() } }
        dropped.forEach { it.cancel() }
    }
}
