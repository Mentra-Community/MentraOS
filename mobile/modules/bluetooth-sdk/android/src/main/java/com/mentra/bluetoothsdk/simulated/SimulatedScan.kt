package com.mentra.bluetoothsdk.simulated

enum class SimulatedScanOutcome {
    FOUND,
    NOT_FOUND,
}

/** Scan behavior exposed to a simulated device profile. */
data class SimulatedScan(
    val outcome: SimulatedScanOutcome = SimulatedScanOutcome.NOT_FOUND,
    val address: String = "",
    val rssi: Int? = -55,
    val projectName: String? = null,
)
