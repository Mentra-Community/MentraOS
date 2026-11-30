package com.mentra.bluetoothsdk.simulated

import com.mentra.bluetoothsdk.utils.DeviceTypes

/**
 * Immutable, user-visible capabilities for the simulated glasses.
 *
 * Keep the Android and future iOS signatures aligned:
 * - Android: `connectSimulated(profile: SimulatedDeviceProfile): SimulatedGlasses`
 * - iOS: `connectSimulated(profile: SimulatedDeviceProfile) throws -> SimulatedGlasses`
 * The profile fields must stay serializable and platform-neutral.
 */
data class SimulatedDeviceProfile(
    val name: String = DeviceTypes.SIMULATED,
    val deviceType: String = DeviceTypes.SIMULATED,
    val display: SimulatedDisplay = SimulatedDisplay(),
    val audio: SimulatedAudio = SimulatedAudio(),
    val connection: SimulatedConnection = SimulatedConnection(),
    val behavior: SimulatedBehavior = SimulatedBehavior(),
    val scan: SimulatedScan = SimulatedScan(),
) {
    init {
        require(name.isNotBlank()) { "Simulated device name must not be blank" }
        require(deviceType.isNotBlank()) { "Simulated device type must not be blank" }
    }
}
