package com.mentra.bluetoothsdk.sgcs

/** What Mentra Live does with the BES heartbeat (`sr_hrt`). */
internal object MentraLiveHeartbeatPolicy {
    enum class SocStep {
        /** `ready=0`: the SOC is not up; readiness is withdrawn. */
        NOT_READY,
        /** `ready=0` with the battery at 1-20 %: pairing fails for low battery. */
        NOT_READY_BATTERY_TOO_LOW,
        /** `ready=1` before glasses_ready: start the readiness exchange. */
        SEND_PHONE_READY,
        /** `ready=1` after glasses_ready: nothing to start. */
        ALREADY_READY,
        /** Any other `ready` value. */
        NONE,
    }

    data class HeartbeatActions(val soc: SocStep, val updateBattery: Boolean)

    /**
     * @param battery the heartbeat's battery percentage, -1 when absent
     * @param charging the heartbeat's charging bit, -1 when absent
     */
    fun heartbeatActions(ready: Int, battery: Int, charging: Int, glassesReady: Boolean): HeartbeatActions {
        if (ready == 0) {
            val step = if (battery in 1..20) SocStep.NOT_READY_BATTERY_TOO_LOW else SocStep.NOT_READY
            return HeartbeatActions(step, updateBattery = false)
        }
        val step =
                when {
                    ready != 1 -> SocStep.NONE
                    glassesReady -> SocStep.ALREADY_READY
                    else -> SocStep.SEND_PHONE_READY
                }
        return HeartbeatActions(step, updateBattery = battery != -1 && charging != -1)
    }
}
