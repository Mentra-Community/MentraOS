package com.mentra.bluetoothsdk.sgcs

/**
 * Mentra Live's micbeat: while the glasses mic is on, [onBeat] re-enables custom audio TX every
 * [intervalMs], so the LC3 stream survives the glasses dropping it.
 */
internal class MentraLiveMicbeat(
        private val scheduler: MentraLiveScheduler,
        private val intervalMs: Long,
        private val onBeat: () -> Unit,
) {
    private var next: Cancellable? = null

    /** (Re)starts the beats, the first one [intervalMs] from now. */
    fun start() {
        next?.cancel()
        next = scheduler.schedule(intervalMs, ::beat)
    }

    fun stop() {
        next?.cancel()
        next = null
    }

    private fun beat() {
        onBeat()
        next = scheduler.schedule(intervalMs, ::beat)
    }
}
