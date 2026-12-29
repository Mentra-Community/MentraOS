package com.mentra.bluetoothsdk.sgcs

/**
 * The BES opens a channel before Android boots. Keep its version request outstanding across
 * timeouts and ASG events until the version itself arrives. A replacement channel starts fresh.
 * Accessed only by the GATT lifecycle thread.
 */
internal class MentraLive2AsgAsk<Channel : Any> {
    private var pending: Channel? = null

    fun begin(channel: Channel): Boolean {
        if (pending === channel) return false
        pending = channel
        return true
    }

    fun finish(channel: Channel) {
        if (pending === channel) pending = null
    }

    companion object {
        fun retryDelayMs(attempt: Int): Long = 1_000L * attempt.coerceIn(1, 5)
    }
}
