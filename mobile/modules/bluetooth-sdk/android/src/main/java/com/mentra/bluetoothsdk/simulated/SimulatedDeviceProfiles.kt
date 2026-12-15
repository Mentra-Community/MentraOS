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

    /**
     * NIMO-flavored preset: copies NIMO's display geometry and audio settings,
     * but keeps [DeviceTypes.SIMULATED] as the device type. A fake must never
     * pose as a real NIMO — the simulated type is never saved as the default
     * device, and real NIMO scan/connect paths keep their Bluetooth requirements.
     */
    @JvmStatic
    fun nimo(): SimulatedDeviceProfile =
        SimulatedDeviceProfile(
            name = "NIMO Simulator",
            deviceType = DeviceTypes.SIMULATED,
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
