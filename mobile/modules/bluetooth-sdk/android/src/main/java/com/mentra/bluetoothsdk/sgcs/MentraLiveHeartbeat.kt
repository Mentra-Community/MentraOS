package com.mentra.bluetoothsdk.sgcs

/**
 * Mentra Live's phone heartbeat: a beat every [intervalMs] once glasses_ready started it, a ping
 * on each one the link can carry, and a battery request every [batteryEvery] pings.
 */
internal class MentraLiveHeartbeat(
        private val scheduler: MentraLiveScheduler,
        private val clock: () -> Long,
        /** Whether a BES OTA owns the UART at this elapsed time ([BesOtaHeartbeatGuard.shouldSuppress]). */
        private val besOtaSuppressed: (Long) -> Boolean,
        /** Whether the glasses are ready and the link is connected. */
        private val linkReady: () -> Boolean,
        private val onBeat: (Beat) -> Unit,
        private val intervalMs: Long,
        private val batteryEvery: Int,
) {
    sealed interface Beat {
        /** The glasses are not ready or not connected: no ping. */
        object NotReady : Beat
        /** A BES OTA owns the UART: no ping. */
        object BesOtaOwnsUart : Beat
        /** Send ping number [number], and ask for the battery when [requestBattery]. */
        data class Ping(val number: Int, val requestBattery: Boolean) : Beat
    }

    /** Pings since the heartbeat started. */
    var pings = 0
        private set
    private var next: Cancellable? = null

    /** (Re)starts the beats, the first one [intervalMs] from now, and counts pings from zero. */
    fun start() {
        pings = 0
        next?.cancel()
        next = scheduler.schedule(intervalMs, ::beat)
    }

    fun stop() {
        next?.cancel()
        next = null
        pings = 0
    }

    private fun beat() {
        onBeat(
                when {
                    !linkReady() -> Beat.NotReady
                    besOtaSuppressed(clock()) -> Beat.BesOtaOwnsUart
                    else -> {
                        pings++
                        Beat.Ping(pings, pings % batteryEvery == 0)
                    }
                }
        )
        next = scheduler.schedule(intervalMs, ::beat)
    }
}
