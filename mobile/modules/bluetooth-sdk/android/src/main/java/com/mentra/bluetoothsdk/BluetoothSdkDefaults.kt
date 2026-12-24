package com.mentra.bluetoothsdk

/** Defaults for the public Bluetooth SDK surface. */
object BluetoothSdkDefaults {
    const val VOICE_ACTIVITY_DETECTION_ENABLED = false
    const val LOUDNESS_GATE_ENABLED = true
    val VOICE_ACTIVITY_DETECTION_STRICTNESS = VoiceActivityDetectionStrictness.MEDIUM

    /**
     * Must match the Mentra App defaults (wear detection on, the 20-minute
     * unworn power-off off). Re-pushed on connect, so these reach every pair
     * the app touches.
     */
    const val WEAR_DETECTION_ENABLED = true
    const val UNWORN_POWER_OFF_ENABLED = false
}
