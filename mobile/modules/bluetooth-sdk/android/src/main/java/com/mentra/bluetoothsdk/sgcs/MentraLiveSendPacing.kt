package com.mentra.bluetoothsdk.sgcs

/** How Mentra Live paces message writes to the glasses. */
internal object MentraLiveSendPacing {
    /** Minimum delay between BLE message writes (increased from 100 ms). */
    const val MIN_SEND_DELAY_MS = 160L

    /** How long the next message write must wait, [timeSinceLastSendMs] after the last one. */
    fun sendPacingDelayMs(timeSinceLastSendMs: Long): Long =
            if (timeSinceLastSendMs < MIN_SEND_DELAY_MS) MIN_SEND_DELAY_MS - timeSinceLastSendMs else 0L
}
