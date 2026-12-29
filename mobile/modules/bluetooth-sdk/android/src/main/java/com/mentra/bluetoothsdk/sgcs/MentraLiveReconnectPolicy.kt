package com.mentra.bluetoothsdk.sgcs

/** What reaching the saved glasses does next, from the link's state. */
internal enum class MentraLiveReconnectStep {
    /** Killed, Pair Glasses discovery, or a pairing window or refusal: no automatic connect. */
    STAND_DOWN,
    /** Already connected. */
    CONNECTED,
    /** A GATT connect or the connect scan is already running: join it. */
    PENDING,
    /** Start the connect scan, which runs until the glasses advertise. */
    LISTEN,
    /** No saved glasses to look for. */
    NO_TARGET,
}

/**
 * The one decision behind every connect, automatic or pressed. Its inputs hold no attempt count
 * and no time: an attempt is pending, or one starts, for as long as the glasses are wanted.
 */
internal object MentraLiveReconnectPolicy {
    fun step(
            killed: Boolean,
            discoveryActive: Boolean,
            automaticConnectBlocked: Boolean,
            connected: Boolean,
            gattConnectPending: Boolean,
            connectScanRunning: Boolean,
            hasTarget: Boolean,
    ): MentraLiveReconnectStep =
            when {
                killed || discoveryActive || automaticConnectBlocked ->
                        MentraLiveReconnectStep.STAND_DOWN
                connected -> MentraLiveReconnectStep.CONNECTED
                gattConnectPending || connectScanRunning -> MentraLiveReconnectStep.PENDING
                !hasTarget -> MentraLiveReconnectStep.NO_TARGET
                else -> MentraLiveReconnectStep.LISTEN
            }
}
