package com.mentra.bluetoothsdk.simulated

enum class SimulatedConnectionTiming {
    INSTANT,
    SLOW,
    STALLED,
}

/** Connection behavior exposed to a simulated device profile. */
data class SimulatedConnection(
    val initialConnected: Boolean = true,
    val timing: SimulatedConnectionTiming = SimulatedConnectionTiming.INSTANT,
    val disconnectReason: String = "simulated",
) {
    init {
        require(disconnectReason.isNotBlank()) { "Simulated disconnect reason must not be blank" }
    }
}
