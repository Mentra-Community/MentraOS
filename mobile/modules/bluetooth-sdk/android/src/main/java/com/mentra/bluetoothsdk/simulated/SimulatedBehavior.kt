package com.mentra.bluetoothsdk.simulated

/** Runtime and network behavior exposed to a simulated device profile. */
data class SimulatedBehavior(
    val offline: Boolean = false,
    val updateCheckEnabled: Boolean = true,
    val batteryPercent: Int = 100,
) {
    init {
        require(batteryPercent in 0..100) { "Simulated battery percent must be between 0 and 100" }
    }
}
