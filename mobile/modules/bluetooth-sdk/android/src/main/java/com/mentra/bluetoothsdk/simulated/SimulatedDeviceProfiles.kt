package com.mentra.bluetoothsdk.simulated

import com.mentra.bluetoothsdk.utils.DeviceTypes

/** Public presets for the built-in simulated glasses. */
object SimulatedDeviceProfiles {
    @JvmStatic
    fun default(): SimulatedDeviceProfile =
        SimulatedDeviceProfile(
            name = DeviceTypes.SIMULATED,
            deviceType = DeviceTypes.SIMULATED,
            display = SimulatedDisplay(),
            audio = SimulatedAudio(hasMic = false),
            connection = SimulatedConnection(),
            behavior = SimulatedBehavior(),
            scan = SimulatedScan(outcome = SimulatedScanOutcome.FOUND),
        )

    @JvmStatic
    fun nimo(): SimulatedDeviceProfile =
        SimulatedDeviceProfile(
            name = "NIMO Simulator",
            deviceType = DeviceTypes.NIMO,
            display = SimulatedDisplay(width = 500, height = 220, lineHeight = 20, charWidth = 10),
            audio = SimulatedAudio(hasMic = true, sampleRate = 16_000, frameDurationMs = 10),
            connection = SimulatedConnection(initialConnected = true),
            behavior =
                SimulatedBehavior(
                    offline = true,
                    updateCheckEnabled = false,
                    batteryPercent = 100,
                ),
            scan =
                SimulatedScan(
                    outcome = SimulatedScanOutcome.FOUND,
                    address = "00:00:00:00:00:00",
                ),
        )
}
