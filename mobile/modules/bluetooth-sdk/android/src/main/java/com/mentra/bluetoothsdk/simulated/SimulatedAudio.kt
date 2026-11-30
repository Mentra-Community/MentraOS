package com.mentra.bluetoothsdk.simulated

import com.mentra.bluetoothsdk.utils.MicTypes

enum class SimulatedAudioStreamMode {
    STEADY,
    SILENCE,
    STALL,
}

/** Audio and microphone capabilities exposed to a simulated device profile. */
data class SimulatedAudio(
    val hasMic: Boolean = false,
    val source: String = MicTypes.GLASSES_CUSTOM,
    val sampleRate: Int = 16_000,
    val frameDurationMs: Int = 10,
    val streamMode: SimulatedAudioStreamMode = SimulatedAudioStreamMode.STEADY,
) {
    init {
        require(sampleRate > 0) { "Simulated audio sample rate must be positive" }
        require(frameDurationMs > 0) { "Simulated audio frame duration must be positive" }
    }
}
